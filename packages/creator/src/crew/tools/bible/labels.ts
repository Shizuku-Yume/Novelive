import type {
	Character,
	ForeshadowingEntry,
	Location,
	Relation,
	Style,
	TimelineEntry,
} from '@novelive/format/model'
import { chapterDisplayLabel } from '../../../domain/assets'
import type {
	BibleCollectionName,
	BibleEntryByCollection,
	GlossaryEntry,
	ResolvedBible,
} from '../../../domain/bible'
import { BIBLE_FIELD_LABELS } from './errors'
import type { BibleToolsContext } from './types'

export interface EntryLabelResolvers {
	chapterLabel?: (chapterId: string) => string
	entityName?: (entityId: string) => string | undefined
}

export function entryLabelResolvers(
	ctx: BibleToolsContext,
	resolved: ResolvedBible,
): EntryLabelResolvers {
	const names = new Map<string, string>()
	for (const e of resolved.location) names.set(e.id, e.name)
	for (const e of resolved.character) names.set(e.id, e.name)
	return {
		chapterLabel: (chapterId) =>
			chapterDisplayLabel(ctx.project, ctx.workId, chapterId),
		entityName: (entityId) => names.get(entityId),
	}
}

export function entryDisplayLabel(
	collection: BibleCollectionName,
	entry: BibleEntryByCollection[BibleCollectionName],
	resolve?: EntryLabelResolvers,
): string {
	switch (collection) {
		case 'character':
			return (entry as Character).name
		case 'location':
			return (entry as Location).name
		case 'relation': {
			const rel = entry as Relation
			const fromName = resolve?.entityName?.(rel.from)
			const toName = resolve?.entityName?.(rel.to)
			if (fromName || toName) {
				return `${fromName ?? '相关角色'}与${toName ?? '相关角色'}`
			}
			return rel.description || '角色关系条目'
		}
		case 'timeline':
			return `${
				resolve?.chapterLabel?.((entry as TimelineEntry).chapterId) ?? '时间线'
			}事件`
		case 'foreshadowing':
			return (entry as ForeshadowingEntry).description || '伏笔条目'
		case 'style':
			return (entry as Style).description || '画风条目'
		case 'glossary': {
			const g = entry as GlossaryEntry
			return `${g.original} => ${g.written}`
		}
	}
}

export function entrySummaryText(
	collection: BibleCollectionName,
	entry: BibleEntryByCollection[BibleCollectionName],
): string {
	switch (collection) {
		case 'character': {
			const c = entry as Character
			return [c.identity, c.personality, c.appearance?.description]
				.filter(Boolean)
				.join('；')
		}
		case 'location':
			return (entry as Location).description
		case 'relation':
			return (entry as Relation).description
		case 'timeline':
			return (entry as TimelineEntry).event
		case 'foreshadowing':
			return (entry as ForeshadowingEntry).description
		case 'style':
			return (entry as Style).description
		case 'glossary': {
			const g = entry as GlossaryEntry
			return [
				`译名：${g.written}`,
				g.pronunciation ? `注音：${g.pronunciation}` : undefined,
				g.note ? `备注：${g.note}` : undefined,
			]
				.filter(Boolean)
				.join('；')
		}
	}
}

// 编号、引用和程序写入的标注创作者看不懂，不列进改动对照。
const HIDDEN_FIELDS = new Set([
	'id',
	'status',
	'references',
	'evidence',
	'sources',
	'origin',
])

function fieldText(value: unknown): string {
	if (typeof value === 'boolean') return value ? '是' : '否'
	if (typeof value !== 'object' || value === null) return String(value ?? '')
	if (Array.isArray(value))
		return value.map(fieldText).filter(Boolean).join('；')
	return Object.entries(value)
		.filter(([key]) => !HIDDEN_FIELDS.has(key))
		.map(([, item]) => fieldText(item))
		.filter(Boolean)
		.join('，')
}

/** 条目改动对照：只列真正变了的字段。 */
export function entryChange(
	label: string,
	previous: object | undefined,
	next: object,
) {
	const old = Object.fromEntries(Object.entries(previous ?? {}))
	const fresh = Object.fromEntries(Object.entries(next))
	const before = [label]
	const after = [label]
	for (const key of new Set([...Object.keys(old), ...Object.keys(fresh)])) {
		const name = BIBLE_FIELD_LABELS[key]
		if (!name || HIDDEN_FIELDS.has(key)) continue
		const was = fieldText(old[key])
		const now = fieldText(fresh[key])
		if (was === now) continue
		if (was) before.push(`${name}：${was}`)
		if (now) after.push(`${name}：${now}`)
	}
	return {
		kind: 'text' as const,
		before: before.length > 1 ? before.join('\n') : '',
		after: after.join('\n'),
	}
}

export function collectSearchText(
	collection: BibleCollectionName,
	entry: BibleEntryByCollection[BibleCollectionName],
	label: string,
): string {
	const parts: string[] = [entry.id]
	if ('changes' in entry)
		for (const change of entry.changes ?? []) parts.push(change.value)
	switch (collection) {
		case 'character': {
			const c = entry as Character
			parts.push(
				c.name,
				c.originalName ?? '',
				...c.aliases,
				c.identity ?? '',
				c.personality ?? '',
				c.speech ?? '',
				c.appearance?.description ?? '',
				c.voice?.notes ?? '',
				...(c.knows?.map((k) => k.fact) ?? []),
			)
			break
		}
		case 'location': {
			const l = entry as Location
			parts.push(
				l.name,
				l.originalName ?? '',
				l.description,
				...(l.variants?.map((v) => v.description) ?? []),
			)
			break
		}
		case 'relation': {
			const r = entry as Relation
			parts.push(label, r.from, r.to, r.description)
			break
		}
		case 'timeline': {
			const t = entry as TimelineEntry
			parts.push(t.chapterId, t.event, t.storyTime ?? '')
			break
		}
		case 'foreshadowing': {
			const f = entry as ForeshadowingEntry
			parts.push(f.description, f.plantedChapter, f.resolvedChapter ?? '')
			break
		}
		case 'style': {
			const s = entry as Style
			parts.push(s.description, s.narration ?? '', s.supplement ?? '')
			break
		}
		case 'glossary': {
			const g = entry as GlossaryEntry
			const rec = g as Record<string, unknown>
			parts.push(
				g.original,
				g.written,
				typeof rec.translated === 'string' ? rec.translated : '',
				g.pronunciation ?? '',
				typeof rec.ruby === 'string' ? rec.ruby : '',
				g.category,
				g.note ?? '',
			)
			break
		}
	}
	return parts.join('\n').toLocaleLowerCase()
}
