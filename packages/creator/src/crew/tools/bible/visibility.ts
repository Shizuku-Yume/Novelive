import type {
	BibleCollectionName,
	BibleEntryByCollection,
	ResolvedBible,
} from '../../../domain/bible'
import { adaptationChapters } from '../../../domain/outline'
import { boundedChapters } from '../source'
import type { BibleToolsContext } from './types'

/** 不用章节编号的字面顺序。未注明时间的基础设定仍可用；标了时间却找不到出处的，不推断它已经发生。 */
export function chapterWindow(
	ctx: BibleToolsContext,
	throughChapterId?: string,
	maxSeq?: number,
) {
	if (throughChapterId === undefined && maxSeq === undefined) return
	if (throughChapterId !== undefined && maxSeq !== undefined)
		throw new Error('截止章节只需填 throughChapterId，不要同时指定章节序号。')
	const chapters =
		throughChapterId !== undefined
			? boundedChapters(ctx, throughChapterId)
			: adaptationChapters(ctx.project, ctx.workId).filter(
					(c) => c.seq <= (maxSeq ?? 0),
				)
	return new Set(chapters.map((c) => c.chapterId))
}

type Entry = BibleEntryByCollection[BibleCollectionName]

/** 在匹配文字、解析关系两端的姓名和组装返回值之前，先裁掉后文。 */
export function visibleEntries(
	bible: ResolvedBible,
	chapters: Set<string> | undefined,
) {
	if (!chapters) return (item: Entry) => item
	const seen = (id?: string) => !id || chapters.has(id)
	const revealed = (item: Entry) =>
		seen(item.revealedChapter) && seen(item.firstSeenChapter)
	const hidden = new Set(
		bible.character.filter((c) => !revealed(c)).map((c) => c.id),
	)
	const byChapter = (e: { chapterId: string }) => seen(e.chapterId)
	return (item: Entry): Entry | undefined => {
		if (!revealed(item)) return
		if ('event' in item && !byChapter(item)) return
		if ('from' in item && (hidden.has(item.from) || hidden.has(item.to))) return
		if ('plantedChapter' in item) {
			if (!seen(item.plantedChapter)) return
			if (!seen(item.resolvedChapter)) {
				const { resolvedChapter: _future, ...rest } = item
				return rest
			}
		}
		if ('aliases' in item)
			return {
				...item,
				...(item.knows && { knows: item.knows.filter(byChapter) }),
				...(item.evidence && { evidence: item.evidence.filter(byChapter) }),
				...(item.costumes && {
					costumes: item.costumes.filter((c) => seen(c.fromChapter)),
				}),
				...(item.addresses && {
					addresses: item.addresses.filter((a) => !hidden.has(a.speakerId)),
				}),
				...(item.changes && { changes: item.changes.filter(byChapter) }),
			}
		if ('changes' in item && item.changes)
			return { ...item, changes: item.changes.filter(byChapter) }
		return item
	}
}
