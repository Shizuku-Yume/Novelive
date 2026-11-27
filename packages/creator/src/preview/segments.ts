import { estimateTextTokens } from '@earendil-works/pi-ai/utils/estimate'

export type PreviewParagraph = { id: string; text: string }

export type PreviewSegment = {
	/** Paragraphs whose content the model must report on. */
	paragraphs: PreviewParagraph[]
	/** Trailing paragraphs of the previous segment, carried for continuity only. */
	overlap: PreviewParagraph[]
	index: number
	count: number
}

/**
 * Split a chapter at paragraph boundaries so every request stays within
 * `budget` tokens of source text — the carried overlap counts against the
 * same budget, because it travels inside the request. A paragraph larger
 * than the whole budget forms its own over-budget segment: output is
 * compact JSON notes, so the real constraint is fitting source plus notes
 * in the context, and cutting text mid-paragraph loses far more fidelity
 * than an over-budget single paragraph costs.
 *
 * The split accounts exact joining overhead: paragraphs join as
 * `[id] text` lines separated by blank lines, and the overlap block adds
 * one more blank-line junction ahead of the segment text. When a segment
 * plus its full two-paragraph overlap would exceed the budget, the overlap
 * is trimmed (older paragraph first); when even the newer overlap paragraph
 * cannot fit, the segment ships without continuity context. Trimming
 * overlap never violates the coverage invariant, since overlap paragraphs
 * are report-on paragraphs of the previous segment.
 */
export function segmentChapter(
	paragraphs: readonly PreviewParagraph[],
	budget: number,
	countTokens: (text: string) => number = estimateTextTokens,
): PreviewSegment[] {
	if (!Number.isSafeInteger(budget) || budget < 1)
		throw new Error('Invalid preview token budget')
	const measured = paragraphs.map((paragraph) => ({
		paragraph: { id: paragraph.id, text: paragraph.text },
		// +5 accounts the `[p0000] ` tag prefix each paragraph line carries.
		tokens: countTokens(paragraph.text) + 5,
	}))
	// '\n\n' joins two paragraphs inside one block; the same junction joins
	// the overlap block to the segment block, so every block boundary costs
	// exactly this much regardless of which blocks it separates.
	const junction = countTokens('\n\n')
	const sumTokens = (entries: readonly { tokens: number }[]) =>
		entries.reduce((sum, entry) => sum + entry.tokens, 0)
	const blockTokens = (count: number, tokens: number) =>
		count === 0 ? 0 : tokens + (count - 1) * junction
	type Entry = (typeof measured)[number]
	type Draft = { entries: Entry[]; overlap: Entry[] }
	const fits = (draft: Draft) => {
		const overlapTokens = blockTokens(
			draft.overlap.length,
			sumTokens(draft.overlap),
		)
		const ownTokens = blockTokens(
			draft.entries.length,
			sumTokens(draft.entries),
		)
		const joinCost =
			draft.overlap.length > 0 && draft.entries.length > 0 ? junction : 0
		return overlapTokens + joinCost + ownTokens <= budget
	}
	const drafts: Draft[] = []
	for (const entry of measured) {
		const previous = drafts.at(-1)
		if (!previous) {
			drafts.push({ entries: [entry], overlap: [] })
			continue
		}
		// Trial: append to the open segment. The overlap of the open segment
		// was fixed when it opened (its predecessor is final — drafts never
		// reopen), so the trial measures the exact request text.
		const trial: Draft = {
			entries: [...previous.entries, entry],
			overlap: previous.overlap,
		}
		if (fits(trial)) {
			previous.entries.push(entry)
			continue
		}
		// Close the segment and open a new one carrying up to two trailing
		// paragraphs of the closed segment as overlap, trimmed to fit.
		const carry = previous.entries.slice(-2)
		const opened: Draft = { entries: [entry], overlap: [...carry] }
		while (opened.overlap.length > 0 && !fits(opened)) opened.overlap.shift()
		drafts.push(opened)
	}
	return drafts.map((draft, index) => ({
		paragraphs: draft.entries.map((entry) => entry.paragraph),
		overlap: draft.overlap.map((entry) => entry.paragraph),
		index,
		count: drafts.length,
	}))
}
