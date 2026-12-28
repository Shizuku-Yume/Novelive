import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { setupPictures } from '../../contract/import'
import { outlineRevision } from '../outline'
import type { DomainProject } from '../project'

// 按文字系统计量，避免把英文长词、空白、引号和换行当成同等篇幅的正文。
const eastAsian =
	/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu
const words =
	/[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Arabic}]+/gu
const dialogue = /[「『“]|^\s*[—–]/g
const quotes = /"/g
const resumedNarration = /(?:[”」』]\s*|"\s+)\p{L}/u
const turnsPerExpression = 25
// 只量句内分节的密度，不按人名、地点或动词猜情节。连续标点只算一次。
const breaks = /[，、,;；:：]+/gu

function count(text: string, pattern: RegExp) {
	let n = 0
	while (pattern.test(text)) n++
	return n
}

export class PictureEstimate {
	units = 0
	turns = 0
	mixed = 0
	changes = 0

	add(text: string) {
		this.units += count(text, eastAsian) + 1.5 * count(text, words)
		this.turns += count(text, dialogue) + count(text, quotes) / 2
		if (this.mixed < turnsPerExpression && resumedNarration.test(text))
			this.mixed++
		this.changes += count(text, breaks)
	}

	// 密集短分句只能提示可能需要更多动作图。每十字以内多出的四处分节
	// 暂计一张，最多每百字一张、每章六张，防止标点和对白撑大估值。
	motion(chapters: number) {
		return Math.min(
			6 * chapters,
			Math.floor(this.units / 100),
			Math.ceil(Math.max(0, this.changes - this.units / 10) / 4),
		)
	}

	range(chapters: number) {
		// 每章先留背景、表情和事件图，篇幅与对话轮次分别补场景和表情。
		// 对白后同段接叙述，可能还要表现人物反应。每段至多加一轮，
		// 表情能跨章复用，全书由此最多多留一组。
		const turns = this.turns + Math.min(this.mixed, turnsPerExpression)
		const scenes =
			3 * chapters +
			Math.floor(this.units / 500) +
			Math.floor(Math.min(turns / turnsPerExpression, this.units / 100)) +
			this.motion(chapters)
		return {
			min: setupPictures.min + scenes,
			max: setupPictures.max + 2 * scenes,
		}
	}

	outline(
		chapters: number,
		characters: number,
		locations: number,
		motion = this.motion(chapters),
	) {
		// 已知场所、主要人物的表情和每章事件图，另留长场景与动作变体。
		return (
			chapters + characters + locations + Math.floor(this.units / 700) + motion
		)
	}
}

// 待画清单已去重，保留返工余量。已收到的图不再参与放大。
export function plannedTotal(drawn: number, pending: number, estimated = 0) {
	return {
		drawn,
		min: drawn + pending + estimated,
		max: drawn + Math.ceil(pending * 1.25 + estimated * 2),
	}
}

// 目录重排会改变原段的章节归属。每次改版后按需缓存每章计数，不留正文。
const chapterStats = new WeakMap<
	DomainProject,
	Map<string, { revision: number; chapters: Map<string, PictureEstimate> }>
>()
export function chapterEstimate(
	project: DomainProject,
	workId: string,
	chapterIds: string[],
	basis?: { revision: number; actions?: Record<string, number> },
) {
	const revision = outlineRevision(project, workId)
	const actions = basis?.revision === revision ? basis.actions : undefined
	let works = chapterStats.get(project)
	if (!works) {
		works = new Map()
		chapterStats.set(project, works)
	}
	let cache = works.get(workId)
	if (cache?.revision !== revision) {
		cache = { revision, chapters: new Map() }
		works.set(workId, cache)
	}
	const total = new PictureEstimate()
	let motion = 0
	let read: StatementSync | undefined
	for (const id of chapterIds) {
		let chapter = cache.chapters.get(id)
		if (!chapter) {
			read ??=
				project.database.prepare(`SELECT a.body FROM source_location l JOIN source_anchor a USING(anchor_id)
				WHERE l.work_id=? AND l.chapter_id=?`)
			chapter = new PictureEstimate()
			for (const row of read.iterate(workId, id)) chapter.add(String(row.body))
			cache.chapters.set(id, chapter)
		}
		if (actions) {
			// 一场动作暂留关键姿势、事件和结果三张。明确为零时不再从标点推估。
			const scenes = Object.hasOwn(actions, id) ? actions[id] : undefined
			motion += scenes === undefined ? chapter.motion(1) : 3 * scenes
		}
		total.units += chapter.units
		total.turns += chapter.turns
		total.mixed += chapter.mixed
		total.changes += chapter.changes
	}
	return { source: total, motion: actions ? motion : undefined }
}

export function inspectPictureRange(
	chapters: readonly { paragraphs: readonly { text: string }[] }[],
) {
	const estimate = new PictureEstimate()
	for (const chapter of chapters)
		for (const p of chapter.paragraphs) estimate.add(p.text)
	return estimate.range(chapters.length)
}

// 原段归属在目录重排后仍然不变。旧工程没有快照时也能恢复导入基线。
export function originalPictureRange(db: DatabaseSync, workId: string) {
	const rows = db.prepare(
		`SELECT original_chapter_id, body FROM source_anchor WHERE source_work_id=?`,
	)
	const chapters = new Set<string>()
	const estimate = new PictureEstimate()
	for (const row of rows.iterate(workId)) {
		chapters.add(String(row.original_chapter_id))
		estimate.add(String(row.body))
	}
	return estimate.range(chapters.size)
}
