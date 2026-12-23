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

export async function details(book: Book) {
	const { workId } = book
	const { progress, installed } = window.novelive.host
	let chapters: Chapter[]
	let excerpt = ''
	if ('version' in book) {
		if (!installed) throw new Error('Missing installed library')
		const release = await installed.outline(workId, book.version)
		chapters = release.chapters.map((c) => ({
			...c,
			playable: c.content === 'playable',
		}))
	} else {
		const result = await window.novelive.call('production.playerStatus', {
			workId,
		}).promise
		chapters = result.chapters.map((c) => ({
			...c,
			playable: c.playable ?? c.published,
		}))
		const source = await window.novelive.call('bibleAssets.sourcePage', {
			workId,
			limit: 3,
		}).promise
		excerpt = source.items
			.map((p) => p.text)
			.join(' ')
			.slice(0, 150)
	}
	// Validate the work/catalog independently, then classify only the progress read.
	let progressCorrupt = false
	const saved = await progress?.load(identity(book)).catch((error: unknown) => {
		if (
			!(error instanceof Error && error.message.endsWith(corruptProgressMarker))
		)
			throw error
		progressCorrupt = true
		return undefined
	})
	const last = chapters.find(
		(ch) => ch.chapterId === saved?.mainline?.chapterId,
	)
	return {
		chapters,
		last,
		excerpt,
		progressCorrupt,
		read: progressCorrupt
			? undefined
			: new Set(saved?.read.map((p) => p.chapterId)).size,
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
export async function shareBook(book: LibraryWork) {
	const host = window.novelive.host.share
	if (!book.project || !host || !window.novelive.pickPackageDestination)
		throw new Error('Share unavailable')
	const preview = await host.call({
		operation: 'previewExport',
		projectRoot: book.project.directory,
		scope: {
			level: 'work',
			workId: book.workId,
			volumeId: book.project.volumeId,
		},
		includeSource: false,
	})
	if (!preview.ok) throw new Error(preview.error.code)
	const destination = await window.novelive.pickPackageDestination(book.title)
	if (!destination) return false
	const saved = await host.call({
		operation: 'export',
		manifestId: preview.result.manifestId,
		destination,
		operationId: crypto.randomUUID(),
	})
	if (!saved.ok) throw new Error(saved.error.code)
	return true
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
