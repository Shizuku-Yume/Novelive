import { createHash } from 'node:crypto'
import { projectFiles } from '@novelive/format/model'
import { pool } from '../../agent/index.js'
import { entryOwner } from '../../project/series/ownership'
import { recordProfile } from '../postprocess'
import {
	characterBriefFallback,
	characterDesignReference,
	generationReferenceFilter,
} from './drawing'
import { saveWebp } from './install'
import { paint } from './paint'
import type { ArtBible } from './plan'
import {
	type ArtContext,
	type Candidate,
	type CostumeCandidateBudget,
	configuredProfile,
	createArtContext,
	file,
	nativeSize,
	outputSize,
	styleReferences,
	type VisualCandidates,
	writeRegistry,
} from './production'
import type { Drawing } from './prompt'

/** Live preparation progress for the confirm-point-1 candidate batch:
 * totals are the assembled job count; one call per settled job with its
 * failure state. */
export type CandidateProgress = {
	begin: (total: number) => void
	jobDone: (id: string, failed: boolean) => void
}

/** Selects which assembled jobs (re)run; absent runs the whole batch.
 * Regeneration passes the target ids — journal/file reuse still short-circuits
 * whatever was not deleted, so the batch cost stays honest. */
export type CandidateJobFilter = (job: {
	id: string
	group: { kind: 'main'; index: number } | { kind: 'costume'; key: string }
}) => boolean

export async function candidates(
	ctx: ArtContext,
	bible: ArtBible,
	firstVolumeChapters: readonly string[],
	creatorMainVisual?: string,
	supplemental: Candidate[] = [],
	illustrations?: ReadonlyMap<string, Candidate>,
	progress?: CandidateProgress,
	filter?: CandidateJobFilter,
): Promise<VisualCandidates> {
	const styleScope = await entryOwner(
		ctx.project,
		ctx.options.readScope ?? ctx.scope,
		ctx.scope,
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
	const signal = ctx.options.signal
		? AbortSignal.any([ctx.options.signal, batch.signal])
		: batch.signal
	const painter = createArtContext(ctx.project, { ...ctx.options, signal })
	const persistCandidate = async (
		path: string,
		png: Buffer,
		portrait: boolean,
	) => {
		const profile = await saveWebp(
			painter,
			path,
			png,
			outputSize(ctx, portrait),
			configuredProfile(ctx),
		)
		await writeRegistry(ctx, () => recordProfile(ctx.project, path, profile))
	}
	const style = bible.style.description
	// Confirm-point-1 candidates are independent images: main visuals, costume
	// candidates and EPUB-illustration edits all generate concurrently through
	// one lane pool bounded by the configured image concurrency (spec §2.7).
	const lanes = pool(Math.max(1, ctx.options.image.concurrency))
	// Per-group failure counts (PREP-9): costume groups count on their own
	// `failed` field, main visuals accumulate here; both return in the pool so
	// the confirm page can say how many candidates never materialized.
	let failedMainVisuals = 0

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
				references: styleReferences(bible.style),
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
		failed: number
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
					.update(await ctx.project.readFile(illustration.cachePath))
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
				failed: 0,
			}
			const references = styleReferences(bible.style)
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
								...styleReferences(bible.style),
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

	// Regeneration batches subset the jobs but still assemble the full pool:
	// untouched candidates resolve from the existing-file check at assembly.
	const runnable = filter ? jobs.filter(filter) : jobs
	progress?.begin(runnable.length)

	// ---- concurrent execution ----
	type JobOutcome = {
		job: VisualJob
		saved: boolean
		fallback?: { png?: Buffer }
		failure?: Error
	}
	const draw = async (job: VisualJob): Promise<JobOutcome> => {
		if (await file(ctx, job.path)) return { job, saved: true }
		if (await file(ctx, job.fallbackPath))
			return { job, saved: false, fallback: {} }
		const result = await paint(
			painter,
			job.drawing,
			nativeSize(ctx, job.portrait),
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
			if (result.stop === 'provider-unsupported') throw new Error(result.issue)
			if (
				result.stop !== 'reference' &&
				result.stop !== 'matting' &&
				!(result.stop === 'moderation' && matting.error)
			)
				failure = new Error(result.issue)
		}
		const retained = 'png' in result ? result.png : result.reviewed
		if (!retained) return { job, saved: false, ...(failure ? { failure } : {}) }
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
		runnable.map((job) =>
			lanes.run(
				async () => {
					let reported = false
					try {
						const outcome = await draw(job)
						reported = true
						progress?.jobDone(job.id, outcome.failure !== undefined)
						if (outcome.failure !== undefined) {
							const group = job.group
							if (group.kind === 'main') failedMainVisuals += 1
							else {
								const owner = costumeGroups.find(({ key }) => key === group.key)
								if (owner) owner.failed += 1
							}
						}
						if (
							job.group.kind === 'main' &&
							!outcome.saved &&
							!(await file(ctx, job.path))
						)
							throw outcome.failure ?? new Error('没有生成可用图片。')
						return outcome
					} catch (error) {
						if (!reported) progress?.jobDone(job.id, true)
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
	}) as JobOutcome[]

	// ---- deterministic assembly in declared order ----
	// Jobs outside the filter never ran: their outcomes are the pure file
	// state, so a partial regeneration still assembles the full pool.
	for (const job of jobs) {
		if (runnable.includes(job)) continue
		if (await file(ctx, job.path)) {
			outcomes.push({ job, saved: true })
			continue
		}
		if (await file(ctx, job.fallbackPath))
			outcomes.push({ job, saved: false, fallback: {} })
		else outcomes.push({ job, saved: false })
	}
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
				if (await file(ctx, order.path)) {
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
				else if (await file(ctx, order.fallbackPath))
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
				...(group.failed ? { failed: group.failed } : {}),
			})
	}
	return {
		mainVisuals,
		characters,
		supplemental,
		...(matting.error ? { mattingUnavailable: true } : {}),
		...(failedMainVisuals ? { failedMainVisuals } : {}),
	}
}
