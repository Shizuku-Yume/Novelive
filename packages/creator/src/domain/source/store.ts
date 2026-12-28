import type { DatabaseSync } from 'node:sqlite'
import { projectFiles } from '@novelive/format/model'
import type {
	IndexedParagraph,
	SourceIndexParagraph,
	SourceIndexProject,
	SourceParagraphPage,
	SourceParagraphPageOptions,
	SourceParagraphRow,
	SourceSearchOptions,
	SourceSearchPage,
} from './types'

const defaultLimit = 20
const maximumLimit = 100
const trigramLength = 3

function escapeToken(token: string): string {
	return `"${token.replaceAll('"', '""')}"`
}

function encodeCursor(offset: number): string {
	return offset.toString(36)
}

export function decodeSearchCursor(cursor: string | undefined): number {
	if (cursor === undefined) return 0
	const offset = Number.parseInt(cursor, 36)
	if (!/^[0-9a-z]+$/.test(cursor) || !Number.isSafeInteger(offset))
		throw new Error('分页游标无效，请不带 cursor 从第一页重新检索。')
	return offset
}

function readChapterParagraphs(
	body: string,
	paragraphIds: readonly string[],
): SourceIndexParagraph[] {
	const texts = body.replace(/\n$/, '').split('\n\n')
	if (body === '' && paragraphIds.length === 0) return []
	if (texts.length !== paragraphIds.length)
		throw new Error(
			`Chapter text has ${texts.length} paragraphs but the chapter document lists ${paragraphIds.length}`,
		)
	return paragraphIds.map((id, index) => ({ id, text: texts[index] }))
}

export class SourceIndex {
	constructor(private readonly database: DatabaseSync) {}

	/** Replace the indexed content of one chapter in a single transaction. */
	updateChapter(
		workId: string,
		chapterId: string,
		paragraphs: readonly SourceIndexParagraph[],
	): void {
		const ownsTransaction = !this.database.isTransaction
		if (ownsTransaction) this.database.exec('BEGIN')
		try {
			this.database
				.prepare(
					'DELETE FROM source_paragraph WHERE work_id = ? AND chapter_id = ?',
				)
				.run(workId, chapterId)
			const insert = this.database.prepare(
				'INSERT INTO source_paragraph (work_id, chapter_id, paragraph_id, text) VALUES (?, ?, ?, ?)',
			)
			for (const paragraph of paragraphs)
				insert.run(workId, chapterId, paragraph.id, paragraph.text)
			if (ownsTransaction) this.database.exec('COMMIT')
		} catch (error) {
			if (ownsTransaction) this.database.exec('ROLLBACK')
			throw error
		}
	}

	removeChapter(workId: string, chapterId: string): void {
		this.database
			.prepare(
				'DELETE FROM source_paragraph WHERE work_id = ? AND chapter_id = ?',
			)
			.run(workId, chapterId)
	}

	removeChaptersByPrefix(workId: string, prefix: string): void {
		this.database
			.prepare(
				'DELETE FROM source_paragraph WHERE work_id = ? AND chapter_id LIKE ?',
			)
			.run(workId, `${prefix}%`)
	}

	hasChapter(workId: string, chapterId: string): boolean {
		const row = this.database
			.prepare(
				'SELECT 1 FROM source_paragraph WHERE work_id = ? AND chapter_id = ? LIMIT 1',
			)
			.get(workId, chapterId)
		return row !== undefined
	}

	chapterParagraphIds(workId: string, chapterId: string): string[] {
		const rows = this.database
			.prepare(
				'SELECT paragraph_id AS paragraphId FROM source_paragraph WHERE work_id = ? AND chapter_id = ? ORDER BY rowid',
			)
			.all(workId, chapterId) as { paragraphId: string }[]
		return rows.map((row) => row.paragraphId)
	}

	removeWork(workId: string): void {
		this.database
			.prepare('DELETE FROM source_paragraph WHERE work_id = ?')
			.run(workId)
	}
	/** Idempotent maintenance after import: reads the stored chapter text. */
	async importChapter(
		project: SourceIndexProject,
		workId: string,
		chapterId: string,
		paragraphIds: readonly string[],
	): Promise<void> {
		const body = (
			await project.readFile(projectFiles.chapterText(chapterId))
		).toString('utf8')
		this.updateChapter(
			workId,
			chapterId,
			readChapterParagraphs(body, paragraphIds),
		)
	}

	/**
	 * Substring search over the paragraphs of one work. The query is split on
	 * whitespace; a paragraph hits when it contains every token verbatim
	 * (latin tokens case-insensitively, since the trigram index folds case).
	 * Hits are ordered bm25-best-first when the index can rank them, with
	 * `cursor` paging over the full ordered result.
	 */
	search(
		workId: string,
		query: string,
		options: SourceSearchOptions = {},
	): SourceSearchPage {
		const limit = Math.min(
			Math.max(1, Math.floor(options.limit ?? defaultLimit)),
			maximumLimit,
		)
		const offset = decodeSearchCursor(options.cursor)
		const chapters = options.chapterIds
		if (chapters && !chapters.length)
			throw new Error('Empty chapter filter matches nothing; omit it instead')
		const terms = query.split(/\s+/).filter(Boolean)
		const rows = this.matchingRows(workId, terms, chapters)
		if (options.orderByChapterIds && chapters) {
			const order = new Map(chapters.map((id, i) => [id, i]))
			rows.sort(
				(a, b) => (order.get(a.chapterId) ?? 0) - (order.get(b.chapterId) ?? 0),
			)
		}
		const hits = rows.slice(offset, offset + limit).map((row) => ({
			...row,
			snippet: this.snippet(row.text, terms),
		}))
		const end = offset + hits.length
		return {
			hits,
			...(end < rows.length ? { cursor: encodeCursor(end) } : {}),
		}
	}

	/** Inclusive paragraph range of one chapter, in document order. */
	read(
		workId: string,
		chapterId: string,
		from: string,
		to: string,
	): SourceParagraphRow[] {
		const rows = this.database
			.prepare(
				`SELECT paragraph_id AS paragraphId, text FROM source_paragraph
				WHERE work_id = ? AND chapter_id = ? ORDER BY rowid`,
			)
			.all(workId, chapterId) as unknown as {
			paragraphId: string
			text: string
		}[]
		const start = rows.findIndex((row) => row.paragraphId === from)
		const end = rows.findIndex((row) => row.paragraphId === to)
		if (start === -1 || end === -1)
			throw new Error(`Paragraph range ${from}-${to} not found in ${chapterId}`)
		if (start > end)
			throw new Error(`Paragraph range ${from}-${to} is out of order`)
		return rows.slice(start, end + 1).map((row) => ({
			chapterId,
			paragraphId: row.paragraphId,
			text: row.text,
			rank: 0,
		}))
	}

	/**
	 * Paginated paragraph read for one chapter in document order.
	 * When `anchorParagraphId` is given, returns that paragraph plus up to
	 * `before` preceding and `after` following paragraphs via bounded SQL queries.
	 * Otherwise paginates from `cursor` with `limit`.
	 */
	readParagraphPage(
		workId: string,
		chapterId: string,
		options: SourceParagraphPageOptions = {},
	): SourceParagraphPage {
		if (options.anchorParagraphId !== undefined) {
			const anchor = this.database
				.prepare(
					`SELECT rowid, chapter_id AS chapterId, paragraph_id AS paragraphId, text
					FROM source_paragraph
					WHERE work_id = ? AND chapter_id = ? AND paragraph_id = ?
					LIMIT 1`,
				)
				.get(workId, chapterId, options.anchorParagraphId) as
				| IndexedParagraph
				| undefined
			if (!anchor) {
				return { paragraphs: [], hasBefore: false, hasAfter: false }
			}
			const beforeCount = Math.max(0, Math.floor(options.before ?? 1))
			const afterCount = Math.max(0, Math.floor(options.after ?? 1))
			const beforePlus = this.database
				.prepare(
					`SELECT rowid, chapter_id AS chapterId, paragraph_id AS paragraphId, text
					FROM source_paragraph
					WHERE work_id = ? AND chapter_id = ? AND rowid < ?
					ORDER BY rowid DESC LIMIT ?`,
				)
				.all(
					workId,
					chapterId,
					anchor.rowid,
					beforeCount + 1,
				) as unknown as IndexedParagraph[]
			const hasBefore = beforePlus.length > beforeCount
			const beforeRows = beforePlus.slice(0, beforeCount).reverse()

			const afterPlus = this.database
				.prepare(
					`SELECT rowid, chapter_id AS chapterId, paragraph_id AS paragraphId, text
					FROM source_paragraph
					WHERE work_id = ? AND chapter_id = ? AND rowid > ?
					ORDER BY rowid ASC LIMIT ?`,
				)
				.all(
					workId,
					chapterId,
					anchor.rowid,
					afterCount + 1,
				) as unknown as IndexedParagraph[]
			const hasAfter = afterPlus.length > afterCount
			const afterRows = afterPlus.slice(0, afterCount)

			return {
				paragraphs: [...beforeRows, anchor, ...afterRows],
				anchorIndex: beforeRows.length,
				hasBefore,
				hasAfter,
			}
		}

		const limit = Math.min(
			Math.max(1, Math.floor(options.limit ?? defaultLimit)),
			maximumLimit,
		)
		const offset = decodeSearchCursor(options.cursor)
		const rows = this.database
			.prepare(
				`SELECT rowid, chapter_id AS chapterId, paragraph_id AS paragraphId, text
				FROM source_paragraph
				WHERE work_id = ? AND chapter_id = ?
				ORDER BY rowid ASC LIMIT ? OFFSET ?`,
			)
			.all(
				workId,
				chapterId,
				limit + 1,
				offset,
			) as unknown as IndexedParagraph[]
		const hasAfter = rows.length > limit
		const paragraphs = rows.slice(0, limit)
		return {
			paragraphs,
			hasBefore: offset > 0,
			hasAfter,
			...(hasAfter ? { cursor: encodeCursor(offset + paragraphs.length) } : {}),
		}
	}

	/**
	 * Count distinct paragraphs of a work containing any of the given names
	 * verbatim. Replaces the O(entries × paragraphs) occurrence scan of
	 * `bible.get`.
	 */
	occurrences(workId: string, names: readonly string[]): number {
		const hits = new Set<string>()
		for (const name of new Set(names.filter(Boolean))) {
			for (const row of this.matchingRows(workId, [name], undefined))
				hits.add(`${row.chapterId}${row.paragraphId}`)
		}
		return hits.size
	}

	/**
	 * Paragraphs of the given chapters matching any of `names` through one
	 * OR-ed trigram query, with their rowid (document order inside a
	 * chapter). Every name must reach three characters; the trigram index
	 * folds latin case, so callers needing exact case filter the rows.
	 */
	paragraphsMatchingAny(
		workId: string,
		names: readonly string[],
		chapterIds: readonly string[],
	): IndexedParagraph[] {
		if (!names.length || !chapterIds.length) return []
		if (names.some((name) => name.length < trigramLength))
			throw new Error('Trigram match needs names of three or more characters')
		return this.database
			.prepare(
				`SELECT rowid, chapter_id AS chapterId, paragraph_id AS paragraphId, text
				FROM source_paragraph
				WHERE work_id = ? AND source_paragraph MATCH ?
					AND chapter_id IN (${chapterIds.map(() => '?').join(',')})`,
			)
			.all(
				workId,
				names.map(escapeToken).join(' OR '),
				...chapterIds,
			) as unknown as IndexedParagraph[]
	}

	/**
	 * 每组名字第一次出现在哪一段；全书没出现的不返回。
	 * `fromSeq` 之前没有改编的章节（简介、人物介绍等）读者看不到，不算。
	 */
	firstMentions(
		workId: string,
		names: ReadonlyMap<string, readonly string[]>,
		fromSeq: number,
	): Map<string, { chapterId: string; paragraphId: string }> {
		const pending = new Map(names)
		const found = new Map<string, { chapterId: string; paragraphId: string }>()
		const rows = this.database
			.prepare(
				`SELECT s.chapter_id AS chapterId, s.paragraph_id AS paragraphId, s.text
				FROM source_paragraph s JOIN chapter c
					ON c.work_id = s.work_id AND c.chapter_id = s.chapter_id
				WHERE s.work_id = ? AND (c.participates_in_adaptation = 1 OR c.seq >= ?)
				ORDER BY c.seq, s.rowid`,
			)
			.iterate(workId, fromSeq) as Iterable<{
			chapterId: string
			paragraphId: string
			text: string
		}>
		for (const { chapterId, paragraphId, text } of rows) {
			for (const [id, terms] of pending) {
				if (!terms.some((term) => text.includes(term))) continue
				found.set(id, { chapterId, paragraphId })
				pending.delete(id)
			}
			if (!pending.size) break
		}
		return found
	}

	/** Every paragraph of the given chapters, with its rowid. */
	paragraphs(
		workId: string,
		chapterIds: readonly string[],
	): IndexedParagraph[] {
		if (!chapterIds.length) return []
		return this.database
			.prepare(
				`SELECT rowid, chapter_id AS chapterId, paragraph_id AS paragraphId, text
				FROM source_paragraph
				WHERE work_id = ? AND chapter_id IN (${chapterIds.map(() => '?').join(',')})`,
			)
			.all(workId, ...chapterIds) as unknown as IndexedParagraph[]
	}

	matchingRows(
		workId: string,
		terms: readonly string[],
		chapterIds: readonly string[] | undefined,
	): SourceParagraphRow[] {
		if (!terms.length) return []
		const indexable = terms.filter((term) => term.length >= trigramLength)
		const filter = chapterIds?.length
			? ` AND chapter_id IN (${chapterIds.map(() => '?').join(',')})`
			: ''
		const ranked = indexable.length > 0
		const candidates = (ranked
			? this.database
					.prepare(
						`SELECT chapter_id AS chapterId, paragraph_id AS paragraphId, text,
								bm25(source_paragraph) AS rank
							FROM source_paragraph
							WHERE work_id = ? AND source_paragraph MATCH ?${filter}
							ORDER BY bm25(source_paragraph), rowid`,
					)
					.all(
						workId,
						indexable.map(escapeToken).join(' '),
						...(chapterIds ?? []),
					)
			: this.database
					.prepare(
						`SELECT chapter_id AS chapterId, paragraph_id AS paragraphId, text,
								0.0 AS rank
							FROM source_paragraph WHERE work_id = ?${filter}
							ORDER BY rowid`,
					)
					.all(
						workId,
						...(chapterIds ?? []),
					)) as unknown as SourceParagraphRow[]
		const folded = terms.map((term) => term.toLocaleLowerCase())
		return candidates.filter((row) => {
			const text = row.text.toLocaleLowerCase()
			return folded.every((term) => text.includes(term))
		})
	}

	snippet(text: string, terms: readonly string[]): string {
		const needle = terms[0]
		const index = needle
			? text.toLocaleLowerCase().indexOf(needle.toLocaleLowerCase())
			: -1
		if (index === -1) return text.length <= 96 ? text : `${text.slice(0, 96)}…`
		const start = Math.max(0, index - 32)
		const end = Math.min(text.length, index + needle.length + 32)
		return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`
	}
}
