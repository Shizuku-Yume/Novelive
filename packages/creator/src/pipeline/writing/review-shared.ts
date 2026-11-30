import type { CompiledScene } from '@novelive/format/script'
import type { ReviewInput, SourceParagraph } from './review-contract.js'

/**
 * Shared formatting and selection helpers of the review loop: source
 * paragraphs in prompt form, per-scene paragraph/line-id selection, and the
 * Markdown/glossary selectors backing the fidelity lane's read-only tools.
 */

/** Render scene source paragraphs in the prompt-facing `[pNNNN] text` form. */
export function taggedSource(paragraphs: readonly SourceParagraph[]): string {
	return paragraphs.map(({ id, text }) => `[${id}] ${text}`).join('\n\n')
}

export function sceneParagraphs(
	chapter: ReviewInput,
	scene: CompiledScene['scene'],
): SourceParagraph[] {
	const from = chapter.paragraphs.findIndex(
		({ id }) => id === scene.source.from,
	)
	const to = chapter.paragraphs.findIndex(({ id }) => id === scene.source.to)
	if (from < 0 || to < from) return []
	return chapter.paragraphs
		.slice(from, to + 1)
		.map(({ id, text }) => ({ id, text }))
}

export function lineIdsOf(scene: CompiledScene['scene']): string[] {
	return scene.lines.flatMap((line) =>
		line.type !== 'action' && line.id ? [line.id] : [],
	)
}

export function bibleSection(bible: string, selector: string) {
	const lines = bible.split('\n')
	const headings = lines.map((line) => line.match(/^(#{1,6})\s+(.+?)\s*#*$/))
	const start = headings.findIndex(
		(heading) =>
			heading?.[2].toLowerCase() === selector.toLowerCase() ||
			heading?.[2].split(/\s+/).includes(selector),
	)
	const startHeading = headings[start]
	if (!startHeading) return undefined
	const end = headings.findIndex(
		(heading, index) =>
			index > start &&
			heading !== null &&
			heading[1].length <= startHeading[1].length,
	)
	return lines.slice(start, end < 0 ? undefined : end).join('\n')
}

export function selectBible(
	chapter: { bible?: string; terms?: Readonly<Record<string, string>> },
	args: Record<string, unknown>,
) {
	const section = typeof args.section === 'string' ? args.section : undefined
	const entry = typeof args.entry === 'string' ? args.entry : undefined
	if (section?.toLowerCase() === 'glossary') {
		const entries = Object.entries(chapter.terms ?? {})
		const from =
			args.from === undefined
				? 0
				: entries.findIndex(([key]) => key === args.from)
		const to =
			args.to === undefined
				? entries.length - 1
				: entries.findIndex(([key]) => key === args.to)
		if (entry !== undefined)
			return Object.fromEntries(entries.filter(([key]) => key === entry))
		if (from < 0 || (args.to !== undefined && to < from)) return undefined
		return Object.fromEntries(entries.slice(from, to + 1))
	}
	if (args.from !== undefined || args.to !== undefined) return undefined
	const bible = chapter.bible ?? ''
	const selected = section ? bibleSection(bible, section) : bible
	return entry && selected !== undefined
		? (bibleSection(selected, entry) ??
				selected
					.split('\n')
					.find((line) => line.split(/[\s|:]+/).includes(entry)))
		: selected
}
