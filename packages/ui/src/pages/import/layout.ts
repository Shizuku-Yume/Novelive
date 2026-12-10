import type { CommandOutput } from '@novelive/creator/contract'
import { scoped } from '../../i18n'

const t = scoped('import')

export type ImportLayout = Extract<
	CommandOutput<'import.file'>,
	{ status: 'ready' }
>['layout']

export type ParagraphRange = { start: number; end: number }

export function chapterRanges(
	layout: ImportLayout,
	index: number,
	paragraphs: number,
): ParagraphRange[] {
	const chapter = layout.chapters[index]
	if (!chapter) return []
	if (chapter.ranges?.length) return chapter.ranges
	const end = chapter.end ?? layout.chapters[index + 1]?.start ?? paragraphs
	return [{ start: chapter.start, end }]
}

const shift = (layout: ImportLayout, from: number, by: number) =>
	layout.volumes.map((volume) =>
		volume.start > from ? { ...volume, start: volume.start + by } : volume,
	)

/** Moves the boundary at the end of a volume by whole chapters, keeping every volume non-empty. */
export function nudgeVolume(
	layout: ImportLayout,
	index: number,
	delta: number,
	chapters: number,
): ImportLayout {
	if (index < 0 || index >= layout.volumes.length - 1) return layout
	const boundary = layout.volumes[index + 1].start
	const end = layout.volumes[index + 2]?.start ?? chapters
	const next = boundary + delta
	if (next <= layout.volumes[index].start || next >= end) return layout
	return {
		...layout,
		volumes: layout.volumes.map((volume, i) =>
			i === index + 1 ? { ...volume, start: next } : volume,
		),
	}
}

export const chapterLength = (
	layout: ImportLayout,
	index: number,
	paragraphs: number,
) =>
	chapterRanges(layout, index, paragraphs).reduce(
		(sum, range) => sum + Math.max(0, range.end - range.start),
		0,
	)

export const isVolumeStart = (layout: ImportLayout, index: number) =>
	layout.volumes.some((volume) => volume.start === index)

export function renameChapter(
	layout: ImportLayout,
	index: number,
	title: string,
): ImportLayout {
	return {
		...layout,
		chapters: layout.chapters.map((chapter, i) =>
			i === index ? { ...chapter, title } : chapter,
		),
	}
}

function compactRanges(ranges: readonly ParagraphRange[]): ParagraphRange[] {
	const merged: ParagraphRange[] = []
	for (const range of ranges) {
		if (range.end <= range.start) continue
		const last = merged[merged.length - 1]
		if (last && last.end === range.start) last.end = range.end
		else merged.push({ ...range })
	}
	return merged
}

function makeChapter(
	title: string,
	ranges: readonly ParagraphRange[],
): ImportLayout['chapters'][number] {
	const compact = compactRanges(ranges)
	if (compact.length <= 1) {
		const first = compact[0] ?? { start: 0, end: 0 }
		return { title, start: first.start, end: first.end }
	}
	return {
		title,
		start: compact[0].start,
		end: compact[compact.length - 1].end,
		ranges: compact,
	}
}

/** Joins a chapter onto the one before it inside the same volume, even across deleted gaps. */
export function mergeChapter(
	layout: ImportLayout,
	index: number,
	paragraphs?: number,
): ImportLayout {
	if (index === 0 || isVolumeStart(layout, index)) return layout
	const prev = layout.chapters[index - 1]
	const cur = layout.chapters[index]
	if (
		paragraphs === undefined &&
		!prev.ranges?.length &&
		!cur.ranges?.length &&
		prev.end === undefined &&
		cur.end === undefined
	) {
		return {
			...layout,
			chapters: layout.chapters.filter((_, i) => i !== index),
			volumes: shift(layout, index, -1),
		}
	}
	const total =
		paragraphs ??
		Math.max(
			...layout.chapters.map((chapter) => chapter.end ?? chapter.start),
			0,
		)
	const merged = makeChapter(prev.title, [
		...chapterRanges(layout, index - 1, total),
		...chapterRanges(layout, index, total),
	])
	const chapters = layout.chapters
		.map((chapter, i) => (i === index - 1 ? merged : chapter))
		.filter((_, i) => i !== index)
	return {
		...layout,
		chapters,
		volumes: shift(layout, index, -1),
	}
}

/** Deletes a chapter cleanly without losing explicit bounds on neighbors; drops an empty volume. */
export function deleteChapter(
	layout: ImportLayout,
	index: number,
	paragraphs: number,
): ImportLayout {
	if (layout.chapters.length <= 1) return layout
	if (index < 0 || index >= layout.chapters.length) return layout
	// Materialize explicit `end` on remaining chapters so deleting a neighbor never expands them.
	const materialized = layout.chapters.map((chapter, i) => {
		if (chapter.ranges?.length || chapter.end !== undefined) return chapter
		const end = layout.chapters[i + 1]?.start ?? paragraphs
		return { ...chapter, end }
	})
	const chapters = materialized.filter((_, i) => i !== index)
	const nextVolumes: ImportLayout['volumes'] = []
	for (let v = 0; v < layout.volumes.length; v++) {
		const vol = layout.volumes[v]
		const volEnd = layout.volumes[v + 1]?.start ?? layout.chapters.length
		const containsDeleted = index >= vol.start && index < volEnd
		const newCount = volEnd - vol.start - (containsDeleted ? 1 : 0)
		if (newCount <= 0) continue
		const nextStart = vol.start > index ? vol.start - 1 : vol.start
		nextVolumes.push({ ...vol, start: nextStart })
	}
	if (nextVolumes.length && nextVolumes[0].start !== 0)
		nextVolumes[0] = { ...nextVolumes[0], start: 0 }
	return {
		...layout,
		chapters,
		volumes: nextVolumes,
	}
}

/** Deletes multiple chapters in one batch without losing bounds on survivors; drops empty volumes. */
export function deleteChapters(
	layout: ImportLayout,
	indices: readonly number[],
	paragraphs: number,
): ImportLayout {
	const targets = new Set(
		indices.filter(
			(i) => Number.isInteger(i) && i >= 0 && i < layout.chapters.length,
		),
	)
	if (targets.size === 0 || targets.size >= layout.chapters.length)
		return layout
	const materialized = layout.chapters.map((chapter, i) => {
		if (chapter.ranges?.length || chapter.end !== undefined) return chapter
		const end = layout.chapters[i + 1]?.start ?? paragraphs
		return { ...chapter, end }
	})
	const chapters = materialized.filter((_, i) => !targets.has(i))
	const nextVolumes: ImportLayout['volumes'] = []
	for (let v = 0; v < layout.volumes.length; v++) {
		const vol = layout.volumes[v]
		const volEnd = layout.volumes[v + 1]?.start ?? layout.chapters.length
		let removedBefore = 0
		let removedInside = 0
		for (const idx of targets) {
			if (idx < vol.start) removedBefore += 1
			else if (idx < volEnd) removedInside += 1
		}
		const remaining = volEnd - vol.start - removedInside
		if (remaining <= 0) continue
		nextVolumes.push({ ...vol, start: vol.start - removedBefore })
	}
	if (nextVolumes.length && nextVolumes[0].start !== 0)
		nextVolumes[0] = { ...nextVolumes[0], start: 0 }
	return {
		...layout,
		chapters,
		volumes: nextVolumes,
	}
}

/** Deletes an entire volume (and all of its chapters), provided at least one chapter remains elsewhere. */
export function deleteVolume(
	layout: ImportLayout,
	volumeIndex: number,
	paragraphs: number,
): ImportLayout {
	if (layout.volumes.length <= 1) return layout
	if (volumeIndex < 0 || volumeIndex >= layout.volumes.length) return layout
	const start = layout.volumes[volumeIndex].start
	const end = layout.volumes[volumeIndex + 1]?.start ?? layout.chapters.length
	const removedCount = end - start
	if (layout.chapters.length - removedCount < 1) return layout
	const materialized = layout.chapters.map((chapter, i) => {
		if (chapter.ranges?.length || chapter.end !== undefined) return chapter
		const chapterEnd = layout.chapters[i + 1]?.start ?? paragraphs
		return { ...chapter, end: chapterEnd }
	})
	const chapters = materialized.filter((_, i) => i < start || i >= end)
	const volumes = layout.volumes
		.filter((_, v) => v !== volumeIndex)
		.map((vol) =>
			vol.start >= end ? { ...vol, start: vol.start - removedCount } : vol,
		)
	if (volumes.length && volumes[0].start !== 0)
		volumes[0] = { ...volumes[0], start: 0 }
	return { ...layout, chapters, volumes }
}

/** Splits a chapter at an exact 0-based paragraph offset inside the chapter (`1 <= splitOffset < length`). */
export function splitChapterAt(
	layout: ImportLayout,
	index: number,
	splitOffset: number,
	paragraphs: number,
	nextTitle?: string,
): ImportLayout {
	const ranges = chapterRanges(layout, index, paragraphs)
	const total = ranges.reduce((sum, r) => sum + (r.end - r.start), 0)
	if (splitOffset < 1 || splitOffset >= total) return layout
	const left: ParagraphRange[] = []
	const right: ParagraphRange[] = []
	let remaining = splitOffset
	for (const range of ranges) {
		const len = range.end - range.start
		if (remaining <= 0) {
			right.push(range)
		} else if (remaining >= len) {
			left.push(range)
			remaining -= len
		} else {
			left.push({ start: range.start, end: range.start + remaining })
			right.push({ start: range.start + remaining, end: range.end })
			remaining = 0
		}
	}
	const chapter = layout.chapters[index]
	const first = makeChapter(chapter.title, left)
	const second = makeChapter(
		nextTitle?.trim() || t('{{title}}（续）', { title: chapter.title }),
		right,
	)
	const chapters = layout.chapters.toSpliced(index, 1, first, second)
	return {
		...layout,
		chapters,
		volumes: shift(layout, index, 1),
	}
}

/** Splits a chapter at its middle paragraph (kept for fallback/compatibility). */
export function splitChapter(
	layout: ImportLayout,
	index: number,
	paragraphs: number,
): ImportLayout {
	const length = chapterLength(layout, index, paragraphs)
	if (length < 2) return layout
	return splitChapterAt(layout, index, Math.floor(length / 2), paragraphs)
}

export function startVolume(layout: ImportLayout, index: number): ImportLayout {
	if (index === 0 || isVolumeStart(layout, index)) return layout
	const volumes = [
		...layout.volumes,
		{
			title: t('第 {{value}} 卷', { value: layout.volumes.length + 1 }),
			start: index,
		},
	].sort((a, b) => a.start - b.start)
	return { ...layout, volumes }
}

export function renameVolume(
	layout: ImportLayout,
	index: number,
	title: string,
): ImportLayout {
	return {
		...layout,
		volumes: layout.volumes.map((volume, i) =>
			i === index ? { ...volume, title } : volume,
		),
	}
}

export function mergeVolume(layout: ImportLayout, index: number): ImportLayout {
	if (index === 0) return layout
	return { ...layout, volumes: layout.volumes.filter((_, i) => i !== index) }
}
