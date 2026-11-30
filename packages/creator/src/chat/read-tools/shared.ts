import type { ImageContent } from '@earendil-works/pi-ai'
import {
	type AssetRegistry,
	type ProjectScope,
	projectFiles,
} from '@novelive/format/model'
import { existing } from '../../synthesis/patch'
import type { ReadToolsOptions } from './options'

/* Shared helpers for the chat read-only tools: paging cursors, compact text
 * rendering, actionable not-found errors, and work/asset lookups. */

export const defaultLimit = 20
export const maximumLimit = 50

export function encodeCursor(offset: number): string {
	return offset.toString(36)
}

export function decodeCursor(cursor: string | undefined): number {
	if (cursor === undefined) return 0
	if (!/^[0-9a-z]+$/.test(cursor)) throw new Error(`Invalid cursor "${cursor}"`)
	const offset = Number.parseInt(cursor, 36)
	if (!Number.isSafeInteger(offset))
		throw new Error(`Invalid cursor "${cursor}"`)
	return offset
}

export function page<T>(
	items: readonly T[],
	cursor: string | undefined,
	limit: number | undefined,
): { items: T[]; cursor?: string } {
	const start = decodeCursor(cursor)
	const size = Math.min(
		Math.max(1, Math.floor(limit ?? defaultLimit)),
		maximumLimit,
	)
	const slice = items.slice(start, start + size)
	const end = start + slice.length
	return {
		items: slice,
		...(end < items.length ? { cursor: encodeCursor(end) } : {}),
	}
}

export function toolText(text: string) {
	return { content: [{ type: 'text' as const, text }], details: undefined }
}

export function toolImage(text: string, image: ImageContent) {
	return {
		content: [{ type: 'text' as const, text }, image],
		details: undefined,
	}
}

/** Actionable "not found" error listing the closest candidates. */
export function notFound(
	what: string,
	id: string,
	candidates: readonly string[],
): Error {
	const similar = candidates
		.filter((candidate) => {
			const left = candidate.toLowerCase()
			const right = id.toLowerCase()
			return (
				left.includes(right) ||
				right.includes(left) ||
				left.replaceAll(/[-_]/g, '').includes(right.replaceAll(/[-_]/g, ''))
			)
		})
		.slice(0, 5)
	const hint = similar.length
		? `similar ids: ${similar.join(', ')}`
		: candidates.length
			? `existing ids include: ${candidates.slice(0, 5).join(', ')}${candidates.length > 5 ? `, … (${candidates.length} total)` : ''}`
			: 'no candidates exist yet'
	return new Error(`${what} "${id}" not found — ${hint}`)
}

export function truncate(text: string, limit: number): string {
	return text.length > limit ? `${text.slice(0, limit)}…` : text
}

/** One-line text, whitespace folded. */
export function inline(text: string, limit = 120): string {
	return truncate(text.replace(/\s+/g, ' ').trim(), limit)
}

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
