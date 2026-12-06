import {
	type ChapterPreview,
	formatVersion,
	projectFiles,
	type VolumeDigest,
} from '@novelive/format/model'
import { withAgentWorkflow } from '../agent/trace-context.js'
import type { TextConnection } from '../models/text'
import {
	type PreviewChapter,
	type PreviewDigest,
	previewBook,
} from '../preview'
import type { Project } from '../project'
import {
	type SynthesisOptions,
	synthesizeVolume,
	type VolumeSynthesis,
} from '../synthesis'
import { withUsage } from '../usage'

export { importTxt, type TxtImportOptions } from '../import/txt'
export { importTxtProject, reviseTxtProject } from '../import/wizard'
export interface PrepareVolumeOptions
	extends Omit<SynthesisOptions, 'connection'> {
	previewConnection: TextConnection
	synthesisConnection: TextConnection
	/**
	 * Vision-capable connection crop-bearing entity cards run on (spec
	 * 「插图人物参考」), forwarded into synthesis. Production resolves it from
	 * the same vision-validated role the crop pass itself uses.
	 */
	visionConnection?: TextConnection
	/** Digests of preceding volumes, passed to synthesis as context. */
	previousDigests?: readonly VolumeDigest[]
	/** Stricter source-wording extraction, forwarded to the preview stage. */
	preserveSourceWording?: boolean
	/** Live preview progress counters (production snapshot). */
	previewProgress?: {
		onChapterStart?: (chapterId: string) => void
		onChapterDone?: (chapterId: string) => void
	}
}

/** Everything the synthesis of one volume needs, previews already stored. */
export interface PreparedVolume {
	chapterIds: string[]
	previews: ChapterPreview[]
	digests: PreviewDigest[]
}

/**
 * First phase of volume preparation: read the volume's chapter texts and run
 * the per-chapter previews plus volume digest. Independent per volume — the
 * series preparer overlaps this phase of volume N+1 with the synthesis of
 * volume N.
 */
export async function prepareChapters(
	project: Project,
	volumeId: string,
	{
		previewConnection,
		concurrency,
		previewProgress,
		...options
	}: PrepareVolumeOptions,
): Promise<PreparedVolume> {
	const series = await project.read(projectFiles.series)
	if (!series.volumeIds.includes(volumeId))
		throw new Error(`Unknown project volume: ${volumeId}`)
	const volume = await project.read(projectFiles.volume(volumeId))
	const works = await Promise.all(
		volume.workIds.map((workId) =>
			project.read(projectFiles.work(volumeId, workId)),
		),
	)
	const chapterIds = works.flatMap((work) => work.chapterIds)
	if (!chapterIds.length) return { chapterIds, previews: [], digests: [] }
	const chapters: PreviewChapter[] = []
	for (const chapterId of chapterIds) {
		options.signal?.throwIfAborted()
		const body = (
			await project.readFile(projectFiles.chapterText(chapterId))
		).toString('utf8')
		const owner = works.find((work) => work.chapterIds.includes(chapterId))
		chapters.push({
			chapterId,
			volumeId,
			paragraphs: body ? body.replace(/\n$/, '').split('\n\n') : [],
			...(owner ? { workId: owner.workId } : {}),
		})
	}
	const runPreview = () =>
		previewBook(project, chapters, {
			connection: previewConnection,
			language: options.language,
			preserveSourceWording: options.preserveSourceWording,
			fetch: options.fetch,
			signal: options.signal,
			concurrency,
			...(previewProgress?.onChapterStart
				? { onChapterStart: previewProgress.onChapterStart }
				: {}),
			...(previewProgress?.onChapterDone
				? { onChapterDone: previewProgress.onChapterDone }
				: {}),
		})
	const workId = volume.workIds[0]
	const preview = workId
		? await withUsage(project, workId, 'preview', runPreview)
		: await runPreview()
	return { chapterIds, ...preview }
}

/**
 * Second phase: synthesize a prepared volume. Runs in volume order in the
 * series preparer so volume N+1's bible patch builds on volume N's
 * publication.
 */
export async function synthesizePreparedVolume(
	project: Project,
	volumeId: string,
	prepared: PreparedVolume,
	{ synthesisConnection, ...options }: PrepareVolumeOptions,
): Promise<{
	previews: ChapterPreview[]
	digests: PreviewDigest[]
	synthesis: VolumeSynthesis
}> {
	if (!prepared.chapterIds.length) {
		options.commitPublication?.()
		return {
			previews: [],
			digests: [],
			synthesis: {
				formatVersion,
				volumeId,
				overview: '',
				chapters: [],
				biblePatch: [],
				glossaryPatch: [],
				conflicts: [],
				glossaryConflicts: [],
			},
		}
	}
	const series = await project.read(projectFiles.series)
	const volumeIndex = series.volumeIds.indexOf(volumeId)
	if (volumeIndex === -1) throw new Error(`Unknown project volume: ${volumeId}`)
	const volume = await project.read(projectFiles.volume(volumeId))
	const works = await Promise.all(
		volume.workIds.map((workId) =>
			project.read(projectFiles.work(volumeId, workId)),
		),
	)
	const synthesis = await synthesizeVolume(
		project,
		volumeId,
		prepared.chapterIds,
		{
			...options,
			scope:
				options.scope ??
				(works.length === 1
					? { level: 'work', volumeId, workId: works[0].workId }
					: { level: 'volume', volumeId }),
			connection: synthesisConnection,
			incremental: options.incremental ?? volumeIndex > 0,
		},
	)
	return {
		previews: prepared.previews,
		digests: prepared.digests,
		synthesis,
	}
}

/**
 * Single-volume convenience: preview then synthesize, strictly ordered.
 * Multi-volume series use `prepareSeries`, which overlaps the phases.
 */
export async function prepareVolume(
	project: Project,
	volumeId: string,
	options: PrepareVolumeOptions,
): Promise<{
	previews: ChapterPreview[]
	digests: PreviewDigest[]
	synthesis: VolumeSynthesis
}> {
	return withAgentWorkflow(async () => {
		const prepared = await prepareChapters(project, volumeId, options)
		const volume = await project.read(projectFiles.volume(volumeId))
		const workId = volume.workIds[0]
		const runSynthesis = () =>
			synthesizePreparedVolume(project, volumeId, prepared, options)
		return workId
			? withUsage(project, workId, 'synthesize', runSynthesis)
			: runSynthesis()
	})
}
