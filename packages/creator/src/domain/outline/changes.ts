import type { OutlineSelection } from '../../contract/outline'
import type { DomainProject } from '../project'
import {
	type Entry,
	initialDivision,
	outlineConflict,
	outlineEntries,
	type Paragraph,
	sourceRows,
} from './read'

export function moveAfter<T>(
	items: T[],
	key: (item: T) => string,
	id: string,
	afterId: string | null,
) {
	const index = items.findIndex((item) => key(item) === id)
	if (index < 0 || afterId === id) outlineConflict('目录移动目标无效。')
	const [moved] = items.splice(index, 1)
	const next =
		afterId === null ? 0 : items.findIndex((item) => key(item) === afterId) + 1
	if (afterId !== null && !next) outlineConflict('移动只能在同一父目录内进行。')
	items.splice(next, 0, moved)
}

const renumber = (paragraphs: Paragraph[]) =>
	paragraphs.map((p, i) => ({ ...p, id: `p${String(i + 1).padStart(4, '0')}` }))
type Volume = { volumeId: string; title: string; workIds: string[] }
export function structuralChanges(
	project: DomainProject,
	workId: string,
	chapters: Entry[],
	volumes: Volume[],
	selection: OutlineSelection,
) {
	const redirects = new Map<
		string,
		{ oldLabel: string; successorIds: string[] }
	>()
	const redirect = (item: Entry, successorIds: string[]) => {
		for (const prior of redirects.values())
			prior.successorIds = [
				...new Set(
					prior.successorIds.flatMap((id) =>
						id === item.chapterId ? successorIds : [id],
					),
				),
			]
		if (!redirects.has(item.chapterId))
			redirects.set(item.chapterId, { oldLabel: item.title, successorIds })
	}
	const mayExclude = () => {
		if (
			project.database
				.prepare(
					"SELECT 1 FROM workflow_gate WHERE work_id=? AND step_id='outline' AND status='completed'",
				)
				.get(workId)
		)
			outlineConflict('目录已经确认，只能调整参与改编的范围。')
	}
	for (const change of selection.changes ?? []) {
		if (change.workId !== workId) continue
		if (change.kind === 'restoreOriginal') {
			mayExclude()
			const original = initialDivision(
				project,
				workId,
				outlineEntries(project, workId),
			)
			redirects.clear()
			const originalVolumes = new Set(original.map((c) => c.volumeId))
			for (let i = volumes.length - 1; i >= 0; i--)
				if (
					volumes[i].workIds.includes(workId) &&
					!originalVolumes.has(volumes[i].volumeId)
				)
					volumes.splice(i, 1)
			const paragraphs = new Map(
				[...sourceRows(project, workId).values()].flatMap((c) =>
					c.paragraphs.map((p) => [p.anchorId, p] as const),
				),
			)
			for (const c of chapters)
				if (!original.some((o) => o.chapterId === c.chapterId))
					redirect(
						c,
						original
							.filter((o) =>
								c.paragraphs.some((p) => o.anchors.includes(p.anchorId)),
							)
							.map((o) => o.chapterId),
					)
			chapters.splice(
				0,
				chapters.length,
				...original.map(
					({ anchors, ...c }): Entry => ({
						...c,
						participatesInAdaptation: true,
						revision: 1,
						published: false,
						status: 'pending',
						paragraphs: renumber(
							anchors.map(
								(id) =>
									paragraphs.get(id) ??
									outlineConflict('找不到最初导入的原段。'),
							),
						),
					}),
				),
			)
			continue
		}
		if (change.kind === 'exclude' || change.kind === 'excludeVolume') {
			mayExclude()
			const ids =
				change.kind === 'exclude'
					? change.chapterIds
					: chapters
							.filter((c) => c.volumeId === change.volumeId)
							.map((c) => c.chapterId)
			if (!ids.length) outlineConflict('当前卷没有可以移除的章节。')
			for (const id of new Set(ids)) {
				const i = chapters.findIndex((c) => c.chapterId === id)
				if (i < 0) outlineConflict('待移除的章节不属于当前目录。')
				redirect(chapters[i], [])
				chapters.splice(i, 1)
			}
			if (!chapters.length) outlineConflict('目录中至少要保留一章。')
			continue
		}
		if (change.kind === 'mergeVolumes') {
			const index = volumes.findIndex(
				(v) => v.volumeId === change.volumeId && v.workIds.includes(workId),
			)
			if (
				index === -1 ||
				volumes[index + 1]?.volumeId !== change.nextVolumeId ||
				!chapters.some((c) => c.volumeId === change.nextVolumeId)
			)
				outlineConflict('只能合并本作品的相邻分卷。')
			for (const c of chapters)
				if (c.volumeId === change.nextVolumeId) c.volumeId = change.volumeId
			volumes.splice(index + 1, 1)
			continue
		}
		const i = chapters.findIndex((c) => c.chapterId === change.chapterId)
		if (i < 0) outlineConflict('找不到要调整的章节。')
		const item = chapters[i]
		if (change.kind === 'splitVolume' || change.kind === 'moveBoundary') {
			if (!i) outlineConflict('卷界不能位于第一章之前。')
			const v = volumes.findIndex(
				(v) => v.volumeId === chapters[i - 1].volumeId,
			)
			if (change.kind === 'splitVolume') {
				if (
					item.volumeId !== chapters[i - 1].volumeId ||
					volumes.some((v) => v.volumeId === change.volumeId)
				)
					outlineConflict('请选择卷内分界与新的分卷身份。')
				volumes.splice(v + 1, 0, {
					volumeId: change.volumeId,
					title: change.title,
					workIds: [workId],
				})
			} else {
				const target = volumes.findIndex((v) => v.volumeId === change.volumeId)
				if (target <= 0 || !volumes[target].workIds.includes(workId))
					outlineConflict('请选择相邻分卷。')
				const left = volumes[target - 1].volumeId
				if (
					![left, change.volumeId].includes(item.volumeId) ||
					!chapters.slice(0, i).some((c) => c.volumeId === left)
				)
					outlineConflict('卷界不能越过相邻卷或清空分卷。')
				for (const c of chapters.slice(0, i))
					if (c.volumeId === change.volumeId) c.volumeId = left
			}
			const source = item.volumeId
			for (const c of chapters.slice(i)) {
				if (c.volumeId !== source) break
				c.volumeId = change.volumeId
			}
			continue
		}
		if (change.kind === 'split') {
			const [anchor] = change.before.anchors
			const offset = item.paragraphs.findIndex(
				(p) =>
					p.importId === anchor.importId &&
					p.sourceWorkId === anchor.sourceWorkId &&
					p.originalChapterId === anchor.originalChapterId &&
					p.originalParagraphId === anchor.originalParagraphId,
			)
			if (
				change.before.anchors.length !== 1 ||
				change.before.startOffset !== 0 ||
				offset <= 0
			)
				outlineConflict('拆章必须选择本章首段以外的一个原段起点。')
			if (
				chapters.some((c) => c.chapterId === change.newChapterId) ||
				project.database
					.prepare('SELECT 1 FROM chapter WHERE chapter_id=?')
					.get(change.newChapterId)
			)
				outlineConflict('新章节身份已被使用。')
			const tail: Entry = {
				...item,
				chapterId: change.newChapterId,
				title: change.title,
				revision: 1,
				published: false,
				status: 'pending',
				paragraphs: renumber(item.paragraphs.slice(offset)),
			}
			item.paragraphs = item.paragraphs.slice(0, offset)
			chapters.splice(i + 1, 0, tail)
			redirect(item, [item.chapterId, tail.chapterId])
		} else {
			const next = chapters[i + 1]
			if (
				!next ||
				next.chapterId !== change.nextChapterId ||
				next.volumeId !== item.volumeId
			)
				outlineConflict('只能合并同卷相邻章节。')
			if (next.participatesInAdaptation !== item.participatesInAdaptation)
				outlineConflict('请先核对两章的改编范围。')
			redirect(item, [item.chapterId])
			redirect(next, [item.chapterId])
			item.paragraphs = renumber([...item.paragraphs, ...next.paragraphs])
			item.title = change.title ?? item.title
			chapters.splice(i + 1, 1)
		}
	}
	return redirects
}
