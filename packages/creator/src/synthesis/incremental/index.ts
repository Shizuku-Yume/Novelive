import { projectFiles, type VolumeDigest } from '@novelive/format/model'
import { withAgentWorkflow } from '../../agent/trace-context.js'
import { buildTextModel } from '../../models/text'
import type { Project } from '../../project'
import { optionalFile } from '../../project/series/resolve'
import {
	type PrepareVolumeOptions,
	prepareChapters,
	synthesizePreparedVolume,
} from '../../project-pipeline'
import { withUsage } from '../../usage'
import { synthesisFiles, synthesisInputFingerprint } from '../index'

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
export async function prepareSeries(
	project: Project,
	options: PrepareVolumeOptions & {
		skipVolume?: (volumeId: string) => Promise<boolean>
		onReady?: (
			volumeId: string,
			result: Awaited<ReturnType<typeof synthesizePreparedVolume>>,
		) => void | Promise<void>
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
	const startPreview = (index: number) =>
		prepareChapters(project, series.volumeIds[index], {
			...options,
			signal,
			language: languages[index],
		}).then(
			(result) => () => result,
			(error: unknown) => () => {
				throw error
			},
		)

	let lookahead: ReturnType<typeof startPreview> | undefined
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
					})
			const run = () =>
				synthesizePreparedVolume(project, volumeId, digested, {
					...options,
					signal,
					language: languages[index],
					previousDigests,
					incremental: options.incremental ?? index > 0,
				})
			const result = canReuse
				? {
						previews: digested.previews,
						digests: digested.digests,
						synthesis: existingResult,
					}
				: workId
					? await withUsage(project, workId, 'synthesize', run)
					: await run()
			await options.onReady?.(volumeId, result)
		}
	} finally {
		// Any primary error propagates out of the try body itself; aborting the
		// linked signal stops the orphaned lookahead, and the settled lookahead
		// promise cannot reject, so awaiting it here only waits for the
		// in-flight preview to finish without swallowing anything.
		localAbort.abort()
		await lookahead
	}
}
