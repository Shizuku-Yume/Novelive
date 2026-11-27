import {
	type ChapterPreview,
	formatVersion,
	projectFiles,
} from '@novelive/format/model'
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

export { importTxt, type TxtImportOptions } from '../import/txt'
export { importTxtProject, reviseTxtProject } from '../import/wizard'

export interface PrepareVolumeOptions
	extends Omit<SynthesisOptions, 'connection'> {
	previewConnection: TextConnection
	synthesisConnection: TextConnection
	/** Text-stage parallelism (preview chapters); defaults inside previewBook. */
	concurrency?: number
}

export async function prepareVolume(
	project: Project,
	volumeId: string,
	{
		previewConnection,
		synthesisConnection,
		concurrency,
		...options
	}: PrepareVolumeOptions,
): Promise<{
	previews: ChapterPreview[]
	digests: PreviewDigest[]
	synthesis: VolumeSynthesis
}> {
	const series = await project.read(projectFiles.series)
	const volumeIndex = series.volumeIds.indexOf(volumeId)
	if (volumeIndex === -1) throw new Error(`Unknown project volume: ${volumeId}`)
	const volume = await project.read(projectFiles.volume(volumeId))
	const works = await Promise.all(
		volume.workIds.map((workId) =>
			project.read(projectFiles.work(volumeId, workId)),
		),
	)
	const chapterIds = works.flatMap((work) => work.chapterIds)
	if (!chapterIds.length)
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
	const preview = await previewBook(project, chapters, {
		connection: previewConnection,
		language: options.language,
		preserveSourceWording: options.preserveSourceWording,
		fetch: options.fetch,
		signal: options.signal,
		concurrency,
	})
	const synthesis = await synthesizeVolume(project, volumeId, chapterIds, {
		...options,
		scope:
			options.scope ??
			(works.length === 1
				? { level: 'work', volumeId, workId: works[0].workId }
				: { level: 'volume', volumeId }),
		connection: synthesisConnection,
		incremental: options.incremental ?? volumeIndex > 0,
	})
	return { ...preview, synthesis }
}
