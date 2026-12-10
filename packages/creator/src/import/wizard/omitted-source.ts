import { projectFiles } from '@novelive/format/model'
import { isFsError } from '../../fs-error'
import type { Project } from '../../project'
import { SourceIndex } from '../../source-index'
import type { TxtStructure } from '../txt'

export interface OmittedLayoutRange {
	start: number
	end: number
}

export interface OmittedLayoutChapter {
	start: number
	end?: number
	ranges?: OmittedLayoutRange[]
}

export interface OmittedLayoutLike {
	chapters: readonly OmittedLayoutChapter[]
	volumes: readonly { start: number }[]
}

/**
 * 原书中被创作者从展示/编排目录里删掉、但必须完整保留供后续通读、人物设定集与
 * Agent 参考的原文片段（如人物设定页、封面/简介、世界观附录等）。
 */
export interface OmittedSourceSection {
	/** 合成参考章 ID（`orig0001` 起），与正式编排章节 `ch0001` 互不冲突。 */
	id: string
	title: string
	paragraphs: string[]
	/** 归属的保留分卷索引（`0..volumes.length - 1`），决定哪一卷准备阶段读到这段原文。 */
	volumeIndex: number
}

export const OMITTED_CHAPTER_PREFIX = 'orig'

function resolveRanges(
	chapters: readonly OmittedLayoutChapter[],
	index: number,
	totalParagraphs: number,
): OmittedLayoutRange[] {
	const chapter = chapters[index]
	if (chapter.ranges?.length) return chapter.ranges
	const end = chapter.end ?? chapters[index + 1]?.start ?? totalParagraphs
	return [{ start: chapter.start, end }]
}

/**
 * 对比导入时的完整原文结构（`report.structure`）与创作者核对后的编排划分（`layout`），
 * 抽出所有未进入展示章节的原文段落，按原始章节边界分组保留，绝不丢失任何设定或角色信息。
 */
export function omittedOriginalChapters(
	structure: TxtStructure,
	layout: OmittedLayoutLike,
): OmittedSourceSection[] {
	const originalChapters: { title: string; start: number; texts: string[] }[] =
		[]
	let cursor = 0
	for (const volume of structure.volumes) {
		for (const chapter of volume.chapters) {
			const texts = chapter.paragraphs.map((p) => p.text)
			originalChapters.push({ title: chapter.title, start: cursor, texts })
			cursor += texts.length
		}
	}
	const totalParagraphs = cursor
	if (totalParagraphs === 0 || layout.chapters.length === 0) return []

	const covered = new Uint8Array(totalParagraphs)
	const chapterFirstParagraph: number[] = []
	for (let i = 0; i < layout.chapters.length; i++) {
		const ranges = resolveRanges(layout.chapters, i, totalParagraphs)
		chapterFirstParagraph.push(ranges[0]?.start ?? layout.chapters[i].start)
		for (const range of ranges) {
			const from = Math.max(0, range.start)
			const to = Math.min(totalParagraphs, range.end)
			for (let p = from; p < to; p++) covered[p] = 1
		}
	}

	const volumeStartParagraphs = layout.volumes.map(
		(vol) => chapterFirstParagraph[vol.start] ?? 0,
	)
	const volumeCount = Math.max(1, volumeStartParagraphs.length)

	const assignVolume = (paragraphStart: number): number => {
		// 落在第一卷之前的卷首内容（封面/简介/人物表）归属第 0 卷，让首卷通读就能拿到；
		// 落在两卷之间的内容归属紧随其后的那一卷；最后一卷之后的附录归属最后一卷。
		for (let v = 0; v < volumeStartParagraphs.length; v++) {
			if (paragraphStart < volumeStartParagraphs[v]) return v
		}
		return volumeCount - 1
	}

	const sections: OmittedSourceSection[] = []
	for (const original of originalChapters) {
		const missing: string[] = []
		let firstMissing = -1
		for (let offset = 0; offset < original.texts.length; offset++) {
			const p = original.start + offset
			if (!covered[p]) {
				if (firstMissing === -1) firstMissing = p
				missing.push(original.texts[offset])
			}
		}
		if (!missing.length) continue
		sections.push({
			id: `${OMITTED_CHAPTER_PREFIX}${String(sections.length + 1).padStart(4, '0')}`,
			title: original.title,
			paragraphs: missing,
			volumeIndex: assignVolume(firstMissing),
		})
	}
	return sections
}

/** 读取工程中被创作者从展示目录移除但仍保留供 Agent 参考的完整原文片段。 */
export async function projectOmittedSections(
	project: Project,
): Promise<OmittedSourceSection[]> {
	let report: { structure?: TxtStructure; layout?: OmittedLayoutLike }
	try {
		report = (await project.read(projectFiles.importReport)) as {
			structure?: TxtStructure
			layout?: OmittedLayoutLike
		}
	} catch (error) {
		if (isFsError(error, 'ENOENT')) return []
		throw error
	}
	if (!report.structure || !report.layout) return []
	return omittedOriginalChapters(report.structure, report.layout)
}

/**
 * 将被从编排目录中移除的原文片段写入 SQLite `SourceIndex`（章节 ID 为 `origNNNN`），
 * 使设定集合成、角色卡片写作及 Novelive Agent 的 `search_source` / `read_source`
 * 始终能检索和引用完整原文。
 */
export async function indexOmittedSource(project: Project): Promise<void> {
	const sections = await projectOmittedSections(project)
	let series: { volumeIds: string[] }
	try {
		series = await project.read(projectFiles.series)
	} catch (error) {
		if (isFsError(error, 'ENOENT')) return
		throw error
	}
	const index = new SourceIndex(project.database)
	const volumeWorkIds: (string | undefined)[] = []
	for (const volumeId of series.volumeIds) {
		try {
			const volume = await project.read(projectFiles.volume(volumeId))
			const primaryWorkId = volume.workIds[0]
			volumeWorkIds.push(primaryWorkId)
			for (const workId of volume.workIds) {
				index.removeChaptersByPrefix(workId, OMITTED_CHAPTER_PREFIX)
			}
		} catch (error) {
			if (isFsError(error, 'ENOENT')) {
				volumeWorkIds.push(undefined)
				continue
			}
			throw error
		}
	}
	for (const section of sections) {
		const workId =
			volumeWorkIds[section.volumeIndex] ??
			volumeWorkIds.find((id): id is string => id !== undefined)
		if (!workId) continue
		index.updateChapter(
			workId,
			section.id,
			section.paragraphs.map((text, idx) => ({
				id: `p${String(idx + 1).padStart(4, '0')}`,
				text,
			})),
		)
	}
}
