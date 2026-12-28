import { projectFiles, type WorkSettings } from '@novelive/format/model'
import { sampleLimits } from '../../contract/sample'
import type { CreationDefaults } from '../../contract/settings'
import {
	type ChapterRecord,
	contentRevision,
	type DomainProject,
	DomainProjectError,
} from '../project'
import { effectiveWork, preferences } from '../settings'
import { type SourceImage, SourceIndex } from '../source'

export function stale(): never {
	throw new DomainProjectError('conflict', '选段或样片已变更，请重新选择。')
}

export function sourceChapters(project: DomainProject, workId: string) {
	return project.database
		.prepare(`SELECT c.chapter_id AS chapterId,c.title FROM chapter c
		WHERE c.work_id=? AND c.participates_in_adaptation=1 AND EXISTS (
			SELECT 1 FROM source_location l WHERE l.work_id=c.work_id AND l.chapter_id=c.chapter_id
		) ORDER BY c.seq,c.chapter_id`)
		.all(workId) as { chapterId: string; title: string }[]
}

export interface SampleSource {
	chapter: ChapterRecord
	paragraphs: { id: string; text: string; eligible: boolean }[]
	revision: string
	title: string
	customMarks: WorkSettings['customMarks']
	artwork(ids: string[]): Iterable<string>
}

// 段号会在重排后复用。除了实际送给编剧的文本，必须核对导入批次、原段身份和本次目录顺序。
export async function readSampleSource(
	project: DomainProject,
	workId: string,
	chapterId: string,
	defaults?: CreationDefaults,
): Promise<SampleSource | undefined> {
	const chapter = project.store.getChapter(workId, chapterId)
	if (!chapter) return
	const { volumeId, seq } = chapter
	const path = projectFiles.chapterText(chapterId)
	const [doc, book, raw] = await Promise.all([
		project.readOptional(projectFiles.chapter(chapter)),
		project.readOptional(projectFiles.work(volumeId, workId)),
		project
			.exists(path)
			.then((exists) => (exists ? project.readFile(path) : undefined)),
	])
	if (
		!doc ||
		doc.chapterId !== chapterId ||
		!book ||
		book.workId !== workId ||
		!book.chapterIds.includes(chapterId)
	)
		return
	const work = effectiveWork(book, preferences(project, workId), defaults)
	const rows = project.database
		.prepare(`SELECT l.paragraph_id AS id, a.body AS text, a.import_id, a.anchor_id, a.images_json
		FROM source_location l JOIN source_anchor a USING(anchor_id)
		JOIN chapter c ON c.work_id=l.work_id AND c.chapter_id=l.chapter_id
		WHERE l.work_id=? AND l.volume_id=? AND l.chapter_id=? AND c.participates_in_adaptation=1 ORDER BY l.paragraph_seq`)
		.all(workId, volumeId, chapterId)
	if (!rows.length || rows.length !== doc.paragraphIds.length) return
	const texts = raw
		? raw.toString('utf8').replace(/\r\n?/g, '\n').trimEnd().split('\n\n')
		: new SourceIndex(project.database)
				.paragraphs(workId, [chapterId])
				.map((p) => p.text)
	if (
		texts.length !== rows.length ||
		rows.some(
			(row, i) => row.id !== doc.paragraphIds[i] || row.text !== texts[i],
		)
	)
		return
	const paragraphs = texts.map((text, i) => ({
		id: doc.paragraphIds[i],
		text,
		eligible: Boolean(text.trim()) && text.length <= sampleLimits.maxCharacters,
	}))
	const revision = contentRevision([
		workId,
		volumeId,
		chapterId,
		seq,
		work.chapterIds.indexOf(chapterId),
		chapter.revision,
		work.language,
		Object.keys(work.settings.customMarks).sort(),
		rows,
	])
	return {
		chapter,
		paragraphs,
		revision,
		title: work.title,
		customMarks: work.settings.customMarks,
		*artwork(sourceIds: string[]) {
			const start = doc.paragraphIds.indexOf(sourceIds[0])
			for (let i = start; i < start + sourceIds.length; i++) {
				const images: SourceImage[] = JSON.parse(String(rows[i].images_json))
				for (const image of images) yield image.contentRef.path
			}
		},
	}
}

export function excerpt(source: SampleSource, ids: string[]) {
	const { paragraphs } = source
	const start = paragraphs.findIndex((p) => p.id === ids[0])
	if (start < 0 || ids.length > sampleLimits.maxParagraphs) return
	const selected = paragraphs.slice(start, start + ids.length)
	if (
		ids.some((id, i) => selected[i]?.id !== id || !selected[i].eligible) ||
		selected.reduce((n, p) => n + p.text.length, 0) > sampleLimits.maxCharacters
	)
		return
	return selected.map((p) => p.text).join('\n\n')
}
