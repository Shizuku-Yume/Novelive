import type { DatabaseSync } from 'node:sqlite'
import { compile } from '@earendil-works/pi-schema'
import type { CommandInput, CommandOutput } from '../../contract/commands'
import {
	type SourceAnchor,
	type SourceCitation,
	sourceAnchorSchema,
} from '../../contract/source'
import { missingAnchor, SourceError, type SourceImage } from './layout'
import { SourceIndex } from './store'

type Position = Omit<
	CommandOutput<'source.resolveCitation'>['highlights'][number],
	'anchor' | 'startOffset' | 'endOffset' | 'excerpt'
>
type Paragraph = SourceAnchor &
	Position & { text: string; images: string; anchorId: number }

const columns = `SELECT a.source_work_id AS sourceWorkId,a.import_id AS importId,
  a.original_chapter_id AS originalChapterId,a.original_paragraph_id AS originalParagraphId,
  a.anchor_id AS anchorId,a.body AS text,a.images_json AS images,
  l.work_id AS workId,l.volume_id AS volumeId,l.chapter_id AS chapterId,l.paragraph_id AS paragraphId,
  l.chapter_title AS chapterTitle,l.chapter_seq AS chapterSeq,l.paragraph_seq AS paragraphSeq
  FROM source_location l JOIN source_anchor a USING(anchor_id)`
const order = 'ORDER BY l.chapter_seq,l.paragraph_seq'
const anchorValidator = compile(sourceAnchorSchema)

function anchorOf({
	sourceWorkId,
	importId,
	originalChapterId,
	originalParagraphId,
}: SourceAnchor): SourceAnchor {
	return { sourceWorkId, importId, originalChapterId, originalParagraphId }
}

function positionOf({
	workId,
	volumeId,
	chapterId,
	chapterTitle,
	paragraphId,
	chapterSeq,
	paragraphSeq,
}: Paragraph) {
	return {
		workId,
		volumeId,
		chapterId,
		chapterTitle,
		paragraphId,
		chapterSeq,
		paragraphSeq,
	}
}

function locate(db: DatabaseSync, anchor: SourceAnchor): Paragraph {
	const row = db
		.prepare(`${columns} WHERE a.source_work_id=? AND a.import_id=?
    AND a.original_chapter_id=? AND a.original_paragraph_id=?`)
		.get(
			anchor.sourceWorkId,
			anchor.importId,
			anchor.originalChapterId,
			anchor.originalParagraphId,
		)
	if (!row) missingAnchor()
	return row as unknown as Paragraph
}

function at(
	db: DatabaseSync,
	workId: string,
	chapterId: string,
	paragraphId: string,
): Paragraph {
	const row = db
		.prepare(
			`${columns} WHERE l.work_id=? AND l.chapter_id=? AND l.paragraph_id=?`,
		)
		.get(workId, chapterId, paragraphId)
	if (!row) missingAnchor()
	return row as unknown as Paragraph
}

function verifyBoundary(text: string, offset: number) {
	if (
		!Number.isSafeInteger(offset) ||
		offset < 0 ||
		offset > text.length ||
		(offset > 0 &&
			offset < text.length &&
			/[\uD800-\uDBFF]/u.test(text[offset - 1]) &&
			/[\uDC00-\uDFFF]/u.test(text[offset]))
	)
		throw new SourceError('validation', '原文选区的字符边界无效。')
}

function selected(
	rows: Paragraph[],
	startOffset: number,
	endOffset: number,
): SourceCitation {
	if (!rows.length) missingAnchor()
	verifyBoundary(rows[0].text, startOffset)
	verifyBoundary(rows[rows.length - 1].text, endOffset)
	if (rows.length === 1 && startOffset >= endOffset)
		throw new SourceError('validation', '请按原文顺序选择非空范围。')
	return { anchors: rows.map(anchorOf), startOffset, endOffset }
}

export function captureCitation(
	db: DatabaseSync,
	input: CommandInput<'source.captureCitation'>,
) {
	const { workId, from, to } = input
	const start = at(db, workId, from.chapterId, from.paragraphId)
	const end = at(db, workId, to.chapterId, to.paragraphId)
	if (
		start.chapterSeq > end.chapterSeq ||
		(start.chapterSeq === end.chapterSeq &&
			start.paragraphSeq > end.paragraphSeq)
	)
		throw new SourceError('validation', '原文选区的起止顺序不正确。')
	const rows = db
		.prepare(`${columns} WHERE l.work_id=? AND (l.chapter_seq,l.paragraph_seq)>=(?,?)
    AND (l.chapter_seq,l.paragraph_seq)<=(?,?) ${order}`)
		.all(
			workId,
			start.chapterSeq,
			start.paragraphSeq,
			end.chapterSeq,
			end.paragraphSeq,
		) as unknown as Paragraph[]
	return selected(rows, from.offset, to.offset)
}

export function paragraphCitation(
	db: DatabaseSync,
	workId: string,
	chapterId: string,
	paragraphId: string,
) {
	const row = at(db, workId, chapterId, paragraphId)
	return selected([row], 0, row.text.length)
}

export function chapterCitation(
	db: DatabaseSync,
	workId: string,
	chapterId: string,
	paragraphIds: readonly string[],
) {
	const rows = paragraphIds.map((id) => at(db, workId, chapterId, id))
	if (!rows.length) missingAnchor()
	return selected(rows, 0, rows[rows.length - 1].text.length)
}

/** 无全文索引时从现行位置读原段；磁盘上的导入文本可能还包含已移出目录的段落。 */
export function locatedParagraphs(
	db: DatabaseSync,
	workId: string,
	chapterId: string,
) {
	return db
		.prepare(`SELECT l.paragraph_id AS id, a.body AS text
		FROM source_location l JOIN source_anchor a USING(anchor_id)
		WHERE l.work_id=? AND l.chapter_id=? ORDER BY l.paragraph_seq`)
		.iterate(workId, chapterId) as Iterable<{ id: string; text: string }>
}

export function hasSource(db: DatabaseSync, workId: string) {
	return (
		db
			.prepare('SELECT 1 FROM source_location WHERE work_id=? LIMIT 1')
			.get(workId) !== undefined
	)
}

function encodeAnchor(anchor: SourceAnchor) {
	return 'source:' + Buffer.from(JSON.stringify(anchor)).toString('base64url')
}

function cursorAnchor(cursor: string) {
	let value: unknown
	try {
		value = JSON.parse(
			Buffer.from(cursor.slice('source:'.length), 'base64url').toString(),
		)
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error
		throw new SourceError('validation', '原文定位游标无效。')
	}
	if (!anchorValidator.check(value))
		throw new SourceError('validation', '原文定位游标无效。')
	return value
}

export function resolveCitation(
	db: DatabaseSync,
	input: CommandInput<'source.resolveCitation'>,
): CommandOutput<'source.resolveCitation'> {
	const { citation, returnRoute } = input
	const rows = citation.anchors.map((anchor) => locate(db, anchor))
	selected(rows, citation.startOffset, citation.endOffset)
	const first = rows[0]
	const anchor = anchorOf(first)
	const label = `${first.chapterTitle} · 第 ${first.paragraphSeq} 段`
	return {
		route: {
			workId: first.workId,
			view: 'source',
			chapterId: first.chapterId,
			focus: {
				kind: 'paragraph',
				id: first.paragraphId,
				chapterId: first.chapterId,
				label,
			},
			resultRef: {
				kind: 'source_paragraph',
				id: encodeAnchor(anchor),
				volumeId: first.volumeId,
				chapterId: first.chapterId,
				revision: anchor.importId,
			},
		},
		...(returnRoute ? { returnRoute } : {}),
		cursor: encodeAnchor(anchor),
		label,
		highlights: rows.map((row, i) => {
			const startOffset = i === 0 ? citation.startOffset : 0
			const endOffset =
				i === rows.length - 1 ? citation.endOffset : row.text.length
			return {
				...positionOf(row),
				anchor: anchorOf(row),
				startOffset,
				endOffset,
				excerpt: row.text.slice(startOffset, endOffset),
			}
		}),
	}
}

function pageItem(row: Paragraph, snippet: string) {
	const images: SourceImage[] = JSON.parse(row.images)
	return {
		...positionOf(row),
		text: row.text,
		snippet,
		images,
		anchor: anchorOf(row),
		citation: selected([row], 0, row.text.length),
	}
}

export function readSourcePage(
	db: DatabaseSync,
	input: CommandInput<'bibleAssets.sourcePage'>,
): CommandOutput<'bibleAssets.sourcePage'> {
	const anchor =
		input.anchor ??
		(input.cursor?.startsWith('source:')
			? cursorAnchor(input.cursor)
			: undefined)
	const focus = anchor ? locate(db, anchor) : undefined
	const workId = focus?.workId ?? input.workId
	const chapters = db
		.prepare(
			'SELECT chapter_id AS chapterId,title,seq FROM chapter WHERE work_id=? ORDER BY seq,chapter_id',
		)
		.all(
			workId,
		) as unknown as CommandOutput<'bibleAssets.sourcePage'>['chapters']
	if (focus) {
		const before = input.before ?? 1
		const after = input.after ?? 1
		const prev = db
			.prepare(`${columns} WHERE l.work_id=? AND (l.chapter_seq,l.paragraph_seq)<(?,?)
       ORDER BY l.chapter_seq DESC,l.paragraph_seq DESC LIMIT ?`)
			.all(
				workId,
				focus.chapterSeq,
				focus.paragraphSeq,
				before,
			) as unknown as Paragraph[]
		const next = db
			.prepare(
				`${columns} WHERE l.work_id=? AND (l.chapter_seq,l.paragraph_seq)>(?,?) ${order} LIMIT ?`,
			)
			.all(
				workId,
				focus.chapterSeq,
				focus.paragraphSeq,
				after + 1,
			) as unknown as Paragraph[]
		return {
			workId,
			chapters,
			items: [...prev.reverse(), focus, ...next.slice(0, after)].map((row) =>
				pageItem(row, row.text),
			),
			anchorIndex: prev.length,
			nextCursor:
				next.length > after ? encodeAnchor(anchorOf(next[after])) : null,
		}
	}
	const limit = input.limit ?? 20
	const offset = Number.parseInt(input.cursor ?? '0', 36)
	if (!Number.isSafeInteger(offset) || !/^[0-9a-z]+$/.test(input.cursor ?? '0'))
		throw new SourceError('validation', '原文分页游标无效。')
	const query = input.query?.trim()
	if (query) {
		const terms = query.split(/\s+/u)
		const chapterIds = input.chapterId ? [input.chapterId] : undefined
		const works =
			input.scope === 'series'
				? db
						.prepare('SELECT work_id AS id FROM work ORDER BY rowid')
						.all()
						.map((w) => String(w.id))
				: [workId]
		const index = new SourceIndex(db)
		const matches = works.flatMap((id) =>
			index
				.matchingRows(id, terms, chapterIds)
				.map((row) => ({ ...row, workId: id })),
		)
		const page = matches.slice(offset, offset + limit)
		return {
			workId,
			chapters,
			items: page.map((row) =>
				pageItem(
					at(db, row.workId, row.chapterId, row.paragraphId),
					index.snippet(row.text, terms),
				),
			),
			nextCursor:
				offset + page.length < matches.length
					? (offset + page.length).toString(36)
					: null,
		}
	}
	const filter = input.chapterId ? 'AND l.chapter_id=?' : ''
	const rows = db
		.prepare(`${columns} JOIN chapter c ON c.work_id=l.work_id AND c.chapter_id=l.chapter_id
    WHERE l.work_id=? ${filter} ${order} LIMIT ? OFFSET ?`)
		.all(
			workId,
			...(input.chapterId ? [input.chapterId] : []),
			limit + 1,
			offset,
		) as unknown as Paragraph[]
	return {
		workId,
		chapters,
		items: rows
			.slice(0, limit)
			.map((row) =>
				pageItem(
					row,
					row.text.length > 160 ? row.text.slice(0, 160) + '…' : row.text,
				),
			),
		nextCursor: rows.length > limit ? (offset + limit).toString(36) : null,
	}
}
