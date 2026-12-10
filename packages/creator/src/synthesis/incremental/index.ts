import { projectFiles, type VolumeDigest } from '@novelive/format/model'
import { withAgentWorkflow } from '../../agent/trace-context.js'
import { readIllustrationCropIndex } from '../../import/wizard/illustration-crops'
import { projectOmittedSections } from '../../import/wizard/omitted-source'
import { buildTextModel } from '../../models/text'
import type { Project } from '../../project'
import { optionalFile } from '../../project/series/resolve'
import {
	type PrepareVolumeOptions,
	prepareChapters,
	synthesizePreparedVolume,
} from '../../project-pipeline'
import { withUsage } from '../../usage'
import {
	buildVisionModelTolerant,
	synthesisFiles,
	synthesisInputFingerprint,
} from '../index'

/**
 * Series preparation (spec §4.2 step 6): synthesis proceeds in volume order —
 * volume N+1's patch is authored against a bible that already carries volume
 * N's entries — but the expensive part of preparation (per-chapter previews)
 * is independent per volume. Preview the current volume and at most one
 * upcoming unskipped volume, so chapter reads and previews can overlap
 * synthesis without loading the whole series.
 *
 * There is no bible-changed retry loop: every model unit of synthesis is
 * input-hashed in the run journal, so a volume re-run reuses every entity
 * whose inputs are unchanged and re-runs exactly the affected ones.
 */
/** Live preparation counters for the production snapshot: preview chapters
 * and synthesis units across the whole series. Wired by the production
 * preparation driver into a PreparationProgress reporter. */
export interface SeriesPreparationProgress {
	previewBegin: (total: number) => void
	previewChapterStart: (label: string) => void
	previewChapterDone: () => void
	previewFinish: () => void
	synthesisBegin: () => void
	synthesisUnit: (failed: boolean) => void
	synthesisStep: (step: string) => void
	synthesisFinish: () => void
}
export interface SeriesCropPass {
	/**
	 * Run the illustration crop pass against the roster of the volume whose
	 * synthesis just committed. Returns true when the persisted crop index
	 * changed as a result (first pass, or a different crop selection); false
	 * when nothing changed — the re-synthesis must not fire then, or every
	 * preparation would re-author the crop-bearing cards a second time.
	 */
	run: (volumeId: string) => Promise<boolean>
}
/**
 * The crop/vision pair the reuse fingerprint shares with the write path in
 * `synthesizeVolume`: crop pins of the persisted crop index plus the
 * tolerantly built vision model — constructed only when crops exist, so a
 * crop-free volume never invalidates on vision settings and a since-broken
 * vision configuration degrades exactly like the write path instead of
 * failing the reuse check.
 */
async function visionFingerprintInputs(
	project: Project,
	options: PrepareVolumeOptions,
): Promise<{
	cropPins?: NonNullable<
		Awaited<ReturnType<typeof readIllustrationCropIndex>>
	>['characters']
	visionModel?: ReturnType<typeof buildVisionModelTolerant>
}> {
	const cropPins = (await readIllustrationCropIndex(project))?.characters
	const visionModel = buildVisionModelTolerant(
		options.visionConnection,
		(cropPins?.length ?? 0) > 0,
	)
	return {
		cropPins,
		...(visionModel ? { visionModel } : {}),
	}
}

export async function prepareSeries(
	project: Project,
	options: PrepareVolumeOptions & {
		skipVolume?: (volumeId: string) => Promise<boolean>
		onReady?: (
			volumeId: string,
			result: Awaited<ReturnType<typeof synthesizePreparedVolume>>,
		) => void | Promise<void>
		/**
		 * Illustration crop pass hook (spec「插图人物参考」). The crop pass
		 * needs the character roster only synthesis produces, so entity cards
		 * are always authored text-only on a volume's first synthesis; after
		 * the pass lands crops, exactly the crop-bearing characters' cards
		 * are re-authored by the vision model over them. That re-authoring is
		 * not a parallel path but the volume's own synthesis re-run through
		 * the journal: the crop pins in `synthesisInputFingerprint`
		 * invalidate the whole-volume reuse exactly once, and the per-unit
		 * crop-sha pins in the card inputs then re-run only the crop-bearing
		 * characters — every other unit (and every later preparation with
		 * unchanged crops) resolves journaled at zero cost.
		 */
		cropPass?: SeriesCropPass
		preparationProgress?: SeriesPreparationProgress
	},
) {
	return withAgentWorkflow(() => prepareSeriesVolumes(project, options))
}

async function prepareSeriesVolumes(
	project: Project,
	options: Parameters<typeof prepareSeries>[1],
) {
	const series = await project.read(projectFiles.series)
	const volumes = await Promise.all(
		series.volumeIds.map((volumeId) =>
			project.read(projectFiles.volume(volumeId)),
		),
	)
	const languages = await Promise.all(
		volumes.map(async (volume) =>
			volume.workIds.length
				? (
						await project.read(
							projectFiles.work(volume.volumeId, volume.workIds[0]),
						)
					).language
				: options.language,
		),
	)
	const skips = await Promise.all(
		series.volumeIds.map(async (volumeId) => {
			options.signal?.throwIfAborted()
			return (await options.skipVolume?.(volumeId)) ?? false
		}),
	)

	const localAbort = new AbortController()
	const signal = options.signal
		? AbortSignal.any([options.signal, localAbort.signal])
		: localAbort.signal
	// The lookahead promise never rejects: the outcome settles into a thunk
	// that rethrows when invoked at the volume's own turn, so a rejection
	// surfacing before its turn can never become an unhandledRejection and
	// the error always propagates at the volume that caused it.
	const progress = options.preparationProgress
	const startPreview = (index: number) =>
		prepareChapters(project, series.volumeIds[index], {
			...options,
			signal,
			language: languages[index],
			...(progress
				? {
						previewProgress: {
							// Labels name the volume being prepared (PREP-11): a series
							// preparing volume 2 in the background reads
							// "第 2 卷标题 · 第 34 章标题" instead of an orphan chapter
							// title the creator cannot place. Single-volume projects
							// keep the bare chapter title.
							onChapterStart: (label: string) =>
								progress.previewChapterStart(
									series.volumeIds.length > 1
										? `${volumes[index].title} · ${label}`
										: label,
								),
							onChapterDone: progress.previewChapterDone,
						},
					}
				: {}),
		}).then(
			(result) => () => result,
			(error: unknown) => () => {
				throw error
			},
		)

	let lookahead: ReturnType<typeof startPreview> | undefined
	if (progress) {
		// Preview totals are deterministic before any model call: every chapter
		// of every non-skipped volume is one unit. Synthesis deliberately does
		// NOT begin here: the stage turns running on its first real unit/step
		// (wired in the production preparation driver), because synthesis is
		// strictly sequential after the previews — marking it running now would
		// show two spinning stages for work that has not started.
		const omittedSections = await projectOmittedSections(project)
		const chapterCounts = await Promise.all(
			series.volumeIds.map(async (volumeId, index) => {
				if (skips[index]) return 0
				let count = omittedSections.filter(
					(section) => section.volumeIndex === index,
				).length
				for (const workId of volumes[index].workIds)
					count += (await project.read(projectFiles.work(volumeId, workId)))
						.chapterIds.length
				return count
			}),
		)
		progress.previewBegin(chapterCounts.reduce((sum, n) => sum + n, 0))
	}
	try {
		const digestsByVolume = new Map<string, VolumeDigest>()
		for (const [index, volumeId] of series.volumeIds.entries()) {
			signal.throwIfAborted()
			let digested: Awaited<ReturnType<typeof prepareChapters>> | undefined
			if (!skips[index]) {
				const current = lookahead ?? startPreview(index)
				const nextIndex = skips.indexOf(false, index + 1)
				lookahead = nextIndex === -1 ? undefined : startPreview(nextIndex)
				digested = (await current)()
				// The last non-skipped volume's preview settling means every preview
				// unit in the series is done — later volumes' lookaheads were awaited
				// at their own turns.
				if (progress && skips.indexOf(false, index + 1) === -1)
					progress.previewFinish()
			}
			const digest = await optionalFile(() =>
				project.read(projectFiles.digest(volumeId)),
			)
			if (digest) digestsByVolume.set(volumeId, digest)
			if (!digested?.chapterIds.length) continue

			const previousDigests = series.volumeIds.slice(0, index).flatMap((id) => {
				const found = digestsByVolume.get(id)
				return found ? [found] : []
			})
			const workId = volumes[index].workIds[0]
			const existingResult = !options.rerun
				? await optionalFile(() =>
						project.read(synthesisFiles(volumeId).result),
					)
				: undefined
			const canReuse =
				existingResult !== undefined &&
				!existingResult.failures?.length &&
				existingResult.chapters.length === digested.chapterIds.length &&
				existingResult.chapters.every(
					(chapter, chapterIndex) =>
						chapter.chapterId === digested.chapterIds[chapterIndex],
				) &&
				existingResult.inputFingerprint ===
					synthesisInputFingerprint({
						previews: digested.previews,
						digestSummary: digest?.summary.trim() ?? '',
						previousDigests,
						language: languages[index],
						requirements: options.requirements,
						model: buildTextModel(options.synthesisConnection),
						incremental: options.incremental ?? index > 0,
						// Crop-bearing characters' cards are authored over the crops,
						// so the crop set is part of the synthesis input: when the crop
						// pass lands (or re-crops) after this volume first synthesized,
						// the fingerprint mismatch re-runs the volume exactly once, and
						// the per-unit journal pins limit that re-run's cost to the
						// crop-bearing characters alone. The vision model identity is
						// pinned exactly like the write path does — built tolerantly
						// and only when crops exist, so a crop-free volume never
						// invalidates on vision settings and a since-broken vision
						// configuration degrades instead of failing the reuse check.
						...(await visionFingerprintInputs(project, options)),
					})
			const run = () =>
				synthesizePreparedVolume(project, volumeId, digested, {
					...options,
					signal,
					language: languages[index],
					previousDigests,
					incremental: options.incremental ?? index > 0,
					...(progress
						? {
								progress: {
									onUnit: (outcome: 'ok' | 'degraded' | 'error') =>
										progress.synthesisUnit(outcome === 'error'),
									onStep: (step: string) =>
										progress.synthesisStep(
											series.volumeIds.length > 1
												? `${volumes[index].title} · ${step}`
												: step,
										),
								},
							}
						: {}),
				})
			let result = canReuse
				? {
						previews: digested.previews,
						digests: digested.digests,
						synthesis: existingResult,
					}
				: workId
					? await withUsage(project, workId, 'synthesize', run)
					: await run()
			// 插图人物参考（规格「插图人物参考」）：裁切需要综合产出的角色
			// 名单，所以实体卡在卷的首次综合里始终是纯文本写的；裁切落地后，
			// 有裁图的角色由视觉模型读着裁图重写外形卡。重写不是平行路径——
			// 就是这一卷自己的综合再走一遍：裁切标进 synthesisInputFingerprint
			// 使整卷复用恰好失效一次。这次重跑里，有裁图的角色因裁图 sha 标定
			// 改变而必跑；首次综合新进设定集的实体的输入也诚实地变了（committed
			// 条目进入 existing 块，与后续每卷合成依赖的原位精修同一语义），
			// 所以它们也重跑一次——这是裁切落地的一次性开销，卷级单元（消歧、
			// 分级、剧情线）无裁图输入、全部日志命中。钩子的布尔返回值区分裁切
			// 索引是否真的变了：没变就绝不能触发重跑；之后的每次准备整卷指纹
			// 命中，零模型调用。
			if (options.cropPass && result.synthesis.chapters.length) {
				signal.throwIfAborted()
				if (await options.cropPass.run(volumeId)) {
					result = workId
						? await withUsage(project, workId, 'synthesize', run)
						: await run()
				}
			}
			await options.onReady?.(volumeId, result)
		}
		progress?.synthesisFinish()
		progress?.previewFinish()
	} finally {
		// Any primary error propagates out of the try body itself; aborting the
		// linked signal stops the orphaned lookahead, and the settled lookahead
		// promise cannot reject, so awaiting it here only waits for the
		// in-flight preview to finish without swallowing anything.
		localAbort.abort()
		await lookahead
	}
}
