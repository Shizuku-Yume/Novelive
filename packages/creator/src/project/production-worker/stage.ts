import { projectFiles } from '@novelive/format/model'
import { formatScript } from '@novelive/format/script'
import { contentRevision } from '../../editor/history/storage'
import { type ArtJob, directChapterArt } from '../../pipeline/art'
import { playbackAssetIds } from '../../pipeline/art/plan'
import {
	assemblePublishedScript,
	publishedScriptDigest,
} from '../../pipeline/writing/ledger'
import type { StepContext } from '../../scheduler/chapter'
import { existing } from '../../synthesis/patch'
import { settledChapterImageBudget } from '../../usage/spend'
import { encodeProjectDocument } from '../index'
import {
	commitProductionCheckpoint,
	productionDraftPath as draft,
} from '../production-checkpoint'
import { confirmedPortrait, drawing, drawingMetadata } from './draw'
import { input } from './input'
import { productionBible } from './models'
import type { WorkerState } from './state'
import { compiled, step } from './write-review'

/**
 * Stage step: the art director turns the reviewed chapter script into staging
 * instructions plus the chapter image list, registers the new drawing jobs and
 * commits the per-scene files, registry updates and image dependencies through
 * the production checkpoint.
 */
export function stageStep(state: WorkerState, ctx: StepContext) {
	return step(async () => {
		const { project, volumeId, work, models, fetch } = state
		const { current, paragraphs, scriptOptions } = await input(state, ctx)
		const bible = (await productionBible(project, volumeId, work.workId)).art
		const service = state.art(ctx.signal)
		const script = (await project.readFile(draft(ctx.chapterId))).toString()
		const limit = await settledChapterImageBudget(
			project.database,
			work.workId,
			ctx.signal,
			state.currentBudget(),
		)
		const registry = await service.registry()
		const previousBases = new Map<string, string>()
		const reusedImages = new Set<string>()
		// Every registered asset's visible description lives in its drawing
		// metadata; the director's reuse check reads them so a declared item
		// that merely paraphrases an existing asset can be rejected with the
		// registered id as the suggestion.
		const assetDescriptions = new Map<string, string>()
		for (const entry of registry.entries) {
			const metadata = await existing(() => drawingMetadata(state, entry.id))
			if (metadata?.job.description)
				assetDescriptions.set(entry.id, metadata.job.description)
			if (limit === undefined) continue
			if (
				entry.status === 'placeholder' &&
				(await existing(() => project.readFile(entry.path)))
			)
				reusedImages.add(entry.id)
			if (
				entry.status === 'drawn' ||
				!['expression', 'variant'].includes(entry.type)
			)
				continue
			if (metadata && 'baseAssetId' in metadata.job)
				previousBases.set(entry.id, metadata.job.baseAssetId)
		}
		const staged = await directChapterArt(script, bible, registry, {
			main: models.artist,
			fetch,
			customMarks: scriptOptions.customMarks,
			signal: ctx.signal,
			...(ctx.execution ? { execution: ctx.execution } : {}),
			db: project.database,
			workId: work.workId,
			chapterId: ctx.chapterId,
			concurrency: models.textConcurrency,
			assetDescriptions,
			...(ctx.recordStepIssue ? { recordStepIssue: ctx.recordStepIssue } : {}),
			...(limit === undefined
				? {}
				: {
						imageBudget: {
							limit,
							previousBases,
							reusedImages,
							paragraphIds: paragraphs.map(({ id }) => id),
							speakers: scriptOptions.speakers,
						},
					}),
		})
		ctx.signal.throwIfAborted()
		if (staged.trimmed.length) ctx.recordStageTrim?.(staged.trimmed)
		if (staged.unresolved.length)
			ctx.recordStepIssue?.(
				'美术导演未完全通过校验，舞台指令可能需要人工处理。',
			)
		const dependencies = new Map<string, ArtJob>()
		const sceneIds: string[] = []
		await service.register(
			staged.items,
			bible,
			staged.merges,
			undefined,
			async ({ jobs, registry: { entries }, cg }, registryFiles) => {
				const output = compiled(staged.script, paragraphs, {
					...scriptOptions,
					assets: entries,
				})
				const planned = new Map(jobs.map((job) => [job.assetId, job]))
				const byId = new Map(entries.map((entry) => [entry.id, entry]))
				for (const id of playbackAssetIds(output.scenes)) {
					if (byId.get(id)?.status === 'drawn') continue
					const job = planned.get(id) ?? (await drawingMetadata(state, id)).job
					dependencies.set(id, job)
				}
				for (const job of dependencies.values()) {
					if ('baseAssetId' in job && !dependencies.has(job.baseAssetId)) {
						const base =
							planned.get(job.baseAssetId) ??
							(
								await existing(() =>
									drawingMetadata(state, job.baseAssetId),
								).then(
									(metadata) =>
										metadata ?? confirmedPortrait(job.baseAssetId, bible),
								)
							).job
						dependencies.set(base.assetId, base)
					}
				}
				const files = new Map<string, string | Uint8Array>()
				for (const job of jobs) {
					ctx.signal.throwIfAborted()
					files.set(
						drawing(job.assetId),
						JSON.stringify({
							job,
							cg: staged.cgReferences.get(job.assetId),
						}),
					)
				}
				const sceneTexts: string[] = []
				for (const { scene } of output.scenes) {
					if (!scene.id) throw new Error('Missing compiled scene ID')
					sceneIds.push(scene.id)
					ctx.signal.throwIfAborted()
					const text = formatScript([scene])
					sceneTexts.push(text)
					files.set(
						projectFiles.scene(state.ref(ctx.chapterId), scene.id),
						text,
					)
				}
				// The ledger was closed on the pre-staging script, so only here —
				// with the published scene files — can it be pinned to what they
				// carry. Editor edits later rewrite scene files without touching
				// the ledger, and the digest mismatch is what tells the next
				// chapter's input assembly to rebuild the hand-off. A ledger the
				// close never wrote stays absent: there is nothing to pin.
				const ledgerFile = projectFiles.ledger(ctx.chapterId)
				const closedLedger = await existing(() => project.read(ledgerFile))
				if (closedLedger)
					files.set(
						ledgerFile.path,
						encodeProjectDocument(ledgerFile, {
							...closedLedger,
							scriptDigest: publishedScriptDigest(
								assemblePublishedScript(sceneTexts),
							),
						}),
					)
				for (const [path, content] of registryFiles) files.set(path, content)
				ctx.signal.throwIfAborted()
				const chapterFile = projectFiles.chapter(state.ref(ctx.chapterId))
				files.set(
					chapterFile.path,
					encodeProjectDocument(chapterFile, { ...current, cg, sceneIds }),
				)
				if (ctx.attempt)
					await commitProductionCheckpoint(
						project,
						ctx.attempt,
						contentRevision([script, bible, registry]),
						files,
						{ stage: 'stage', dependencies: [...dependencies.values()] },
						ctx.signal,
					)
				else {
					for (const [path, content] of files)
						await project.writeFile(path, content)
				}
			},
		)
		return [...dependencies.values()]
	})
}
