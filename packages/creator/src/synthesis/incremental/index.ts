import { projectFiles, type VolumeDigest } from '@novelive/format/model'
import { withAgentWorkflow } from '../../agent/trace-context.js'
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
 * is independent per volume, so volume N+1's preview overlaps volume N's
 * synthesis. Chapter text is read lazily inside each volume task so peak
 * memory stays proportional to one volume, not the series.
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

	// Preview pipeline: every volume's chapter reads + previews start
	// immediately (bounded internally by the text concurrency pool); synthesis
	// chains in volume order behind the previous volume's publication. Each
	// volume's synthesis awaits only its own previews, so while volume N is
	// synthesizing, volume N+1's chapters are already previewing.
	const localAbort = new AbortController()
	const signal = options.signal
		? AbortSignal.any([options.signal, localAbort.signal])
		: localAbort.signal
	type Prepared = Awaited<ReturnType<typeof prepareChapters>>
	const prepared: (Promise<Prepared> | undefined)[] = series.volumeIds.map(
		(volumeId, index) => {
			if (skips[index]) return undefined
			const promise = prepareChapters(project, volumeId, {
				...options,
				signal,
				language: languages[index],
			})
			// Avoid unhandled rejections when an earlier volume throws and the
			// sequential synthesis chain never reaches later prepared promises.
			promise.catch(() => {})
			return promise
		},
	)

	try {
		const digestsByVolume = new Map<string, VolumeDigest>()
		let chain: Promise<void> = Promise.resolve()
		const completions: Promise<void>[] = []
		for (const [index, volumeId] of series.volumeIds.entries()) {
			if (skips[index]) {
				// Skipped volumes still contribute their existing digest to the
				// context of later volumes, in volume order.
				chain = chain.then(async () => {
					const digest = await optionalFile(() =>
						project.read(projectFiles.digest(volumeId)),
					)
					if (digest) digestsByVolume.set(volumeId, digest)
				})
				continue
			}
			const volume = volumes[index]
			const synthesize = async (): Promise<void> => {
				const ready = await prepared[index]
				if (!ready) return
				const digested = await ready
				const digest = await optionalFile(() =>
					project.read(projectFiles.digest(volumeId)),
				)
				if (digest) digestsByVolume.set(volumeId, digest)
				if (!digested.chapterIds.length) return
				const previousDigests = series.volumeIds
					.slice(0, index)
					.flatMap((id) => {
						const found = digestsByVolume.get(id)
						return found ? [found] : []
					})
				const workId = volume.workIds[0]
				const existingResult = !options.rerun
					? await optionalFile(() =>
							project.read(synthesisFiles(volumeId).result),
						)
					: undefined
				const expectedFingerprint = synthesisInputFingerprint({
					previews: digested.previews,
					digestSummary: digest?.summary.trim() ?? '',
					previousDigests,
					language: languages[index],
					requirements: options.requirements,
					model: options.synthesisConnection.model,
					incremental: options.incremental ?? index > 0,
				})
				const canReuse =
					existingResult !== undefined &&
					!existingResult.failures?.length &&
					existingResult.chapters.length === digested.chapterIds.length &&
					existingResult.chapters.every(
						(chapter, chapterIndex) =>
							chapter.chapterId === digested.chapterIds[chapterIndex],
					) &&
					existingResult.inputFingerprint === expectedFingerprint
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
			chain = chain.then(synthesize)
			completions.push(chain)
		}
		await settleSeries(completions)
	} catch (error) {
		localAbort.abort()
		throw error
	} finally {
		await Promise.allSettled(
			prepared.filter(
				(promise): promise is Promise<Prepared> => promise !== undefined,
			),
		)
	}
}

async function settleSeries(completions: readonly Promise<void>[]) {
	const results = await Promise.allSettled(completions)
	for (const result of results) {
		if (result.status === 'rejected') throw result.reason
	}
}
