import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ContentRef } from '../../contract/refs'
import type { SourceIndexParagraph } from './types'

export interface SourceImage {
	contentRef: ContentRef
	position: 'before' | 'after'
	order: number
}

export interface ImportedImage {
	id: string
	volume: number
	chapter: number
	paragraph?: number
	cachePath: string
	position?: 'before' | 'after'
}

export interface SourceVolume {
	workId: string
	volumeId: string
	chapters: readonly {
		chapterId: string
		title: string
		paragraphs: readonly SourceIndexParagraph[]
	}[]
}

export interface SourcePlacement {
	workId: string
	volumeId: string
	chapterId: string
	chapterTitle: string
	chapterSeq: number
	paragraphs: readonly { anchorId: number; id: string }[]
}

export class SourceError extends Error {
	constructor(
		readonly code: 'not_found' | 'validation' | 'invalid_state',
		message: string,
	) {
		super(message)
	}
}

export function missingAnchor(): never {
	throw new SourceError('not_found', '找不到指定的原文锚点。')
}

/**
 * 调用方负责事务。只用原段身份重建位置和 FTS，不按文本（可能相同）或显示段号对齐。
 * 原段与显示位置分表，使互换、拆合、跨卷重排没有更新顺序带来的唯一键冲突。
 */
export function remap(
	db: DatabaseSync,
	workIds: readonly string[],
	placements: readonly SourcePlacement[],
) {
	if (!db.isTransaction)
		throw new SourceError('invalid_state', '重排原文需要调用方的事务。')
	const scope = new Set(workIds)
	const clearLocation = db.prepare(
		'DELETE FROM source_location WHERE work_id=?',
	)
	const clearText = db.prepare('DELETE FROM source_paragraph WHERE work_id=?')
	for (const workId of scope) {
		clearLocation.run(workId)
		clearText.run(workId)
	}
	const add = db.prepare(`INSERT INTO source_location
    (anchor_id,work_id,volume_id,chapter_id,chapter_title,paragraph_id,chapter_seq,paragraph_seq)
    VALUES (?,?,?,?,?,?,?,?)`)
	for (const chapter of placements) {
		if (!scope.has(chapter.workId))
			throw new SourceError('validation', '目标作品不在本次原文重排范围。')
		for (const [i, p] of chapter.paragraphs.entries()) {
			add.run(
				p.anchorId,
				chapter.workId,
				chapter.volumeId,
				chapter.chapterId,
				chapter.chapterTitle,
				p.id,
				chapter.chapterSeq,
				i + 1,
			)
		}
	}
	const reindex =
		db.prepare(`INSERT INTO source_paragraph(work_id,chapter_id,paragraph_id,text)
    SELECT l.work_id,l.chapter_id,l.paragraph_id,a.body FROM source_location l JOIN source_anchor a USING(anchor_id)
    WHERE l.work_id=? ORDER BY l.chapter_seq,l.paragraph_seq`)
	for (const workId of scope) reindex.run(workId)
}

/** 建新书时分配一次。只在导入入口调用，不从已有目录补猜原段。 */
export function indexImportedSource(
	db: DatabaseSync,
	volumes: readonly SourceVolume[],
	images: readonly ImportedImage[] = [],
) {
	const importId = randomUUID()
	const placements: SourcePlacement[] = []
	const chapterCount = new Map<string, number>()
	const byParagraph = new Map<string, SourceImage[]>()
	for (const [order, img] of images.entries()) {
		const key = [img.volume, img.chapter, img.paragraph ?? 0].join(':')
		const group = byParagraph.get(key) ?? []
		group.push({
			contentRef: { contentId: img.id, path: img.cachePath },
			position:
				img.position ?? (img.paragraph === undefined ? 'before' : 'after'),
			order,
		})
		byParagraph.set(key, group)
	}
	const insert = db.prepare(`INSERT INTO source_anchor
    (source_work_id,import_id,original_chapter_id,original_paragraph_id,original_seq,body,images_json)
    VALUES (?,?,?,?,?,?,?)`)
	let originalSeq = 0
	db.exec('BEGIN IMMEDIATE')
	try {
		for (const [v, volume] of volumes.entries()) {
			const { workId, volumeId } = volume
			for (const [c, chapter] of volume.chapters.entries()) {
				const seq = (chapterCount.get(workId) ?? 0) + 1
				chapterCount.set(workId, seq)
				const paragraphs = chapter.paragraphs.map(({ id, text }, p) => {
					const imgs = byParagraph.get([v, c, p].join(':')) ?? []
					const { lastInsertRowid } = insert.run(
						workId,
						importId,
						chapter.chapterId,
						id,
						originalSeq++,
						text,
						JSON.stringify(imgs),
					)
					return { anchorId: Number(lastInsertRowid), id }
				})
				placements.push({
					workId,
					volumeId,
					chapterId: chapter.chapterId,
					chapterTitle: chapter.title,
					chapterSeq: seq,
					paragraphs,
				})
			}
		}
		remap(
			db,
			volumes.map((v) => v.workId),
			placements,
		)
		db.exec('COMMIT')
	} catch (error) {
		db.exec('ROLLBACK')
		throw error
	}
	return importId
}

export function sourceImportId(db: DatabaseSync, ...workIds: string[]) {
	const imports = db
		.prepare(`SELECT DISTINCT a.import_id AS id FROM source_anchor a JOIN source_location l USING(anchor_id)
    WHERE l.work_id IN (${workIds.map(() => '?').join(',')})`)
		.all(...workIds)
	if (imports.length !== 1) missingAnchor()
	return String(imports[0].id)
}

export function originalAnchorIds(
	db: DatabaseSync,
	workIds: readonly string[],
) {
	const importId = sourceImportId(db, ...workIds)
	return db
		.prepare(
			'SELECT anchor_id AS id FROM source_anchor WHERE import_id=? ORDER BY original_seq',
		)
		.all(importId)
		.map((row) => Number(row.id))
}

export type ChapterEdit =
	| {
			kind: 'split'
			chapterId: string
			newChapterId: string
			offset: number
			firstIds: string[]
			secondIds: string[]
	  }
	| {
			kind: 'merge'
			chapterIds: [string, string]
			primaryId: string
			ids: string[]
	  }

/** 资料员的目录操作复用同一条 remap；拆分和合并只针对动作涉及的旧章切原段数组。 */
export function remapChapters(
	db: DatabaseSync,
	workId: string,
	edit?: ChapterEdit,
) {
	const rows = db
		.prepare(`SELECT anchor_id AS anchorId,chapter_id AS chapterId,paragraph_id AS id,volume_id AS volumeId,
  chapter_title AS chapterTitle,chapter_seq AS chapterSeq FROM source_location WHERE work_id=? ORDER BY chapter_seq,paragraph_seq`)
		.all(workId) as unknown as Array<{
		anchorId: number
		chapterId: string
		id: string
		chapterTitle: string
		chapterSeq: number
		volumeId: string
	}>
	const groups = new Map<string, { anchorId: number; id: string }[]>()
	for (const { chapterId, anchorId, id } of rows) {
		const group = groups.get(chapterId) ?? []
		group.push({ anchorId, id })
		groups.set(chapterId, group)
	}
	const renumber = (items: { anchorId: number }[], ids: string[]) => {
		if (items.length !== ids.length) missingAnchor()
		return items.map(({ anchorId }, i) => ({ anchorId, id: ids[i] }))
	}
	if (edit?.kind === 'split') {
		const original = groups.get(edit.chapterId) ?? missingAnchor()
		groups.set(
			edit.chapterId,
			renumber(original.slice(0, edit.offset), edit.firstIds),
		)
		groups.set(
			edit.newChapterId,
			renumber(original.slice(edit.offset), edit.secondIds),
		)
	}
	if (edit?.kind === 'merge') {
		const merged = edit.chapterIds.flatMap(
			(id) => groups.get(id) ?? missingAnchor(),
		)
		for (const id of edit.chapterIds) groups.delete(id)
		groups.set(edit.primaryId, renumber(merged, edit.ids))
	}
	const chapters = db
		.prepare(
			`SELECT volume_id AS volumeId,chapter_id AS chapterId,title AS chapterTitle,seq AS chapterSeq FROM chapter WHERE work_id=? ORDER BY seq`,
		)
		.all(workId) as unknown as Array<
		Omit<SourcePlacement, 'workId' | 'paragraphs'>
	>
	const placements: SourcePlacement[] = chapters.map((ch) => {
		const paragraphs = groups.get(ch.chapterId) ?? []
		groups.delete(ch.chapterId)
		return { ...ch, workId, paragraphs }
	})
	// 非编排原章（例如被移出改编目录的设定页）仍可被引用和全文检索。
	for (const [chapterId, paragraphs] of groups) {
		const old =
			rows.find((row) => row.chapterId === chapterId) ?? missingAnchor()
		placements.push({
			workId,
			volumeId: old.volumeId,
			chapterId,
			chapterTitle: old.chapterTitle,
			chapterSeq: placements.length + 1,
			paragraphs,
		})
	}
	remap(db, [workId], placements)
}
