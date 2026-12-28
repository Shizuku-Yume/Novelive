import { hash } from 'node:crypto'
import type {
	Character,
	ProjectScope,
	VolumeDigest,
	VolumeSkeleton,
} from '@novelive/format/model'
import type {
	BibleCollectionName,
	BibleEntryByCollection,
	GlossaryEntry,
	ResolvedBible,
} from '../../../domain/bible'
import {
	COLLECTION_LABELS,
	ENTITY_ID_RE,
	STANDARD_COLLECTIONS,
} from './constants'
import type { BibleToolsContext } from './types'

export function isPlainRecord(
	value: unknown,
): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

type Entry = BibleEntryByCollection[BibleCollectionName]

/** 按编号找条目；模型给的是名字、别名或原文写法时也认。 */
export function findEntry(entries: readonly Entry[], key: string) {
	const id = entryId(key)
	return (
		entries.find((e) => e.id === key || e.id === id) ??
		entries.find(
			(e) =>
				('name' in e && e.name === key) ||
				('aliases' in e && e.aliases.includes(key)) ||
				('original' in e && e.original === key),
		)
	)
}

/** 编号由程序换算，同一写法总得到同一编号，再次写入就是更新。 */
export function entryId(key: string): string {
	const id = key
		.trim()
		.toLowerCase()
		.replace(/[\s.]+/g, '-')
	return ENTITY_ID_RE.test(id)
		? id
		: `e-${hash('sha256', key.trim()).slice(0, 10)}`
}

export function clampLimit(
	value: number | undefined,
	fallback: number,
	max: number,
): number {
	if (value === undefined || !Number.isFinite(value)) return fallback
	return Math.min(Math.max(1, Math.floor(value)), max)
}

export function normalizeOffset(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) return 0
	return Math.max(0, Math.floor(value))
}

export function bibleWriteTarget(
	ctx: BibleToolsContext,
	level: ProjectScope['level'] = 'work',
) {
	const { project, volumeId, workId, sessionId } = ctx
	const work = project.store.getWork(workId)
	if (
		!work ||
		work.volumeId !== volumeId ||
		project.store.getSession(sessionId)?.workId !== workId
	)
		throw new Error('当前会话、作品与分卷不匹配，请核对后重试。')
	let targetScope: ProjectScope
	switch (level) {
		case 'series':
			targetScope = { level }
			break
		case 'volume':
			targetScope = { level, volumeId }
			break
		case 'work':
			targetScope = { level, volumeId, workId }
			break
		default:
			throw new Error('请选择系列、分卷或作品作为设定写入范围。')
	}
	return { targetScope, expectedWorkRevision: work.revision }
}

/** 大纲还差什么：没写的章按目录顺序列出，概览和摘要都有才算写完。 */
export function outlineGap(
	ctx: BibleToolsContext,
	skeleton?: VolumeSkeleton,
	digest?: VolumeDigest,
) {
	const covered = new Set(
		skeleton?.chapters
			.filter(({ progress }) => progress.trim())
			.map(({ chapterId }) => chapterId),
	)
	const left = ctx.project.database
		.prepare(
			'SELECT chapter_id,title FROM chapter WHERE work_id=? AND volume_id=? AND participates_in_adaptation=1 ORDER BY seq',
		)
		.all(ctx.workId, ctx.volumeId)
		.filter(({ chapter_id }) => !covered.has(String(chapter_id)))
		.map(({ title }) => String(title))
	const missing: string[] = []
	if (!skeleton?.overview.trim()) missing.push('总览（entry.overview）')
	if (!digest?.summary.trim())
		missing.push('分卷摘要（entry.summary，顶层 summary 只说明本次改动）')
	if (!covered.size || left.length) missing.push('分章进展（entry.chapters）')
	return {
		started: !!(skeleton || digest),
		left,
		missing,
		ready: !missing.length,
	}
}

export function getCollectionArray(
	resolved: ResolvedBible,
	collection: BibleCollectionName,
): BibleEntryByCollection[BibleCollectionName][] {
	switch (collection) {
		case 'character':
			return resolved.character
		case 'location':
			return resolved.location
		case 'relation':
			return resolved.relation
		case 'timeline':
			return resolved.timeline
		case 'foreshadowing':
			return resolved.foreshadowing
		case 'style':
			return resolved.style
		case 'glossary':
			return resolved.glossary
	}
}

export function describeBibleWriteProgress(
	resolved: ResolvedBible,
	outline: ReturnType<typeof outlineGap>,
	insertedCollection?: BibleCollectionName,
): string {
	const saved: string[] = []
	const missing: string[] = []
	;(outline.ready ? saved : missing).push(COLLECTION_LABELS.outline)
	for (const collection of STANDARD_COLLECTIONS) {
		const count =
			getCollectionArray(resolved, collection).length +
			(collection === insertedCollection ? 1 : 0)
		const label = COLLECTION_LABELS[collection]
		if (count > 0) saved.push(`${label}（${count} 条）`)
		else missing.push(label)
	}
	const next =
		outline.started && outline.left.length
			? `大纲还差 ${outline.left.length} 章，从「${outline.left[0]}」起；接着读这些章，补大纲和新出现的设定，已写进大纲的章不用重读。`
			: outline.started && !outline.ready
				? `请用 bible_write 补齐${outline.missing.join('、')}，保留已写的其余内容。`
				: missing.length > 0
					? '初次导入时，只补本轮计划中尚未保存、原文有依据的必要条目；没有适用条目就如实汇报，不必凑齐类别。'
					: '核心设定类别已齐，不要重写已保存的条目。初次导入的必要条目完成后，用一两句话说明结果并结束本轮。'
	return `已保存的核心设定：${saved.join('、') || '无'}。尚缺类别：${missing.join('、') || '无'}。${next}`
}

export function normalizeGlossaryView(
	entry: GlossaryEntry,
): Record<string, unknown> {
	const rec = entry as Record<string, unknown>
	const translated =
		typeof rec.translated === 'string' ? rec.translated : entry.written
	const ruby = typeof rec.ruby === 'string' ? rec.ruby : entry.pronunciation
	return {
		...entry,
		translated,
		...(ruby !== undefined ? { ruby } : {}),
	}
}

export function normalizeBibleEntryPayload(
	collection: BibleCollectionName,
	resolved: ResolvedBible,
	rawInput: Record<string, unknown>,
	existing?: BibleEntryByCollection[BibleCollectionName],
): BibleEntryByCollection[BibleCollectionName] {
	const merged: Record<string, unknown> = existing
		? { ...existing, ...rawInput }
		: { ...rawInput }

	if (merged.status !== 'candidate' && merged.status !== 'confirmed') {
		merged.status = existing?.status ?? 'confirmed'
	}

	if (collection === 'relation') {
		const [from, to] = [merged.from, merged.to].map((value) =>
			typeof value === 'string'
				? findEntry(resolved.character, value)?.id
				: undefined,
		)
		if (!from || !to || from === to)
			throw new Error(
				'关系未保存：两端必须是目标范围内两个已保存的角色。对方还没有角色条目时，先建角色再写关系。',
			)
		Object.assign(merged, { from, to })
	}

	if (collection === 'character') {
		if (!Array.isArray(merged.aliases)) {
			merged.aliases = existing ? (existing as Character).aliases : []
		}
	}

	if (collection === 'glossary') {
		const written =
			typeof rawInput.written === 'string'
				? rawInput.written
				: typeof rawInput.translated === 'string'
					? rawInput.translated
					: typeof merged.written === 'string'
						? merged.written
						: undefined
		const pronunciation =
			typeof rawInput.pronunciation === 'string'
				? rawInput.pronunciation
				: typeof rawInput.ruby === 'string'
					? rawInput.ruby
					: typeof merged.pronunciation === 'string'
						? merged.pronunciation
						: undefined
		if (written !== undefined) {
			merged.written = written
			merged.translated = written
		}
		if (pronunciation !== undefined) {
			merged.pronunciation = pronunciation
			merged.ruby = pronunciation
		}
		if (typeof merged.category !== 'string' || merged.category.length === 0) {
			merged.category = 'term'
		}
	}

	return merged as unknown as BibleEntryByCollection[BibleCollectionName]
}
