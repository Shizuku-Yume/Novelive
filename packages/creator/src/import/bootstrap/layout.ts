import type { DatabaseSync } from 'node:sqlite'
import { projectFiles, type WorkSettings } from '@novelive/format/model'
import { ImportFailureError } from '../../app/import-errors'
import { recordOutlineRedirects } from '../../domain/outline'
import {
	omittedOriginalChapters,
	originalAnchorIds,
	remap,
	SourceError,
	type SourcePlacement,
} from '../../domain/source'
import type { TxtStructure, TxtVolume } from '../../infra/import'
import { Project } from '../../project'
import type { WrittenVolumeLayout } from '../txt'
import { findingParagraphs, firstSettings, originals, workIds } from './state'
import type {
	ImportLayout,
	ImportLayoutChapter,
	ImportWizardView,
	ParagraphRange,
	WizardReport,
} from './types'
import { reportVisualIdea } from './visual-idea'

export function resolvedChapterRanges(
	chapters: readonly ImportLayoutChapter[],
	index: number,
	totalParagraphs: number,
): ParagraphRange[] {
	const chapter = chapters[index]
	if (chapter.ranges?.length) return chapter.ranges
	const end = chapter.end ?? chapters[index + 1]?.start ?? totalParagraphs
	return [{ start: chapter.start, end }]
}

export function suggestedLayout(
	structure: TxtStructure,
	title: string,
	language: string,
	settings: Pick<WorkSettings, 'autoFinalize' | 'confirmFirstChapter'>,
): ImportLayout {
	const chapters = originals(structure)
	const volumes: ImportLayout['volumes'] = []
	let index = 0
	for (const volume of structure.volumes) {
		if (volume.chapters.length)
			volumes.push({ title: volume.title, start: index })
		index += volume.chapters.length
	}
	return {
		title,
		language,
		autoFinalize: settings.autoFinalize,
		confirmFirstChapter: settings.confirmFirstChapter,
		chapters: chapters.map(({ chapter, start }) => ({
			title: chapter.title,
			start,
			end: start + chapter.paragraphs.length,
		})),
		volumes,
	}
}

export function validateLayout(layout: ImportLayout, paragraphs: number) {
	const { chapters, volumes } = layout
	if (!layout.title.trim())
		throw new ImportFailureError('invalid_layout', '作品名不能为空')
	if (!chapters.length)
		throw new ImportFailureError('invalid_layout', '至少保留一个章节')
	let prevEnd = 0
	for (const [i, chapter] of chapters.entries()) {
		if (!chapter.title.trim())
			throw new ImportFailureError('invalid_layout', `第 ${i + 1} 章缺少标题`)
		const ranges = resolvedChapterRanges(chapters, i, paragraphs)
		if (!ranges.length)
			throw new ImportFailureError('invalid_layout', '章节划分顺序无效')
		for (const range of ranges) {
			if (
				range.start < prevEnd ||
				range.end < range.start ||
				range.end > paragraphs
			)
				throw new ImportFailureError('invalid_layout', '章节划分顺序无效')
			prevEnd = range.end
		}
	}
	if (!volumes.length || volumes[0].start !== 0)
		throw new ImportFailureError('invalid_layout', '第一卷必须从第一章开始')
	for (const [i, volume] of volumes.entries()) {
		if (!volume.title.trim())
			throw new ImportFailureError('invalid_layout', `第 ${i + 1} 卷缺少标题`)
		if (
			volume.start >= chapters.length ||
			(i && volume.start <= volumes[i - 1].start)
		)
			throw new ImportFailureError('invalid_layout', '分卷顺序无效')
	}
}

/** Rebuilds volumes and chapters from the M1a structure; supports deleted chapters and exact paragraph ranges. */
export function applyLayout(
	structure: TxtStructure,
	layout: ImportLayout,
): TxtVolume[] {
	const sources = originals(structure)
	const paragraphs = sources.flatMap(({ chapter }) => chapter.paragraphs)
	validateLayout(layout, paragraphs.length)
	const { chapters } = layout
	const chapterRangeList = chapters.map((_, i) =>
		resolvedChapterRanges(chapters, i, paragraphs.length),
	)
	const notes = chapters.map(() => [] as string[])
	const lines = chapters.map(() => 1)
	const seen = new Map<number, number>()
	for (const { chapter, start } of sources) {
		const rank = seen.get(start) ?? 0
		seen.set(start, rank + 1)
		const exact = chapters.flatMap((item, i) =>
			item.start === start ? [i] : [],
		)
		let target = exact.length ? exact[Math.min(rank, exact.length - 1)] : -1
		if (target === -1) {
			target = chapterRangeList.findIndex((ranges) =>
				ranges.some((range) => start >= range.start && start < range.end),
			)
		}
		if (target === -1) continue
		notes[target].push(...chapter.notes)
		if (!rank && exact.length) lines[target] = chapter.line
	}
	return layout.volumes.map((volume, v) => ({
		volumeId: `v${String(v + 1).padStart(4, '0')}`,
		title: volume.title.trim(),
		chapters: chapters
			.slice(volume.start, layout.volumes[v + 1]?.start ?? chapters.length)
			.map((chapter, offset) => {
				const i = volume.start + offset
				const selectedParagraphs = chapterRangeList[i].flatMap((range) =>
					paragraphs.slice(range.start, range.end),
				)
				return {
					chapterId: `ch${String(i + 1).padStart(4, '0')}`,
					title: chapter.title.trim(),
					line: lines[i],
					paragraphs: selectedParagraphs.map((paragraph, p) => ({
						id: `p${String(p + 1).padStart(4, '0')}`,
						text: paragraph.text,
					})),
					notes: notes[i],
				}
			}),
	}))
}

export async function readImportWizard(
	project: Project,
): Promise<ImportWizardView> {
	const report = (await project.read(projectFiles.importReport)) as WizardReport
	const title = report.check?.title ?? ''
	const language = report.check?.language ?? 'zh-CN'
	const settings = await firstSettings(project)
	const ids = await workIds(project)
	const suggested = suggestedLayout(report.structure, title, language, settings)
	return {
		status: 'ready',
		format: report.format ?? 'txt',
		workIds: ids,
		projectDir: project.root,
		workId: ids[0],
		encoding: report.encoding,
		paragraphs: originals(report.structure).reduce(
			(sum, { chapter }) => sum + chapter.paragraphs.length,
			0,
		),
		layout: report.layout ?? suggested,
		suggested,
		findings: [
			...findingParagraphs(report.structure).map(({ paragraph, note }) => ({
				paragraph,
				note,
			})),
			...(report.importFindings ?? []),
		],
		visualIdea: reportVisualIdea(report),
		illustrations: (report.illustrations ?? []).map(
			({ cachePath: _cachePath, ...candidate }) => candidate,
		),
		selectedIllustrations: report.selectedIllustrations ?? [],
	}
}

/** 读取指定段落范围的正文（核对页右侧内容查看器按章按需加载）。 */
export async function readImportParagraphs(
	projectDir: string,
	ranges: readonly ParagraphRange[],
): Promise<{ paragraphs: { index: number; text: string }[] }> {
	using project = await Project.open(projectDir)
	const report = (await project.read(projectFiles.importReport)) as WizardReport
	const all = originals(report.structure).flatMap(({ chapter }) =>
		chapter.paragraphs.map((paragraph) => paragraph.text),
	)
	const result: { index: number; text: string }[] = []
	for (const range of ranges) {
		const from = Math.max(0, Math.min(range.start, all.length))
		const to = Math.max(from, Math.min(range.end, all.length))
		for (let index = from; index < to; index++) {
			result.push({ index, text: all[index] })
		}
	}
	return { paragraphs: result }
}

// 顺序章号会被复用。若新章与已有会话的旧章没有共同原段，不能让新章占据旧会话的地址。
export function reserveSessionChapters(
	db: DatabaseSync,
	layout: ImportLayout,
	volumes: TxtVolume[],
) {
	const reserved = new Set(
		db
			.prepare(
				"SELECT DISTINCT anchor_id FROM session WHERE anchor_kind='chapter'",
			)
			.all()
			.map((row) => String(row.anchor_id)),
	)
	if (!reserved.size) return
	const positions = db.prepare(`SELECT a.original_seq FROM source_location l
		JOIN source_anchor a USING(anchor_id) WHERE l.chapter_id=?`)
	const total = Number(
		db.prepare('SELECT count(*) AS n FROM source_anchor').get()?.n,
	)
	let next = layout.chapters.length
	for (const [i, chapter] of volumes
		.flatMap((volume) => volume.chapters)
		.entries()) {
		if (!reserved.has(chapter.chapterId)) continue
		const ranges = resolvedChapterRanges(layout.chapters, i, total)
		const sharesSource = positions
			.all(chapter.chapterId)
			.some((row) =>
				ranges.some(
					({ start, end }) =>
						Number(row.original_seq) >= start && Number(row.original_seq) < end,
				),
			)
		if (sharesSource) continue
		do {
			chapter.chapterId = `ch${String(++next).padStart(4, '0')}`
		} while (reserved.has(chapter.chapterId))
	}
}

// 只比较目录章里的原段身份。移出目录后保留的检索段不是会话后继。
function recordChapterRedirects(
	db: DatabaseSync,
	oldWorkIds: string[],
	chapters: SourcePlacement[],
) {
	const byAnchor = new Map<number, SourcePlacement>()
	for (const chapter of chapters)
		for (const p of chapter.paragraphs) byAnchor.set(p.anchorId, chapter)
	const hasSession = db.prepare(
		"SELECT 1 FROM session WHERE work_id=? AND anchor_kind='chapter' AND anchor_id=?",
	)
	const previous =
		db.prepare(`SELECT c.chapter_id AS id,c.title,l.anchor_id AS anchor
		FROM chapter c LEFT JOIN source_location l USING(work_id,chapter_id)
		WHERE c.work_id=? ORDER BY c.seq,l.paragraph_seq`)
	for (const workId of oldWorkIds) {
		const old = new Map<
			string,
			{ label: string; targets: Set<SourcePlacement>; kept: number }
		>()
		for (const row of previous.iterate(workId)) {
			const id = String(row.id)
			const chapter = old.get(id) ?? {
				label: String(row.title),
				targets: new Set<SourcePlacement>(),
				kept: 0,
			}
			const target = byAnchor.get(Number(row.anchor))
			if (target) {
				chapter.targets.add(target)
				chapter.kept++
			}
			old.set(id, chapter)
		}
		const edits = new Map<
			string,
			{ oldLabel: string | null; successorIds: string[] }
		>()
		for (const [oldId, { label, targets, kept }] of old) {
			const successors = [...targets]
			const [only] = successors
			const intact = successors.length === 1 && only.paragraphs.length === kept
			if (intact && only.chapterId === oldId && only.workId === workId) continue
			edits.set(oldId, {
				oldLabel: intact && !hasSession.get(workId, oldId) ? null : label,
				successorIds: successors.map((c) => c.chapterId),
			})
		}
		recordOutlineRedirects({ database: db }, workId, edits)
	}
}

// 修改向导目录时从首次导入的全书顺序取身份，不从新排出的章号、段号反推。
export function remapLayout(
	db: DatabaseSync,
	structure: TxtStructure,
	layout: ImportLayout,
	oldWorkIds: string[],
	works: WrittenVolumeLayout[],
) {
	const anchors = originalAnchorIds(db, oldWorkIds)
	const sourceCount = originals(structure).reduce(
		(n, c) => n + c.chapter.paragraphs.length,
		0,
	)
	if (anchors.length !== sourceCount)
		throw new SourceError('invalid_state', '原章段与导入记录不一致。')
	let cursor = 0
	const placements: SourcePlacement[] = []
	for (const { workId, volumeId, chapters } of works) {
		for (const [i, chapter] of chapters.entries()) {
			const ids = resolvedChapterRanges(
				layout.chapters,
				cursor++,
				anchors.length,
			).flatMap((range) => anchors.slice(range.start, range.end))
			placements.push({
				workId,
				volumeId,
				chapterId: chapter.chapterId,
				chapterTitle: chapter.title,
				chapterSeq: i + 1,
				paragraphs: chapter.paragraphs.map(({ id }, p) => ({
					id,
					anchorId: ids[p],
				})),
			})
		}
	}
	recordChapterRedirects(db, oldWorkIds, placements)
	const omitted: number[][] = []
	const sections = omittedOriginalChapters(structure, layout, (indices) =>
		omitted.push(indices),
	)
	for (const [i, section] of sections.entries()) {
		const { volumeId, workId, chapters } = works[section.volumeIndex]
		placements.push({
			workId,
			volumeId,
			chapterId: section.id,
			chapterTitle: section.title,
			chapterSeq: chapters.length + i + 1,
			paragraphs: omitted[i].map((index, p) => ({
				anchorId: anchors[index],
				id: `p${String(p + 1).padStart(4, '0')}`,
			})),
		})
	}
	remap(db, [...oldWorkIds, ...works.map((w) => w.workId)], placements)
}
