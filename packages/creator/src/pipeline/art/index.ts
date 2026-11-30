import { createHash, randomUUID } from 'node:crypto'
import { readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
	type AssetRegistry,
	type ChapterRef,
	type ImageJobResult,
	type ProjectScope,
	projectFiles,
	type Style,
} from '@novelive/format/model'
import sharp from 'sharp'
import {
	type AgentContext,
	loadPrompt,
	pool,
	runStructured,
} from '../../agent/index.js'
import {
	artRegistryResource,
	encodeRedrawUpdate,
	withResourceLock,
	writeAuditedFiles,
} from '../../editor/history/storage'
import {
	type ImageConfig,
	imageProvider,
	imageReferenceLimit,
	imageSize,
} from '../../models/image'
import {
	buildTextModel,
	createTextStream,
	type TextConnection,
} from '../../models/text'
import { encodeProjectDocument, type Project } from '../../project'
import {
	artifactDigest,
	commitProductionCheckpoint,
	type ProductionAttempt,
} from '../../project/production-checkpoint'
import { entryOwner, persistOwnedEntries } from '../../project/series/ownership'
import { resolveRegistry } from '../../project/series/resolve'
import { createReplayFetch, type ReplayOptions } from '../../replay'
import { usagePhase } from '../../usage'
import {
	type Profile,
	postprocess,
	profileStatePath,
	readProfiles,
	recordProfile,
} from '../postprocess'
import { MattingUnavailableError, removeBackground } from './background'
import {
	checkImage,
	type Dimensions,
	placeholder,
	spriteFrameIssue,
} from './check'
import type { CgReferences } from './director'
import { imageRenderer, type ModelOptions } from './models'
import { type ArtBible, type ArtJob, type ManifestItem, planArt } from './plan'
import {
	compileImagePrompt,
	compileSlots,
	type Drawing,
	expressionPreservation,
	type PainterSlots,
	painterSlotInput,
	painterSlotSpec,
	type RetryAdjustment,
} from './prompt'
import {
	auditImage,
	auditPassed,
	compareAudits,
	type VisualAudit,
	VisualAuditEscalated,
	VisualAuditPolicyBlocked,
	worstFailure,
} from './review'

export { directChapterArt } from './director'
export { type ArtBible, type ArtJob, type ManifestItem, planArt } from './plan'

type RegistryEntry = AssetRegistry['entries'][number]
type CostumeCandidateBudget = {
	matting: { error?: MattingUnavailableError }
}
type PaintStop =
	| 'retries'
	| 'moderation'
	| 'reference'
	| 'matting'
	| 'unsupported'
	| 'provider-unsupported'
	| 'provider-outcome'
	| 'escalated'
type Candidate = { id: string; cachePath: string }
type VisualCandidates = {
	mainVisuals: Candidate[]
	mattingUnavailable?: true
	characters: {
		characterId: string
		costumeId: string
		candidates: Candidate[]
	}[]
	supplemental: Candidate[]
}
type Options = ModelOptions & {
	image: ImageConfig
	imageGenerationReplay?: ReplayOptions
	main: TextConnection
	portrait?: TextConnection
	fast: TextConnection
	/** Vision reviewer; absent for runs without the art stage, which never draw. */
	visual?: TextConnection
	scope?: ProjectScope
	readScope?: ProjectScope
	resolution?: '2K' | '4K'
	lossless?: boolean
	desensitized?: boolean
}

function hasTextOnlyCharacterStyle(drawing: Drawing) {
	return (
		drawing.kind === 'character' &&
		!drawing.references.some(({ role }) => role === 'identity')
	)
}

function generationReferenceFilter(drawing: Drawing) {
	const useStyle = !hasTextOnlyCharacterStyle(drawing)
	return ({ role }: Drawing['references'][number]) =>
		useStyle || role !== 'style'
}

function characterBriefFallback(
	character: Drawing['characters'][number] | undefined,
	costumeDescription: string | undefined,
) {
	if (
		!character ||
		!('description' in character) ||
		typeof character.description !== 'string'
	)
		return
	const { appearance } = character
	if (
		![
			costumeDescription,
			appearance?.description,
			...(appearance?.anchorFeatures ?? []),
			appearance?.keyColors?.hair,
			appearance?.keyColors?.eyes,
			appearance?.keyColors?.clothing,
		].some((value) => value?.trim())
	)
		return character.description
}

async function boundAuditImage(png: Buffer) {
	const image = sharp(png)
	const metadata = await image.metadata()
	let { width, height } = metadata
	const edge = 1536
	if (width > edge || height > edge) {
		const { data, info } = await image
			.resize({ width: edge, height: edge, fit: 'inside' })
			.png()
			.toBuffer({ resolveWithObject: true })
		png = data
		width = info.width
		height = info.height
	}
	return { png, width, height, hasAlpha: metadata.hasAlpha }
}

async function auditPreview(image: Buffer) {
	const { png, width, height, hasAlpha } = await boundAuditImage(image)
	if (!hasAlpha) return { png }
	const tile = Math.max(1, Math.round(Math.min(width, height) / 24))
	const checkerboard = Buffer.from(
		`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><defs><pattern id="checker" width="${tile * 2}" height="${tile * 2}" patternUnits="userSpaceOnUse"><rect width="${tile * 2}" height="${tile * 2}" fill="#ddd"/><path d="M0 0h${tile}v${tile}H0z M${tile} ${tile}h${tile}v${tile}h-${tile}z" fill="#aaa"/></pattern></defs><rect width="100%" height="100%" fill="url(#checker)"/></svg>`,
	)
	return {
		png: await sharp(checkerboard)
			.composite([{ input: png }])
			.removeAlpha()
			.png()
			.toBuffer(),
		transparencyHint:
			'The gray checkerboard in Image 1 shows transparency; it is not part of the artwork.',
	}
}

const isMissing = (error: unknown) =>
	error instanceof Error && 'code' in error && error.code === 'ENOENT'
const baseKeep = ['脸型', '发型', '瞳色', '服装', '姿势', '取景', '画风']
const isDrawnBase = ({ type, status }: RegistryEntry) =>
	status === 'drawn' && (type === 'character' || type === 'location')
const styleAdvisoryPrompt = loadPrompt('art.review-style-advisory')
const nonGraphicPrompt = loadPrompt('art.non-graphic')

export class ArtProduction {
	private render: ReturnType<typeof imageRenderer> | undefined
	private readonly registryFile
	private readonly scope: ProjectScope

	constructor(
		private readonly project: Project,
		private readonly options: Options,
	) {
		this.scope = options.scope ?? { level: 'series' }
		this.registryFile = projectFiles.assetRegistry(this.scope)
	}

	private scoped(path: string) {
		return this.registryFile.path.replace(/assets\/asset-registry\.json$/, path)
	}

	async registry(): Promise<AssetRegistry> {
		return resolveRegistry(this.project, this.options.readScope ?? this.scope)
	}

	private async persistRegistry(
		registry: AssetRegistry,
		project: Pick<Project, 'read' | 'write'> = this.project,
	) {
		await persistOwnedEntries(
			project,
			this.options.readScope ?? this.scope,
			this.scope,
			projectFiles.assetRegistry,
			registry.entries,
		)
	}

	async register(
		items: readonly ManifestItem[],
		bible: ArtBible,
		merges?: Readonly<Record<string, string>>,
		chapter?: ChapterRef,
		commit?: (
			plan: ReturnType<typeof planArt>,
			files: Map<string, string | Uint8Array>,
		) => Promise<void>,
	) {
		return this.writeRegistry(async () => {
			const previous = await this.registry()
			const plan = planArt(items, bible, previous, merges)
			const existing = new Set(previous.entries.map((entry) => entry.id))
			for (const entry of plan.registry.entries)
				if (!existing.has(entry.id)) entry.path = this.scoped(entry.path)
			if (commit) {
				const files = new Map<string, string | Uint8Array>()
				await this.stageRegistry(plan.registry, files)
				await commit(plan, files)
				return plan.jobs
			}
			await this.persistRegistry(plan.registry)
			if (chapter) {
				const file = projectFiles.chapter(chapter)
				const metadata = await this.project.read(file)
				await this.project.write(file, { ...metadata, cg: plan.cg })
			}
			return plan.jobs
		})
	}

	private stageRegistry(
		registry: AssetRegistry,
		files: Map<string, string | Uint8Array>,
	) {
		return this.persistRegistry(registry, {
			read: (file) => this.project.read(file),
			write: async (file, value) => {
				files.set(file.path, encodeProjectDocument(file, value))
			},
		})
	}

	private async file(path: string) {
		try {
			return await this.project.readFile(path)
		} catch (error) {
			if (!isMissing(error)) throw error
			return undefined
		}
	}

	private async update(
		id: string,
		status: RegistryEntry['status'],
		mattingUnavailableIssue?: string,
	) {
		const registry = await this.registry()
		const entry = registry.entries.find((item) => item.id === id)
		if (!entry) throw new Error(`Unregistered asset: ${id}`)
		entry.status = status
		if (mattingUnavailableIssue)
			entry.mattingUnavailableIssue = mattingUnavailableIssue
		else delete entry.mattingUnavailableIssue
		await this.persistRegistry(registry)
	}

	private readonly pendingDraws = new Map<string, Promise<ImageJobResult>>()

	draw(
		job: ArtJob,
		bible: ArtBible,
		cg?: CgReferences,
		replacePlaceholder = false,
		framingRecovery?: string,
		candidateCount?: number,
	): Promise<ImageJobResult> {
		const pending = this.pendingDraws.get(job.assetId)
		if (pending) return pending
		const task = this.drawRegistered(
			job,
			bible,
			cg,
			undefined,
			replacePlaceholder,
			framingRecovery,
			candidateCount,
		).finally(() => this.pendingDraws.delete(job.assetId))
		this.pendingDraws.set(job.assetId, task)
		return task
	}

	private saveStatus(id: string, status: RegistryEntry['status']) {
		return this.writeRegistry(() => this.update(id, status))
	}

	private writeRegistry<T>(operation: () => Promise<T>) {
		return withResourceLock(this.project, artRegistryResource, operation)
	}

	async savePlaceholder(
		id: string,
		issue: string,
		reason?: 'matting_unavailable',
	): Promise<Extract<ImageJobResult, { status: 'placeholder' }>> {
		const entry = (await this.registry()).entries.find((item) => item.id === id)
		if (!entry) throw new Error(`Unregistered asset: ${id}`)
		const family =
			entry.type === 'character' || entry.type === 'expression'
				? 'character'
				: entry.type === 'cg'
					? 'cg'
					: 'location'
		const bytes = await placeholder(family)
		this.options.signal?.throwIfAborted()
		await this.project.writeFile(entry.path, bytes)
		await this.writeRegistry(() =>
			this.update(entry.id, 'placeholder', reason ? issue : undefined),
		)
		return { status: 'placeholder', issue, ...(reason ? { reason } : {}) }
	}

	redraw(
		job: ArtJob,
		bible: ArtBible,
		cg: CgReferences | undefined,
		target: { path: string; instruction?: string },
	) {
		return this.drawRegistered(job, bible, cg, target)
	}

	/**
	 * Persist every audited candidate of a review-exhausted base asset,
	 * best-first, through the normal postprocess chain. The files live under
	 * `candidates/attention/<assetId>/` until a human pick adopts one through
	 * {@link pickCandidate}; nothing is written to the asset path itself.
	 */
	private async persistAttentionCandidates(
		assetId: string,
		candidates: readonly { png: Buffer; audit: VisualAudit }[],
		output: Dimensions,
	) {
		const persisted: { id: string; path: string }[] = []
		for (const [position, candidate] of candidates.entries()) {
			// The rank prefix keeps the directory listing best-first even after
			// the paint session that wrote the files is gone.
			const id = `${String(position + 1).padStart(2, '0')}-${randomUUID()}`
			const path = this.scoped(`candidates/attention/${assetId}/${id}.webp`)
			const profile = await this.saveWebp(
				path,
				candidate.png,
				output,
				this.configuredProfile(),
				true,
			)
			await this.writeRegistry(() => recordProfile(this.project, path, profile))
			persisted.push({ id, path })
		}
		return persisted
	}

	/** Candidates persisted for a review-exhausted base asset, best-first. */
	async attentionCandidates(assetId: string) {
		const directory = join(
			this.project.root,
			this.scoped(`candidates/attention/${assetId}`),
		)
		try {
			const files = await readdir(directory)
			return files
				.filter((file) => file.endsWith('.webp'))
				.sort()
				.map((file) => ({
					id: file.replace(/\.webp$/, ''),
					path: this.scoped(`candidates/attention/${assetId}/${file}`),
				}))
		} catch (error) {
			if (isMissing(error)) return []
			throw error
		}
	}

	/**
	 * Install a manually picked attention candidate as the asset. Bytes flow
	 * through the base postprocess profile exactly like {@link adopt}; the
	 * registry entry flips to `drawn` so dependent variants can draw.
	 */
	pickCandidate(
		assetId: string,
		candidateId: string,
		attempt?: ProductionAttempt,
	) {
		return this.writeRegistry(async () => {
			const candidates = await this.attentionCandidates(assetId)
			const picked = candidates.find(({ id }) => id === candidateId)
			if (!picked)
				throw new Error(`Unknown attention candidate: ${candidateId}`)
			const registry = await this.registry()
			const entry = registry.entries.find((item) => item.id === assetId)
			if (!entry) throw new Error(`Unregistered asset: ${assetId}`)
			if (entry.status !== 'needs_attention')
				throw new Error(`Asset is not waiting for a pick: ${assetId}`)
			const profiles = await readProfiles(this.project)
			const profile = profiles[picked.path]?.profile ?? this.resizeProfile()
			const content = await this.project.readFile(picked.path)
			entry.status = 'drawn'
			delete entry.mattingUnavailableIssue
			if (attempt) {
				const files = new Map<string, string | Uint8Array>([
					[entry.path, content],
				])
				await recordProfile(
					{
						readFile: (path) => this.project.readFile(path),
						writeFile: async (path, value) => {
							files.set(path, value)
						},
					},
					entry.path,
					profile,
				)
				await this.stageRegistry(registry, files)
				await commitProductionCheckpoint(
					this.project,
					attempt,
					artifactDigest(content),
					files,
					{ stage: 'pick', candidateId, assetPath: entry.path },
				)
			} else {
				await this.project.writeFile(entry.path, content)
				await recordProfile(this.project, entry.path, profile)
				await this.persistRegistry(registry)
			}
			return entry.path
		})
	}

	adopt(
		id: string,
		source: string,
		commit = (files: Map<string, string | Uint8Array>) =>
			writeAuditedFiles(this.project, files, () => {}, true),
	) {
		return this.writeRegistry(async () => {
			const registry = await this.registry()
			const entry = registry.entries.find((item) => item.id === id)
			if (!entry) throw new Error(`Unregistered asset: ${id}`)
			const profiles = await readProfiles(this.project)
			const profile = isDrawnBase(entry)
				? (profiles[entry.path]?.profile ?? this.resizeProfile())
				: (profiles[source]?.profile ?? this.resizeProfile())
			const files = new Map<string, string | Uint8Array>([
				[entry.path, await this.project.readFile(source)],
				[
					profileStatePath,
					encodeRedrawUpdate({
						kind: 'profile',
						imagePath: entry.path,
						profile,
					}),
				],
			])
			if (entry.status !== 'drawn' || entry.mattingUnavailableIssue) {
				const scope = await entryOwner(
					this.project,
					this.options.readScope ?? this.scope,
					this.scope,
					projectFiles.assetRegistry,
					id,
				)
				files.set(
					projectFiles.assetRegistry(scope).path,
					encodeRedrawUpdate({
						kind: 'registry',
						assetId: id,
						imagePath: entry.path,
					}),
				)
			}
			await commit(files)
			return entry.path
		})
	}

	private async drawRegistered(
		job: ArtJob,
		bible: ArtBible,
		cg?: CgReferences,
		redraw?: { path: string; instruction?: string },
		replacePlaceholder = false,
		framingRecovery?: string,
		candidateCount?: number,
	): Promise<ImageJobResult> {
		const signal = this.options.signal
		signal?.throwIfAborted()
		const { entries } = await this.registry()
		const entry = entries.find((item) => item.id === job.assetId)
		if (!entry) throw new Error(`Unregistered asset: ${job.assetId}`)
		if (replacePlaceholder && entry.status === 'placeholder') {
			await rm(join(this.project.root, entry.path), { force: true })
			await this.saveStatus(entry.id, 'pending')
		}
		if (!redraw && (await this.file(entry.path))) {
			if (entry.status === 'placeholder')
				return entry.mattingUnavailableIssue
					? {
							status: 'placeholder',
							issue: entry.mattingUnavailableIssue,
							reason: 'matting_unavailable',
						}
					: { status: 'placeholder', issue: '需要处理：此前绘制失败。' }
			if (entry.status === 'pending') await this.saveStatus(entry.id, 'drawn')
			return { status: 'drawn' }
		}
		const expression = job.kind === 'expression'
		const portrait = job.kind === 'character' || expression
		const target = this.nativeSize(portrait)
		const foundBase =
			'baseAssetId' in job
				? entries.find((item) => item.id === job.baseAssetId)
				: undefined
		const base =
			foundBase?.status === 'drawn'
				? await this.file(foundBase.path)
				: undefined
		if ('baseAssetId' in job && (!base || !foundBase))
			return redraw
				? { status: 'placeholder', issue: '基准图未成功生成。' }
				: this.savePlaceholder(entry.id, '基准图未成功生成。')
		const [entity, costume] = job.assetId.split('/')
		const character = portrait
			? bible.characters.find((item) => item.id === entity)
			: undefined
		const costumeDescription = character?.costumes?.find(
			(item) => item.id === costume,
		)?.description
		const location = bible.locations.find((item) => item.id === entity)
		const designReference = character && characterDesignReference(character)
		const priorCostume =
			job.kind === 'character'
				? entries
						.filter(
							(item) =>
								item.type === 'character' &&
								item.status === 'drawn' &&
								item.id.startsWith(`${entity}/`),
						)
						.at(-1)
				: undefined
		const drawing: Drawing = {
			kind: job.kind,
			description: [
				job.description,
				expression ? undefined : costumeDescription,
				job.kind === 'location' ? location?.description : undefined,
				redraw?.instruction,
			]
				.filter(Boolean)
				.join('；'),
			characterDescriptionFallback: portrait
				? characterBriefFallback(
						character,
						expression ? undefined : costumeDescription,
					)
				: undefined,
			style: bible.style.description,
			references: expression ? [] : this.styleReferences(bible.style),
			characters: character ? [character] : [],
			keep: portrait
				? [
						...baseKeep,
						expression ? (costumeDescription ?? '') : '',
						character?.appearance?.description ?? '',
						...(character?.appearance?.anchorFeatures ?? []),
						...Object.values(character?.appearance?.keyColors ?? {}),
					].filter(Boolean)
				: ['地点布局', '物件位置', '镜头与透视', '画风'],
		}
		if (foundBase && base)
			drawing.references.unshift({
				role: 'base',
				path: foundBase.path,
				label: `${foundBase.id} base image`,
			})
		else if (designReference) drawing.references.push(designReference)
		else if (priorCostume)
			drawing.references.push({
				role: 'identity',
				path: priorCostume.path,
				label: `${priorCostume.id} previous costume base image`,
			})
		else if (job.kind === 'location' && location?.references?.[0])
			drawing.references.push({
				role: 'location',
				path: location.references[0].path,
				label: `${entity} location reference`,
			})
		for (const id of new Set(cg?.costumes ?? [])) {
			const ref = entries.find(
				(item) =>
					item.id === id &&
					item.type === 'character' &&
					item.status === 'drawn',
			)
			const cast = bible.characters.find((item) => item.id === id.split('/')[0])
			if (cast && !drawing.characters.includes(cast))
				drawing.characters = [...drawing.characters, cast]
			if (ref)
				drawing.references.push({
					role: 'identity',
					path: ref.path,
					label: `${id} costume base image`,
				})
		}
		const place = entries.find(
			(item) =>
				item.id === cg?.location &&
				item.type === 'location' &&
				item.status === 'drawn',
		)
		if (place)
			drawing.references.push({
				role: 'location',
				path: place.path,
				label: `${place.id} location base image`,
			})
		const output = base
			? await sharp(base).metadata()
			: this.outputSize(portrait)
		// Base assets (no baseAssetId) draw 2 concurrent candidates per round for
		// the reviewer to score and the best to win (spec §4.6), capped at the
		// configured concurrency so the scheduler's slot accounting matches the
		// actual fan-out; variants and expressions always derive from their base
		// and draw exactly one.
		const baseAsset = !('baseAssetId' in job)
		const result = await this.paint(
			drawing,
			target,
			portrait,
			Boolean(base),
			false,
			undefined,
			redraw ? undefined : framingRecovery,
			redraw || !baseAsset
				? 1
				: Math.min(
						2,
						Math.max(
							1,
							candidateCount === undefined
								? this.options.image.concurrency
								: Math.min(candidateCount, this.options.image.concurrency),
						),
					),
			entry.id,
		).catch((error: unknown) => {
			if (!(error instanceof MattingUnavailableError)) throw error
			return { issue: error.message, reason: 'matting_unavailable' } as const
		})
		if ('issue' in result) {
			if ('reason' in result) {
				return redraw
					? { status: 'unsupported', issue: result.issue }
					: this.savePlaceholder(entry.id, result.issue, result.reason)
			}
			// Any stop on a base asset with audited candidates is a manual-pick
			// state, never a placeholder: every candidate persists best-first
			// for the creator (spec §4.6). Variants, redraws, and candidateless
			// failures keep their unsupported/placeholder fallbacks.
			if (
				!redraw &&
				baseAsset &&
				result.auditedCandidates?.length &&
				(entry.type === 'character' ||
					entry.type === 'location' ||
					entry.type === 'cg')
			) {
				const candidates = await this.persistAttentionCandidates(
					entry.id,
					result.auditedCandidates,
					output,
				)
				if (candidates.length) {
					await this.writeRegistry(() =>
						this.update(entry.id, 'needs_attention'),
					)
					return {
						status: 'needs_attention',
						issue: result.issue,
						candidates,
					}
				}
			}
			const unsupported =
				result.stop === 'unsupported' ||
				result.stop === 'provider-unsupported' ||
				(result.stop === 'retries' && result.issue === spriteFrameIssue)
			if (unsupported || redraw)
				return {
					status: unsupported ? 'unsupported' : 'placeholder',
					issue: result.issue,
				}
			return this.savePlaceholder(entry.id, result.issue)
		}
		const profileSource =
			foundBase ?? (redraw && isDrawnBase(entry) ? entry : undefined)
		const profile = profileSource
			? ((await readProfiles(this.project))[profileSource.path]?.profile ??
				this.resizeProfile())
			: this.configuredProfile()
		const path = redraw?.path ?? entry.path
		const applied = await this.saveWebp(
			path,
			result.png,
			output,
			profile,
			!profileSource,
		)
		await this.writeRegistry(async () => {
			await recordProfile(this.project, path, applied)
			if (!redraw) await this.update(entry.id, 'drawn')
		})
		return { status: 'drawn' }
	}

	private nativeSize(portrait: boolean) {
		const { model, baseUrl, nativeMaxEdge } = this.options.image
		return imageSize(imageProvider(baseUrl, model), nativeMaxEdge, portrait)
	}

	private outputSize(portrait: boolean): Dimensions {
		if (portrait) return { width: 2048, height: 3072 }
		return this.options.resolution === '4K'
			? { width: 3840, height: 2160 }
			: { width: 2560, height: 1440 }
	}

	private styleReferences(style: Style): Drawing['references'] {
		// No cap here: the product rule (1 main visual + at most 2 supplemental)
		// is enforced when the visual confirmation is written, so the bible never
		// holds more style references; the provider-side reference budget is
		// applied where the references are consumed (imageReferenceLimit).
		return (style.references ?? []).map(({ path, description }) => ({
			path,
			role: 'style',
			label: description,
		}))
	}

	private configuredProfile(): Profile {
		return {
			mode: this.options.image.postProcess,
			tier: this.options.image.upscaleTier,
		}
	}

	private resizeProfile(): Profile {
		return { mode: 'off', tier: this.options.image.upscaleTier }
	}

	private async saveWebp(
		path: string,
		png: Buffer,
		size: Dimensions,
		profile: Profile,
		allowFallback = false,
	) {
		const target = { width: size.width, height: size.height }
		let image = sharp(png)
		let applied = profile
		if (profile.mode !== 'off') {
			try {
				image = sharp(
					await postprocess(
						png,
						{ ...profile, target, fit: 'cover' },
						{ signal: this.options.signal },
					),
				)
			} catch (error) {
				this.options.signal?.throwIfAborted()
				if (!allowFallback) throw error
				applied = { ...profile, mode: 'off' }
			}
		}
		if (applied.mode === 'off')
			image.resize({ ...target, fit: 'cover', kernel: 'lanczos3' })
		const bytes = await image
			.webp({ quality: 90, lossless: this.options.lossless })
			.toBuffer()
		this.options.signal?.throwIfAborted()
		await this.project.writeFile(path, bytes)
		return applied
	}

	private async paint(
		drawing: Drawing,
		target: Dimensions,
		transparent: boolean,
		derived = false,
		optionalReference = false,
		candidateBudget?: CostumeCandidateBudget,
		framingRecovery?: string,
		candidateCount = 1,
		scopeId?: string,
	) {
		this.render ??= imageRenderer(
			this.options.image,
			this.options,
			this.options.imageGenerationReplay,
		)
		const render = this.render
		const referenceLimit = imageReferenceLimit(
			imageProvider(this.options.image.baseUrl, this.options.image.model),
		)
		const references = drawing.references.slice(0, referenceLimit)
		const auditRefs = await Promise.all(
			references.map(async (ref, i) => {
				const image = sharp(await this.project.readFile(ref.path))
				return (
					derived && i === 0 ? image.resize({ ...target, fit: 'fill' }) : image
				)
					.png()
					.toBuffer()
			}),
		)
		const auditDrawing = { ...drawing, references }
		const expression = drawing.kind === 'expression'
		const forGeneration = generationReferenceFilter(auditDrawing)
		const textOnlyStyle = hasTextOnlyCharacterStyle(auditDrawing)
		// Reference bytes by path: retry strategies reorder or drop entries in
		// the working copy, and each round's generation refs must follow the
		// working order so the image model receives exactly what the compiled
		// prompt declares.
		const refBytes = new Map<string, Buffer>()
		references.forEach((reference, index) => {
			if (!refBytes.has(reference.path))
				refBytes.set(reference.path, auditRefs[index])
		})
		const promptDrawing = {
			...drawing,
			references: references.filter(forGeneration),
		}
		const generationRefs = (drawingRefs: Drawing['references']) =>
			drawingRefs.flatMap((reference) => {
				const bytes = refBytes.get(reference.path)
				return bytes ? [bytes] : []
			})
		const brief = [
			drawing.description,
			expression ? undefined : drawing.characterDescriptionFallback,
		]
			.filter(Boolean)
			.join('；')
		// Journaling needs the work scope; candidates() (confirm point 1) runs
		// before production starts and has none — those runs stay unjournaled.
		const readScope = this.options.readScope ?? this.scope
		const workId = readScope.level === 'work' ? readScope.workId : undefined
		const unit = scopeId ?? drawing.kind
		const painterConnection = derived
			? this.options.fast
			: transparent
				? (this.options.portrait ?? this.options.main)
				: this.options.main
		const signal = this.options.signal
		const painterCtx = this.agentContext(painterConnection)
		if (!this.options.visual)
			throw new Error('drawing requested for a run without the art stage')
		const visualCtx = this.agentContext(this.options.visual)
		let issue = '没有生成可用图片。'
		let feedback = framingRecovery
			? 'Keep the entire head and both sides of the character inside the canvas, with clear transparent margins at the top and sides.'
			: ''
		let reviewed: Buffer | undefined
		let neededUnavailableMatting = false
		// Every technically valid candidate across all rounds, best-audit first;
		// persisted when a base asset exhausts its retries into `needs_attention`.
		const auditedCandidates: { png: Buffer; audit: VisualAudit }[] = []
		const stopped = (stop: PaintStop, message = issue) => ({
			issue: message,
			reviewed,
			stop,
			auditedCandidates,
			mainWouldOffer:
				!neededUnavailableMatting &&
				(stop === 'retries' || stop === 'moderation'),
		})
		let moderated = false
		// The non-graphic constraint reaches the painter two ways: up front
		// for a desensitized work, or on the retry after a policy block (spec
		// §4.9) regardless of the work's desensitization.
		const nonGraphic = nonGraphicPrompt.render({}).trim()
		const moderationGuidance = this.options.desensitized
			? nonGraphic
			: undefined
		let attempt = 0
		let slots: PainterSlots | undefined
		let adjustment: RetryAdjustment | undefined = feedback
			? { kind: 'technical', note: feedback }
			: undefined
		// Reference-mutation retry strategies apply to a per-round working copy;
		// the original drawing stays untouched for the audit prompt.
		let working = promptDrawing
		let identityStrengthened = false
		let boundedRefs: Promise<Buffer[]> | undefined
		const auditOne = async (
			png: Buffer,
			round: number,
			index: number,
			roundSlots: PainterSlots,
		): Promise<VisualAudit> => {
			boundedRefs ??= Promise.all(
				auditRefs.map(
					async (reference) => (await boundAuditImage(reference)).png,
				),
			)
			const preview = await auditPreview(png)
			// The audit always compares against the stable original reference set
			// (never the per-round retry mutations): the auditor judges identity
			// and style against the same anchors every round.
			const auditDrawingPrompt = compileImagePrompt(
				textOnlyStyle ? promptDrawing : { ...promptDrawing, references },
				roundSlots,
				undefined,
				2,
			)
			return auditImage(
				visualCtx,
				[{ png: preview.png }, ...(await boundedRefs).map((png) => ({ png }))],
				{
					kind: drawing.kind,
					imagePrompt: auditDrawingPrompt,
					brief:
						moderationGuidance || moderated ? compileSlots(roundSlots) : brief,
					...(roundSlots.expressionCue
						? { expressionCue: roundSlots.expressionCue }
						: {}),
					...(expression
						? { preservation: expressionPreservation(drawing) }
						: {}),
					...(textOnlyStyle ? { textOnlyStyle: drawing.style } : {}),
					...(textOnlyStyle &&
					promptDrawing.references.length < auditRefs.length
						? {
								styleAdvisory: styleAdvisoryPrompt
									.render({
										references: references
											.flatMap(({ role }, index) =>
												role === 'style'
													? [`Image ${index + 2} is a style reference only.`]
													: [],
											)
											.join(' '),
									})
									.trim(),
							}
						: {}),
					...(moderationGuidance || moderated
						? { moderationGuidance: moderationGuidance ?? nonGraphic }
						: {}),
					...(preview.transparencyHint
						? { transparencyHint: preview.transparencyHint }
						: {}),
				},
				`audit:${unit}:${round}:${index}`,
				workId,
				scopeId,
			)
		}
		while (attempt <= this.options.image.retries) {
			if (!slots) {
				const result = await runStructured(
					{
						...painterSlotSpec(),
						role: derived ? 'fast' : 'main',
						scope: {
							stage: 'draw',
							workId,
							...(scopeId !== undefined ? { assetId: scopeId } : {}),
							key: `painter:${unit}:${attempt}`,
						},
					},
					painterSlotInput(drawing, brief, {
						...(feedback ? { feedback } : {}),
						...(moderationGuidance || moderated
							? { moderationGuidance: moderationGuidance ?? nonGraphic }
							: {}),
					}),
					painterCtx,
				)
				if (result.status === 'escalated')
					return stopped(
						'escalated',
						auditedCandidates.length
							? issue
							: result.reason
								? `Painter slots escalated: ${result.reason}`
								: 'Painter slots escalated',
					)
				if (result.status === 'policy_blocked') {
					// A moderated slot fill is the asset-level policy block (spec
					// §4.9): the painter rewrites under the non-graphic constraint
					// once; a second block ends the asset in the moderation stop.
					if (moderated) return stopped('moderation', '画面内容被审核拒绝。')
					moderated = true
					adjustment = { kind: 'moderation' }
					continue
				}
				slots = result.value
				// The feedback went into the refill input; keeping it around any
				// longer would leak it into unrelated technical-retry notes.
				feedback = ''
			}
			const roundSlots = slots
			const prompt = compileImagePrompt(working, roundSlots, adjustment, 1)
			adjustment = undefined
			// Base assets draw `candidateCount` concurrent samples of the same
			// compiled prompt; diversity comes from the image model's sampling.
			const roundRefs = generationRefs(working.references)
			const renders = Array.from({ length: candidateCount }, () =>
				render(prompt, roundRefs, target, transparent),
			)
			const generations = await Promise.all(renders).catch(
				async (error: unknown) => {
					await Promise.allSettled(renders)
					throw error
				},
			)
			type RoundCandidate = { png: Buffer; audit: VisualAudit }
			const round: RoundCandidate[] = []
			let roundIssue = ''
			let roundStop: { stop: PaintStop; message?: string } | undefined
			let generationFailed = 0
			let generationModerated = false
			let auditModerated = false
			let auditEscalated: string | undefined
			const auditErrors: unknown[] = []
			// Both candidates of a round audit concurrently: the audits are
			// independent visual reviews and the round only continues once every
			// technically valid candidate has its scores.
			const audits: Promise<void>[] = []
			for (const [index, result] of generations.entries()) {
				if ('error' in result) {
					signal?.throwIfAborted()
					generationFailed++
					roundIssue = result.error.message
					if (result.doNotRegenerate) roundStop = { stop: 'provider-outcome' }
					else if (result.error.code === 'unsupported')
						roundStop = { stop: 'provider-unsupported' }
					else if (result.error.code === 'moderation') {
						if (optionalReference && (result.referenceModerated || moderated))
							roundStop = { stop: 'reference' }
						else if (moderated) roundStop = { stop: 'moderation' }
						else generationModerated = true
					}
					continue
				}
				const checks = {
					transparent,
					base: derived ? roundRefs[0] : undefined,
					variant: drawing.kind === 'variant',
				}
				let checked = await checkImage(result.bytes, target, checks)
				if ('issue' in checked && checked.unsupported) {
					let recovered: Buffer | undefined
					try {
						recovered = await removeBackground(result.bytes, signal)
					} catch (error) {
						signal?.throwIfAborted()
						if (error instanceof MattingUnavailableError) {
							if (!candidateBudget) throw error
							neededUnavailableMatting = true
							candidateBudget.matting.error = error
						}
					}
					if (recovered) checked = await checkImage(recovered, target, checks)
					else if (!('issue' in checked && !checked.unsupported)) {
						// Matting unavailable or unrecoverable transparency failure:
						// the candidate is not auditable; count it as a technical stop
						// only when no other candidate this round fares better.
						roundIssue = checked.issue
						continue
					}
				}
				if ('issue' in checked) {
					if (checked.unsupported) {
						roundStop = { stop: 'unsupported', message: checked.issue }
						continue
					}
					roundIssue = checked.issue
					feedback = checked.issue
					continue
				}
				reviewed = checked.png
				audits.push(
					auditOne(checked.png, attempt, index, roundSlots).then(
						(audit) => {
							round.push({ png: checked.png, audit })
						},
						(error: unknown) => {
							// A policy-blocked audit is the audit-level moderation event
							// (spec §4.9): the candidate cannot be scored this round; the
							// retry carries the non-graphic constraint to both painter and
							// auditor, and a repeated block ends the asset as moderated.
							if (error instanceof VisualAuditPolicyBlocked)
								auditModerated = true
							else if (error instanceof VisualAuditEscalated)
								auditEscalated ??= error.message
							else auditErrors.push(error)
						},
					),
				)
			}
			await Promise.all(audits)
			if (auditErrors.length) throw auditErrors[0]
			auditedCandidates.push(...round)
			auditedCandidates.sort((a, b) => compareAudits(a.audit, b.audit))
			if (roundStop && round.length === 0)
				return stopped(roundStop.stop, roundStop.message ?? roundIssue)
			if (generationModerated && round.length === 0) {
				moderated = true
				slots = undefined
				adjustment = { kind: 'moderation' }
				continue
			}
			if (auditModerated) {
				if (moderated) return stopped('moderation', '画面内容被审核拒绝。')
				moderated = true
				slots = undefined
				adjustment = { kind: 'moderation' }
				continue
			}
			if (auditEscalated && round.length === 0)
				return stopped(
					'escalated',
					auditedCandidates.length ? issue : auditEscalated,
				)
			attempt++
			const passing = round.filter(({ audit }) => auditPassed(audit))
			if (passing.length) {
				passing.sort((a, b) => compareAudits(a.audit, b.audit))
				return { png: passing[0].png }
			}
			if (round.length === 0) {
				issue = roundIssue || issue
				if (generationFailed && !roundIssue) issue = '没有生成可用图片。'
				if (attempt > this.options.image.retries) break
				// Technical-check failures carry their issue verbatim into the next
				// prompt compile; pure provider/generation failures retry unchanged.
				adjustment = feedback
					? { kind: 'technical', note: feedback }
					: undefined
				feedback = ''
				continue
			}
			// Review rejections: the worst failing check across the round's best
			// candidate picks the retry strategy (spec §4.6).
			const best = round.sort((a, b) => compareAudits(a.audit, b.audit))[0]
			const worst = worstFailure(best.audit)
			issue = feedback =
				best.audit.feedback ||
				`视觉审核未通过：${best.audit.failedChecks.join('、')}`
			if (attempt > this.options.image.retries) break
			switch (worst) {
				case 'artifacts':
					adjustment = { kind: 'reseed' }
					break
				case 'description':
					slots = undefined
					adjustment = { kind: 'reslot', note: feedback }
					break
				case 'style': {
					const styleCount = working.references.filter(
						({ role }) => role === 'style',
					).length
					if (styleCount > 1) {
						// Drop the trailing supplemental style reference: the leading
						// main visual is the confirmed style target, the supplements are
						// the adjustable noise.
						const lastStyle = working.references
							.map(({ role }) => role)
							.lastIndexOf('style')
						working = {
							...working,
							references: working.references.filter(
								(_, index) => index !== lastStyle,
							),
						}
					}
					// Text-only-style characters get the auditor's advisory wording
					// in place of the reference comparison the painter cannot see.
					adjustment = {
						kind: 'style',
						note: best.audit.styleReferenceFeedback ?? feedback,
					}
					break
				}
				case 'identity':
				case 'anchors': {
					if (!identityStrengthened) {
						identityStrengthened = true
						const identity = working.references.filter(
							({ role }) => role === 'identity' || role === 'base',
						)
						const rest = working.references.filter(
							({ role }) => role !== 'identity' && role !== 'base',
						)
						working = {
							...working,
							references: [...identity, ...rest].slice(0, referenceLimit),
						}
					}
					adjustment = { kind: 'identity', note: feedback }
					break
				}
				default:
					adjustment = { kind: 'reseed' }
			}
			// Reslot retries refill the slots with the audit feedback as input,
			// so keep it alive until the refill consumes it; every other
			// strategy already baked the note into the adjustment.
			if (slots) feedback = ''
		}
		// Matting-unavailable dominates the stop reason only when nothing valid
		// was ever produced: with audited candidates the review feedback is the
		// actionable failure, not the missing matting.
		if (
			neededUnavailableMatting &&
			candidateBudget?.matting.error &&
			auditedCandidates.length === 0
		)
			return stopped('matting', candidateBudget.matting.error.message)
		return stopped('retries')
	}

	private agentContext(connection: TextConnection) {
		const model = buildTextModel(connection)
		const stream = createTextStream({
			fetch: this.options.replay
				? createReplayFetch(this.options.replay)
				: undefined,
		})
		return {
			model,
			stream: (current, context, streamOptions) =>
				usagePhase('draw', () =>
					stream(current, context, {
						...streamOptions,
						apiKey: connection.apiKey,
						signal: this.options.signal,
					} as Parameters<typeof stream>[2]),
				),
			apiKey: connection.apiKey,
			db: this.project.database,
			signal: this.options.signal,
		} satisfies AgentContext
	}

	async candidates(
		bible: ArtBible,
		firstVolumeChapters: readonly string[],
		creatorMainVisual?: string,
		supplemental: Candidate[] = [],
		illustrations?: ReadonlyMap<string, Candidate>,
	): Promise<VisualCandidates> {
		const styleScope = await entryOwner(
			this.project,
			this.options.readScope ?? this.scope,
			this.scope,
			projectFiles.style,
			bible.style.id,
		)
		const cachePath = (path: string) =>
			projectFiles.style(styleScope).path.replace('bible/style.json', path)
		const matting: CostumeCandidateBudget['matting'] = {}
		// A missing main visual or a thrown job fails the whole batch. Its signal
		// stops queued candidates from starting and aborts the ones drawing, so
		// nothing writes into the candidate cache after the batch rejects.
		const batch = new AbortController()
		const signal = this.options.signal
			? AbortSignal.any([this.options.signal, batch.signal])
			: batch.signal
		const painter = new ArtProduction(this.project, { ...this.options, signal })
		const persistCandidate = async (
			path: string,
			png: Buffer,
			portrait: boolean,
		) => {
			const profile = await painter.saveWebp(
				path,
				png,
				this.outputSize(portrait),
				this.configuredProfile(),
				true,
			)
			await this.writeRegistry(() => recordProfile(this.project, path, profile))
		}
		const style = bible.style.description
		// Confirm-point-1 candidates are independent images: main visuals, costume
		// candidates and EPUB-illustration edits all generate concurrently through
		// one lane pool bounded by the configured image concurrency (spec §2.7).
		const lanes = pool(Math.max(1, this.options.image.concurrency))

		// ---- job assembly (deterministic order; execution is concurrent) ----
		type VisualJob = {
			group: { kind: 'main'; index: number } | { kind: 'costume'; key: string }
			id: string
			path: string
			fallbackPath: string
			drawing: Drawing
			portrait: boolean
			optionalReference: boolean
			budget?: CostumeCandidateBudget
		}
		const jobs: VisualJob[] = []
		const mainPaths: { id: string; path: string }[] = []
		for (const i of [1, 2, 3]) {
			const id = `visual-${i}`
			const path =
				i === 1 && creatorMainVisual
					? creatorMainVisual
					: cachePath(`candidates/style/${id}.webp`)
			mainPaths.push({ id, path })
			if (path === creatorMainVisual) continue
			jobs.push({
				group: { kind: 'main', index: i - 1 },
				id,
				path,
				fallbackPath: path.replace(/\.webp$/, '-fallback.webp'),
				drawing: {
					kind: 'main-visual',
					description: `构图候选 ${i}：${style}`,
					style,
					references: this.styleReferences(bible.style),
					characters: [],
					keep: [],
				},
				portrait: false,
				optionalReference: false,
			})
		}
		type CostumeGroup = {
			key: string
			characterId: string
			costumeId: string
			order: { id: string; path: string; fallbackPath: string }[]
			budget: { edit: CostumeCandidateBudget; generate: CostumeCandidateBudget }
		}
		const costumeGroups: CostumeGroup[] = []
		for (const character of bible.characters) {
			if (
				!character.major ||
				!character.firstSeenChapter ||
				!firstVolumeChapters.includes(character.firstSeenChapter)
			)
				continue
			const budget = {
				edit: { matting },
				generate: { matting },
			}
			const illustration = illustrations?.get(character.id)
			const illustrationKey = illustration
				? createHash('sha256')
						.update(await this.project.readFile(illustration.cachePath))
						.digest('hex')
				: undefined
			for (const costume of character.costumes ?? []) {
				const key = `${character.id}/${costume.id}`
				const group: CostumeGroup = {
					key,
					characterId: character.id,
					costumeId: costume.id,
					order: [],
					budget,
				}
				const references = this.styleReferences(bible.style)
				const designReference = characterDesignReference(character)
				if (designReference) references.push(designReference)
				const directory = `candidates/characters/${character.id}/${costume.id}`
				for (const i of [1, 2, 3]) {
					const drawing: Drawing = {
						kind: 'character',
						description: `造型候选 ${i}：${costume.description}`,
						characterDescriptionFallback: characterBriefFallback(
							character,
							costume.description,
						),
						style,
						references,
						characters: [character],
						keep: [],
					}
					if (i === 1 && illustration) {
						const id = 'costume-epub'
						const path = cachePath(
							`${directory}/costume-epub-${illustrationKey}.webp`,
						)
						group.order.push({
							id,
							path,
							fallbackPath: path.replace(/\.webp$/, '-fallback.webp'),
						})
						jobs.push({
							group: { kind: 'costume', key },
							id,
							path,
							fallbackPath: path.replace(/\.webp$/, '-fallback.webp'),
							drawing: {
								...drawing,
								references: [
									...this.styleReferences(bible.style),
									{
										role: 'identity',
										path: illustration.cachePath,
										label: `${character.id} EPUB character design reference`,
									},
								],
							},
							portrait: true,
							optionalReference: true,
							budget: budget.edit,
						})
						continue
					}
					const id = `costume-${i}`
					const path = cachePath(`${directory}/${id}.webp`)
					group.order.push({
						id,
						path,
						fallbackPath: path.replace(/\.webp$/, '-fallback.webp'),
					})
					const usesEdit = drawing.references.some(
						generationReferenceFilter(drawing),
					)
					jobs.push({
						group: { kind: 'costume', key },
						id,
						path,
						fallbackPath: path.replace(/\.webp$/, '-fallback.webp'),
						drawing,
						portrait: true,
						optionalReference: false,
						budget: usesEdit ? budget.edit : budget.generate,
					})
				}
				costumeGroups.push(group)
			}
		}

		// ---- concurrent execution ----
		type JobOutcome = {
			job: VisualJob
			saved: boolean
			fallback?: { png?: Buffer }
			failure?: Error
		}
		const draw = async (job: VisualJob): Promise<JobOutcome> => {
			if (await this.file(job.path)) return { job, saved: true }
			if (await this.file(job.fallbackPath))
				return { job, saved: false, fallback: {} }
			const result = await painter.paint(
				job.drawing,
				this.nativeSize(job.portrait),
				job.portrait,
				false,
				job.optionalReference,
				job.budget,
				undefined,
				1,
				job.group.kind === 'costume' ? `${job.group.key}/${job.id}` : job.id,
			)
			let failure: Error | undefined
			if ('issue' in result) {
				if (result.stop === 'provider-unsupported')
					throw new Error(result.issue)
				if (
					result.stop !== 'reference' &&
					result.stop !== 'matting' &&
					!(result.stop === 'moderation' && matting.error)
				)
					failure = new Error(result.issue)
			}
			const retained = 'png' in result ? result.png : result.reviewed
			if (!retained)
				return { job, saved: false, ...(failure ? { failure } : {}) }
			if ('issue' in result && !result.mainWouldOffer)
				return {
					job,
					saved: false,
					fallback: { png: retained },
					...(failure ? { failure } : {}),
				}
			await persistCandidate(job.path, retained, job.portrait)
			return { job, saved: true }
		}
		const settled = await Promise.allSettled(
			jobs.map((job) =>
				lanes.run(
					async () => {
						try {
							const outcome = await draw(job)
							if (
								job.group.kind === 'main' &&
								!outcome.saved &&
								!(await this.file(job.path))
							)
								throw outcome.failure ?? new Error('没有生成可用图片。')
							return outcome
						} catch (error) {
							batch.abort(error)
							throw error
						}
					},
					{ signal },
				),
			),
		)
		signal.throwIfAborted()
		const outcomes = settled.map((result) => {
			if (result.status === 'rejected') throw result.reason
			return result.value
		})

		// ---- deterministic assembly in declared order ----
		const byKey = new Map<string, JobOutcome[]>()
		for (const outcome of outcomes) {
			const key =
				outcome.job.group.kind === 'main'
					? `main:${outcome.job.group.index}`
					: outcome.job.group.key
			const list = byKey.get(key) ?? []
			list.push(outcome)
			byKey.set(key, list)
		}
		// Every main visual job saved its image, otherwise the batch threw above.
		const mainVisuals: Candidate[] = mainPaths.map(({ id, path }) => ({
			id,
			cachePath: path,
		}))
		const characters: VisualCandidates['characters'] = []
		for (const group of costumeGroups) {
			const list = byKey.get(group.key) ?? []
			const candidates: Candidate[] = []
			let fallback: (Candidate & { png?: Buffer }) | undefined
			let failure: Error | undefined
			for (const order of group.order) {
				const outcome = list.find(({ job }) => job.id === order.id)
				if (!outcome?.saved) {
					if (await this.file(order.path)) {
						candidates.push({ id: order.id, cachePath: order.path })
						continue
					}
					if (outcome?.failure) failure ??= outcome.failure
					if (outcome?.fallback)
						fallback ??= {
							id: order.id,
							cachePath: order.fallbackPath,
							...(outcome.fallback.png ? { png: outcome.fallback.png } : {}),
						}
					else if (await this.file(order.fallbackPath))
						fallback ??= { id: order.id, cachePath: order.fallbackPath }
					continue
				}
				candidates.push({ id: order.id, cachePath: order.path })
			}
			if (!candidates.length && fallback) {
				const { id, cachePath, png } = fallback
				if (png) await persistCandidate(cachePath, png, true)
				candidates.push({ id, cachePath })
			}
			if (!candidates.length && failure) throw failure
			if (candidates.length)
				characters.push({
					characterId: group.characterId,
					costumeId: group.costumeId,
					candidates,
				})
		}
		return {
			mainVisuals,
			characters,
			supplemental,
			...(matting.error ? { mattingUnavailable: true } : {}),
		}
	}

	async confirmVisual(
		style: Style,
		pool: VisualCandidates,
		selection: {
			mainVisualId: string
			supplementalIds: readonly string[]
			characters: readonly {
				characterId: string
				costumeId: string
				candidateId: string
			}[]
		},
	) {
		const find = (candidates: readonly Candidate[], id: string) => {
			const match = candidates.find((candidate) => candidate.id === id)
			if (!match) throw new Error(`Unknown visual candidate: ${id}`)
			return match.cachePath
		}
		if (
			selection.supplementalIds.length > 2 ||
			new Set(selection.supplementalIds).size !==
				selection.supplementalIds.length ||
			selection.supplementalIds.includes(selection.mainVisualId) ||
			selection.characters.length !== pool.characters.length
		)
			throw new Error('Invalid visual selection')
		const main = find(pool.mainVisuals, selection.mainVisualId)
		const supplemental = selection.supplementalIds.map((id) =>
			find(pool.supplemental, id),
		)
		const costumes = pool.characters.map(
			({ characterId, costumeId, candidates }) => {
				const matches = selection.characters.filter(
					(item) =>
						item.characterId === characterId && item.costumeId === costumeId,
				)
				if (matches.length !== 1)
					throw new Error(`Select a candidate for ${characterId}/${costumeId}`)
				return {
					id: `${characterId}/${costumeId}/neutral`,
					path: find(candidates, matches[0].candidateId),
				}
			},
		)
		const references: NonNullable<Style['references']> = []
		const styleScope = await entryOwner(
			this.project,
			this.options.readScope ?? this.scope,
			this.scope,
			projectFiles.style,
			style.id,
		)
		for (const [i, source] of [main, ...supplemental].entries()) {
			const path = projectFiles
				.style(styleScope)
				.path.replace(
					'bible/style.json',
					i === 0
						? 'assets/style/main-visual.webp'
						: `assets/style/supplemental-${i}.webp`,
				)
			await this.saveWebp(
				path,
				await this.project.readFile(source),
				this.outputSize(false),
				this.resizeProfile(),
			)
			await this.writeRegistry(async () => {
				const profile = (await readProfiles(this.project))[source]?.profile
				await recordProfile(this.project, path, profile ?? this.resizeProfile())
			})
			references.push({
				path,
				description: i === 0 ? '主视觉' : '补充画风参考',
			})
		}
		await this.writeRegistry(async () => {
			const registry = await this.registry()
			const profiles = await readProfiles(this.project)
			for (const { id, path } of costumes) {
				const existing = registry.entries.find((entry) => entry.id === id)
				const destination =
					existing?.path ?? this.scoped(`assets/characters/${id}.webp`)
				await this.saveWebp(
					destination,
					await this.project.readFile(path),
					this.outputSize(true),
					this.resizeProfile(),
				)
				await recordProfile(
					this.project,
					destination,
					profiles[path]?.profile ?? this.resizeProfile(),
				)
				if (existing) {
					existing.status = 'drawn'
					delete existing.mattingUnavailableIssue
				} else
					registry.entries.push({
						id,
						path: destination,
						type: 'character',
						status: 'drawn',
						aliases: [],
					})
			}
			await this.persistRegistry(registry)
		})
		const chosen: Style = { ...style, status: 'confirmed', references }
		await this.writeRegistry(() =>
			persistOwnedEntries(
				this.project,
				this.options.readScope ?? this.scope,
				this.scope,
				projectFiles.style,
				[chosen],
			),
		)
		return chosen
	}
}

function characterDesignReference(
	character: ArtBible['characters'][number],
): Drawing['references'][number] | undefined {
	const reference = character.references?.[0]
	if (reference)
		return {
			role: 'identity',
			path: reference.path,
			label: `${character.id} character design reference`,
		}
}
