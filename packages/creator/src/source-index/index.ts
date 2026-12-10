import type { DatabaseSync } from 'node:sqlite'
import { type ProjectDocument, projectFiles } from '@novelive/format/model'
import { isFsError } from '../fs-error'
import type { Project } from '../project'

/**
 * Full-text index over every source paragraph of every work in the project.
 *
 * Uses SQLite FTS5 with the `trigram` tokenizer: tokens are overlapping
 * character trigrams covering the whole text (including punctuation), so a
 * query token of three or more characters matches exactly the paragraphs
 * containing it as a substring — for CJK regardless of word boundaries, for
 * latin text case-insensitively inside words.
 *
 * Trigram indexing cannot express tokens shorter than three characters at
 * all (a 1–2 character query never matches). Those tokens are therefore
 * verified as plain substrings over the candidate rows in JS — and so are
 * the long tokens, so multi-token queries keep exact AND-of-substrings
 * semantics no matter how the tokens mix lengths. When no token reaches
 * three characters the scan covers all rows of the work (correct, slower).
 */

export interface SourceParagraphRow {
	chapterId: string
	paragraphId: string
	text: string
	rank: number
}

export interface SourceSearchHit {
	chapterId: string
	paragraphId: string
	text: string
	snippet: string
	rank: number
}

export interface SourceSearchOptions {
	chapterIds?: readonly string[]
	limit?: number
	cursor?: string
}

export interface SourceSearchPage {
	hits: SourceSearchHit[]
	cursor?: string
}

export interface IndexedParagraph {
	rowid: number
	chapterId: string
	paragraphId: string
	text: string
}

export type SourceIndexParagraph = { id: string; text: string }

const defaultLimit = 20
const maximumLimit = 100
const trigramLength = 3

function escapeToken(token: string): string {
	return `"${token.replaceAll('"', '""')}"`
}

function encodeCursor(offset: number): string {
	return offset.toString(36)
}

function decodeCursor(cursor: string | undefined): number {
	if (cursor === undefined) return 0
	if (!/^[0-9a-z]+$/.test(cursor)) throw new Error('Invalid search cursor')
	const offset = Number.parseInt(cursor, 36)
	if (!Number.isSafeInteger(offset)) throw new Error('Invalid search cursor')
	return offset
}

export function readChapterParagraphs(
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
		this.database.exec('BEGIN')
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
			this.database.exec('COMMIT')
		} catch (error) {
			this.database.exec('ROLLBACK')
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
		project: Project,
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
		const offset = decodeCursor(options.cursor)
		const chapters = options.chapterIds
		if (chapters && !chapters.length)
			throw new Error('Empty chapter filter matches nothing; omit it instead')
		const terms = query.split(/\s+/).filter(Boolean)
		const rows = this.matchingRows(workId, terms, chapters)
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

	private matchingRows(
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

	private snippet(text: string, terms: readonly string[]): string {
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

/**
 * Repopulate the index for every chapter of every work in the project.
 *
 * The FTS5 table is purely derived state. Projects created before the table
 * existed are migrated schema-first (synchronously, inside
 * `openProjectDatabase`); content cannot be backfilled there because reading
 * chapter files is async, so `Project.open` runs this once after upgrading.
 * It is idempotent and cheap to re-run after a crash.
 */
export async function backfillSourceIndex(project: Project): Promise<void> {
	const series = await project.read(projectFiles.series)
	const index = new SourceIndex(project.database)
	for (const volumeId of series.volumeIds) {
		// Series documents can reference volumes whose files do not exist yet:
		// `Project.create` stores the series exactly as given, and import writes
		// the layout afterwards. Skip anything not yet written, like the
		// chapterText handling below.
		const volume = await readOptionalDocument(
			project,
			projectFiles.volume(volumeId),
		)
		if (!volume) continue
		for (const workId of volume.workIds) {
			const work = await readOptionalDocument(
				project,
				projectFiles.work(volumeId, workId),
			)
			if (!work || work.derivedFrom) continue
			for (const chapterId of work.chapterIds) {
				const body = await readOptional(
					project,
					projectFiles.chapterText(chapterId),
				)
				if (body === undefined) continue
				const chapter = await readOptionalDocument(
					project,
					projectFiles.chapter({ volumeId, workId, chapterId }),
				)
				if (!chapter) continue
				index.updateChapter(
					workId,
					chapterId,
					readChapterParagraphs(body, chapter.paragraphIds),
				)
			}
		}
	}
	const { indexOmittedSource } = await import('../import/wizard/omitted-source')
	await indexOmittedSource(project)
}
async function readOptional(
	project: Project,
	path: string,
): Promise<string | undefined> {
	try {
		return (await project.readFile(path)).toString('utf8')
	} catch (error) {
		if (isFsError(error, 'ENOENT')) return undefined
		throw error
	}
}

async function readOptionalDocument<T>(
	project: Project,
	file: ProjectDocument<T>,
): Promise<T | undefined> {
	try {
		return await project.read(file)
	} catch (error) {
		if (isFsError(error, 'ENOENT')) return undefined
		throw error
	}
}

/**
 * Backfill progress is tracked in a tiny meta table the index manages by
 * itself (`CREATE TABLE IF NOT EXISTS` on first touch): fresh databases go
 * through the same path, so no migration statement is needed for it.
 * Chapters written after the backfill are indexed by their writers, so the
 * marker only gates the one-time scan of pre-existing content.
 */
function metaTable(database: DatabaseSync): void {
	database.exec(
		'CREATE TABLE IF NOT EXISTS source_index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT',
	)
}

export function needsSourceIndexBackfill(database: DatabaseSync): boolean {
	metaTable(database)
	const marker = database
		.prepare("SELECT value FROM source_index_meta WHERE key = 'backfilled'")
		.get() as { value: string } | undefined
	return marker?.value !== '1'
}

export function markSourceIndexBackfilled(database: DatabaseSync): void {
	metaTable(database)
	database
		.prepare(
			"INSERT OR REPLACE INTO source_index_meta (key, value) VALUES ('backfilled', '1')",
		)
		.run()
}
