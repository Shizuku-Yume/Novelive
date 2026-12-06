import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { ImageJobResult } from '@novelive/format/model'
import sharp from 'sharp'
import { readProfiles, recordProfile } from '../postprocess'
import { MattingUnavailableError } from './background'
import { spriteFrameIssue } from './check'
import type { CgReferences } from './director'
import {
	baseKeep,
	characterBriefFallback,
	characterDesignReference,
	selectStyleReferences,
	styleDescriptionText,
} from './drawing'
import { saveWebp } from './install'
import { paint } from './paint'
import { persistAttentionCandidates, savePlaceholder } from './placeholders'
import type { ArtBible, ArtJob } from './plan'
import {
	type ArtContext,
	configuredProfile,
	file,
	isDrawnBase,
	nativeSize,
	outputSize,
	registry,
	resizeProfile,
	saveStatus,
	update,
	writeRegistry,
} from './production'
import type { Drawing } from './prompt'

export async function drawRegistered(
	ctx: ArtContext,
	job: ArtJob,
	bible: ArtBible,
	cg?: CgReferences,
	redraw?: { path: string; instruction?: string },
	replacePlaceholder = false,
	framingRecovery?: string,
	candidateCount?: number,
): Promise<ImageJobResult> {
	const signal = ctx.options.signal
	signal?.throwIfAborted()
	const { entries } = await registry(ctx)
	const entry = entries.find((item) => item.id === job.assetId)
	if (!entry) throw new Error(`Unregistered asset: ${job.assetId}`)
	if (replacePlaceholder && entry.status === 'placeholder') {
		await rm(join(ctx.project.root, entry.path), { force: true })
		await saveStatus(ctx, entry.id, 'pending')
	}
	if (!redraw && (await file(ctx, entry.path))) {
		if (entry.status === 'placeholder')
			return entry.mattingUnavailableIssue
				? {
						status: 'placeholder',
						issue: entry.mattingUnavailableIssue,
						reason: 'matting_unavailable',
					}
				: { status: 'placeholder', issue: '需要处理：此前绘制失败。' }
		if (entry.status === 'pending') await saveStatus(ctx, entry.id, 'drawn')
		return { status: 'drawn' }
	}
	const expression = job.kind === 'expression'
	const portrait = job.kind === 'character' || expression
	const target = nativeSize(ctx, portrait)
	const foundBase =
		'baseAssetId' in job
			? entries.find((item) => item.id === job.baseAssetId)
			: undefined
	const base =
		foundBase?.status === 'drawn' ? await file(ctx, foundBase.path) : undefined
	if ('baseAssetId' in job && (!base || !foundBase))
		return redraw
			? { status: 'placeholder', issue: '基准图未成功生成。' }
			: savePlaceholder(ctx, entry.id, '基准图未成功生成。')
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
		style: styleDescriptionText(bible.style),
		references: expression
			? []
			: selectStyleReferences(bible.style, job.kind, character?.figure),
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
				item.id === id && item.type === 'character' && item.status === 'drawn',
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
	const output = base ? await sharp(base).metadata() : outputSize(ctx, portrait)
	// Base assets (no baseAssetId) draw 2 concurrent candidates per round for
	// the reviewer to score and the best to win (spec §4.6), capped at the
	// configured concurrency so the scheduler's slot accounting matches the
	// actual fan-out; variants and expressions always derive from their base
	// and draw exactly one.
	const baseAsset = !('baseAssetId' in job)
	type MattingStop = {
		issue: string
		reason: 'matting_unavailable'
	}
	let result: Awaited<ReturnType<typeof paint>> | MattingStop
	try {
		result = await paint(
			ctx,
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
								? ctx.options.image.concurrency
								: Math.min(candidateCount, ctx.options.image.concurrency),
						),
					),
			entry.id,
		)
	} catch (error) {
		if (!(error instanceof MattingUnavailableError)) throw error
		result = { issue: error.message, reason: 'matting_unavailable' } as const
	}
	if ('issue' in result) {
		if ('reason' in result) {
			return redraw
				? { status: 'unsupported', issue: result.issue }
				: savePlaceholder(ctx, entry.id, result.issue, result.reason)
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
			const candidates = await persistAttentionCandidates(
				ctx,
				entry.id,
				result.auditedCandidates,
				output,
			)
			if (candidates.length) {
				await writeRegistry(ctx, () => update(ctx, entry.id, 'needs_attention'))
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
		return savePlaceholder(ctx, entry.id, result.issue)
	}
	const profileSource =
		foundBase ?? (redraw && isDrawnBase(entry) ? entry : undefined)
	const profile = profileSource
		? ((await readProfiles(ctx.project))[profileSource.path]?.profile ??
			resizeProfile(ctx))
		: configuredProfile(ctx)
	const path = redraw?.path ?? entry.path
	const applied = await saveWebp(ctx, path, result.png, output, profile)
	await writeRegistry(ctx, async () => {
		await recordProfile(ctx.project, path, applied)
		if (!redraw) await update(ctx, entry.id, 'drawn')
	})
	return { status: 'drawn' }
}
