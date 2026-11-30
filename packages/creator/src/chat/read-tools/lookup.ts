import {
	type AssetRegistry,
	type ProjectScope,
	projectFiles,
} from '@novelive/format/model'
import { existing } from '../../synthesis/patch'
import type { ReadToolsOptions } from './options'
import { notFound } from './respond'

/* Work/asset lookups of the chat read-only tools: chapter resolution with
 * titles, required-chapter validation, and layered asset registry entries. */

export interface WorkContext {
	volumeId: string
	chapterIds: string[]
	chapterTitles: Map<string, string>
}

export async function workContext({
	project,
	workId,
	volumeId,
}: ReadToolsOptions): Promise<WorkContext> {
	const work = await project.read(projectFiles.work(volumeId, workId))
	const chapterTitles = new Map<string, string>()
	await Promise.all(
		work.chapterIds.map(async (chapterId) => {
			const chapter = await existing(() =>
				project.read(projectFiles.chapter({ volumeId, workId, chapterId })),
			)
			if (chapter) chapterTitles.set(chapterId, chapter.title)
		}),
	)
	return { volumeId, chapterIds: work.chapterIds, chapterTitles }
}

export async function requireChapter(
	options: ReadToolsOptions,
	chapterId: string,
): Promise<{ volumeId: string; workId: string; chapterId: string }> {
	const { volumeId, workId, project } = options
	const work = await project.read(projectFiles.work(volumeId, workId))
	if (!work.chapterIds.includes(chapterId))
		throw notFound('chapter', chapterId, work.chapterIds)
	return { volumeId, workId, chapterId }
}

export async function assetEntries(
	options: ReadToolsOptions,
): Promise<AssetRegistry['entries']> {
	const { project, volumeId, workId } = options
	const entries = new Map<string, AssetRegistry['entries'][number]>()
	for (const scope of [
		{ level: 'series' },
		{ level: 'volume', volumeId },
		{ level: 'work', volumeId, workId },
	] as const satisfies ProjectScope[]) {
		const registry = await existing(() =>
			project.read(projectFiles.assetRegistry(scope)),
		)
		for (const entry of registry?.entries ?? []) entries.set(entry.id, entry)
	}
	return [...entries.values()]
}
