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
import type { BibleToolsContext } from './types'

export interface EntryLabelResolvers {
	chapterLabel?: (chapterId: string) => string
	entityName?: (entityId: string) => string | undefined
}

export function entryLabelResolvers(
	ctx: BibleToolsContext,
	resolved: ResolvedBible,
): EntryLabelResolvers {
	const namedEntries = [...resolved.character, ...resolved.location]
	return {
		chapterLabel: (chapterId) =>
			chapterDisplayLabel(ctx.project, ctx.workId, chapterId),
		entityName: (entityId) => namedEntries.find((e) => e.id === entityId)?.name,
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

export function collectSearchText(
	collection: BibleCollectionName,
	entry: BibleEntryByCollection[BibleCollectionName],
): string {
	const parts: string[] = [entry.id]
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
			parts.push(r.from, r.to, r.description)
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
