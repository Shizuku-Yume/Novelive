import type { DatabaseSync } from 'node:sqlite'
import { compile } from '@earendil-works/pi-schema'
import type { BibleAssetsListOutput } from '../../contract/assets'
import {
	type SourceCitation,
	sourceCitationSchema,
} from '../../contract/source'
import {
	captureCitation,
	hasSource,
	paragraphCitation,
	resolveCitation,
} from './citations'
import { SourceError } from './layout'

const citationValidator = compile(sourceCitationSchema)

function verified(db: DatabaseSync, workId: string, value: unknown) {
	if (!citationValidator.check(value))
		throw new SourceError('validation', '设定条目的原文出处无效。')
	resolveCitation(db, { workId, citation: value })
	return value
}

/** 记录的是原文中的每一个实际词例，而不是把显示标签当作可再解析的地址。 */
function occurrences(db: DatabaseSync, workId: string, original: string) {
	const results: SourceCitation[] = []
	if (!original.trim()) return results
	const rows = db
		.prepare(`SELECT l.chapter_id AS chapterId,l.paragraph_id AS paragraphId,a.body
 FROM source_location l JOIN source_anchor a USING(anchor_id)
 WHERE l.work_id=? AND instr(a.body,?)>0 ORDER BY l.chapter_seq,l.paragraph_seq`)
		.all(workId, original)
	for (const row of rows) {
		const point = {
			chapterId: String(row.chapterId),
			paragraphId: String(row.paragraphId),
		}
		const body = String(row.body)
		for (
			let start = body.indexOf(original);
			start >= 0;
			start = body.indexOf(original, start + original.length)
		) {
			results.push(
				captureCitation(db, {
					workId,
					from: { ...point, offset: start },
					to: { ...point, offset: start + original.length },
				}),
			)
		}
	}
	return results
}

/** 设定文件允许扩展字段。写入时冻结出处；继承或重排后不再用旧段号重算。 */
export function bindBibleCitations<T extends { id: string }>(
	db: DatabaseSync,
	workId: string,
	collection: string,
	entry: T,
): T {
	if (!hasSource(db, workId)) return entry
	const extended = entry as T & {
		evidence?: Array<{
			chapterId: string
			paragraphId: string
			citation?: unknown
		}>
		original?: string
		citations?: unknown[]
		citation?: unknown
	}
	if (collection === 'glossary' && extended.original) {
		const refs =
			extended.citations ??
			(extended.citation ? [extended.citation] : undefined)
		if (refs && !Array.isArray(refs))
			throw new SourceError('validation', '术语出处必须按选区排列。')
		const citations = refs
			? refs.map((value) => verified(db, workId, value))
			: occurrences(db, workId, extended.original)
		return { ...entry, citations }
	}
	if (!Array.isArray(extended.evidence)) return entry
	return {
		...entry,
		evidence: extended.evidence.map((ref) => ({
			...ref,
			citation:
				ref.citation === undefined
					? paragraphCitation(db, workId, ref.chapterId, ref.paragraphId)
					: verified(db, workId, ref.citation),
		})),
	}
}

export function bibleCitations(
	bible: BibleAssetsListOutput['bible'],
	revision: number,
) {
	const result: NonNullable<BibleAssetsListOutput['citations']> = []
	for (const [kind, entries] of Object.entries(bible)) {
		if (!Array.isArray(entries)) continue
		for (const entry of entries) {
			const target = { kind, id: entry.id, revision }
			const extended = entry as {
				evidence?: { citation?: SourceCitation }[]
				citations?: SourceCitation[]
			}
			for (const ref of extended.evidence ?? [])
				if (ref.citation)
					result.push({ target, kind: 'evidence', citation: ref.citation })
			if (kind === 'glossary')
				for (const citation of extended.citations ?? []) {
					result.push(
						{ target, kind: 'term', citation },
						{ target, kind: 'translation', citation },
					)
				}
		}
	}
	return result
}
