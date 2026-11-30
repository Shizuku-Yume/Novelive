/**
 * Normalize text for quote verification: NFKC, collapse whitespace, unify
 * quote marks — the contract of spec §4.2 step 3. Typography stops
 * mattering; wording does not.
 */
export function normalizeVerbatim(text: string): string {
	return text
		.normalize('NFKC')
		.replace(/[「」『』“”‘’„‚«»‹›`´]/gu, '"')
		.replace(/\s+/g, ' ')
		.trim()
}

/**
 * Bounded edit distance over code points: the exact Levenshtein distance
 * when it does not exceed `cap`, any value above `cap` otherwise. Rows are
 * abandoned as soon as every cell crosses the cap.
 */
export function cappedEditDistance(
	a: readonly string[],
	b: readonly string[],
	cap: number,
): number {
	if (Math.abs(a.length - b.length) > cap) return cap + 1
	let previous: number[] = Array.from({ length: b.length + 1 }, (_, i) => i)
	let current: number[] = new Array<number>(b.length + 1).fill(0)
	for (const [i, ca] of a.entries()) {
		current[0] = i + 1
		let rowMinimum = current[0]
		for (const [j, cb] of b.entries()) {
			current[j + 1] = Math.min(
				previous[j + 1] + 1,
				current[j] + 1,
				previous[j] + (ca === cb ? 0 : 1),
			)
			if (current[j + 1] < rowMinimum) rowMinimum = current[j + 1]
		}
		if (rowMinimum > cap) return cap + 1
		const swap = previous
		previous = current
		current = swap
	}
	return previous[b.length]
}

/**
 * Verification window count per voice sample: sliding a long paragraph
 * against a short quote costs len(text) × len(quote) per window otherwise.
 * Beyond this many windows the quote is simply reported as not found —
 * real quotes occupy one contiguous region and paragraphs in fiction are
 * short enough that the cap is never hit in practice.
 */
const quoteWindowCap = 512

/**
 * Decide whether `quote` is a verbatim substring of `paragraph` after
 * normalization. Exact normalized substring first; otherwise a fuzzy pass:
 * every paragraph window of the quote's length (±tolerance) is compared
 * with bounded edit distance, and a match is accepted when at most ~15%
 * of the quote (never fewer than 2 characters) differs. Genuine fabrication
 * differs far more; typography variants that survive normalization differ
 * less. Quotes shorter than 8 normalized characters must match exactly.
 */
export function quoteMatchesParagraph(
	quote: string,
	paragraph: string,
): boolean {
	const normalizedQuote = normalizeVerbatim(quote)
	const normalizedParagraph = normalizeVerbatim(paragraph)
	if (!normalizedQuote) return false
	if (normalizedParagraph.includes(normalizedQuote)) return true
	const q = [...normalizedQuote]
	const p = [...normalizedParagraph]
	if (q.length < 8 || q.length > p.length) return false
	const tolerance = Math.max(2, Math.floor(q.length * 0.15))
	let windows = 0
	for (
		let width = q.length - tolerance;
		width <= q.length + tolerance;
		width++
	) {
		if (width < 1 || width > p.length) continue
		for (let start = 0; start + width <= p.length; start++) {
			if (++windows > quoteWindowCap) return false
			const candidate = p.slice(start, start + width)
			if (cappedEditDistance(q, candidate, tolerance) <= tolerance) return true
		}
	}
	return false
}
