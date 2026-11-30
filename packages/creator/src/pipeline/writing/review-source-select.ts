import type { CompiledScene } from '@novelive/format/script'
import type { ReviewInput, SourceParagraph } from './review-contract.js'

/* Source-side selection of the review loop: scene source paragraphs in
 * prompt form and per-scene paragraph/line-id selection. */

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
