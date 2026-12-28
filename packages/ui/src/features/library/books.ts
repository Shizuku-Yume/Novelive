import {
	type CommandOutput,
	installedProgressKey,
} from '@novelive/creator/contract'
import { corruptProgressMarker } from '@novelive/player/contract'
import { coverImageUrl } from '../../hooks/coverImage'
import type { readInstalled } from './api'
import type { LibraryWork } from './useLibraryStore'
export type Installed = NonNullable<
	Awaited<ReturnType<typeof readInstalled>>
>[number]
export type Book = LibraryWork | Installed
export type Entry = CommandOutput<'crew.queue'>['entries'][number]
export type Chapter = { chapterId: string; title: string; playable: boolean }

export function identity(book: Book) {
	return 'version' in book
		? installedProgressKey(book.workId, book.version)
		: book.workId
}
export function selection(book: Book) {
	return {
		workId: book.workId,
		title: book.title,
		imported: 'version' in book,
		published: book.published,
		chapters: book.chapters,
		coverUrl: coverImageUrl(book.mainVisual),
		volumeTitle: 'project' in book ? book.project?.volumeTitle : undefined,
	}
}

const synopsis =
	/^(?:内容|作品|故事)?(?:简介|簡介|梗概|介紹)$|^あらすじ$|^synopsis$/i

/** 原书带简介就用简介，否则取正文开头几句。 */
async function readExcerpt(workId: string) {
	const read = (chapterId?: string) =>
		window.novelive.call('bibleAssets.sourcePage', {
			workId,
			chapterId,
			limit: 8,
		}).promise
	const opening = await read()
	const own = opening.chapters.find((c) => synopsis.test(c.title.trim()))
	const { items } = own ? await read(own.chapterId) : opening
	return items
		.map((p) => p.text)
		.filter((text) => !synopsis.test(text.trim()))
		.join(' ')
		.slice(0, own ? 400 : 150)
}

async function readProgress(id: string, chapters: Chapter[]) {
	// Validate the work/catalog independently, then classify only the progress read.
	let progressCorrupt = false
	const saved = await window.novelive.host.progress
		?.load(id)
		.catch((error: unknown) => {
			if (
				!(
					error instanceof Error &&
					error.message.endsWith(corruptProgressMarker)
				)
			)
				throw error
			progressCorrupt = true
			return undefined
		})
	const readChapters = new Set(saved?.read.map((p) => p.chapterId))
	return {
		last: chapters.find((ch) => ch.chapterId === saved?.mainline?.chapterId),
		progressCorrupt,
		readChapters,
		read: progressCorrupt ? undefined : readChapters.size,
	}
}

/** 工程作品的简介、目录与阅读进度。 */
export async function projectDetails(workId: string) {
	const [result, excerpt] = await Promise.all([
		window.novelive.call('production.playerStatus', { workId }).promise,
		readExcerpt(workId),
	])
	const chapters: Chapter[] = result.chapters.map((c) => ({
		...c,
		playable: c.playable ?? c.published,
	}))
	return { chapters, excerpt, ...(await readProgress(workId, chapters)) }
}

export async function details(book: Book) {
	if (!('version' in book)) return projectDetails(book.workId)
	const { installed } = window.novelive.host
	if (!installed) throw new Error('Missing installed library')
	const release = await installed.outline(book.workId, book.version)
	const chapters: Chapter[] = release.chapters.map((c) => ({
		...c,
		playable: c.content === 'playable',
	}))
	return {
		chapters,
		excerpt: release.excerpt,
		...(await readProgress(identity(book), chapters)),
	}
}
export async function openChapter(book: Book, chapterId: string) {
	if ('version' in book) {
		const installed = window.novelive.host.installed
		if (!installed) throw new Error('Missing installed library')
		return installed.chapter(book.workId, book.version, chapterId)
	}
	return window.novelive.call('production.playerChapter', {
		workId: book.workId,
		chapterId,
	}).promise
}
export async function relocate(workId: string) {
	const directory = await window.novelive.pickFolder()
	if (directory)
		await window.novelive.call('library.relocate', { workId, directory })
			.promise
}
export async function reveal(directory: string) {
	const show = window.novelive.host.revealPath
	if (!show) return directory
	await show({ root: directory, path: '.' })
}
export type Removal = {
	workId: string
	version?: number
	projectDirectory?: string
}
export async function remove({ workId, version, projectDirectory }: Removal) {
	if (version !== undefined) {
		const installed = window.novelive.host.installed
		if (!installed) throw new Error('Missing installed library')
		await installed.remove(workId, version)
		return [installedProgressKey(workId, version)]
	}
	const result = await window.novelive.call('library.remove', {
		workId,
		deleteProject: projectDirectory,
	}).promise
	return result.removedWorkIds
}
