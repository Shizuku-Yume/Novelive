/**
 * Quote normalization and verification for reviewer citations (spec §4.4):
 * NFKC, unified whitespace and quote characters, exact substring first, then a
 * bounded edit-distance fuzzy match. Pure functions shared by the fidelity
 * review verify pass and by tests.
 */

/**
 * Levenshtein distance is measured on normalized code units and compared
 * against this fraction of the quote length: quotes at or below this relative
 * edit distance count as verified (they absorb reflowed whitespace, ellipsis
 * substitution and small transcription drift); anything further away is a
 * fabricated or misattributed citation and the issue is rejected.
 */
export const quoteFuzzyThreshold = 0.2

const foldingQuotes: Record<string, string> = {
	'「': '"',
	'」': '"',
	'『': '"',
	'』': '"',
	'“': '"',
	'”': '"',
	'‘': "'",
	'’': "'",
	'«': '"',
	'»': '"',
	'‹': "'",
	'›': "'",
	'„': '"',
	'‚': "'",
}

/**
 * NFKC → unified whitespace → unified quote characters. Applied to both the
 * citation and the source paragraph so formatting drift never decides a match.
 */
export function normalizeQuote(text: string): string {
	return text
		.normalize('NFKC')
		.replace(/[「」『』“”‘’«»‹›„‚]/g, (mark) => foldingQuotes[mark] ?? mark)
		.replace(/\s+/g, ' ')
		.trim()
}

/**
 * Edit distance of the best alignment of the whole needle against ANY
 * substring of the haystack (approximate string matching): the first DP row
 * is zeroed so the match may start anywhere, and the answer is the minimum of
 * the final row so it may end anywhere. Returns `limit + 1` as soon as every
 * alignment provably exceeds `limit`. Cost is O(needle × haystack) in the
 * worst case — fine at citation sizes — and rows bail out early.
 */
function fuzzySubstringDistance(
	needle: string,
	haystack: string,
	limit: number,
): number {
	if (!needle.length) return 0
	const width = haystack.length + 1
	let previous = new Array<number>(width).fill(0)
	for (let row = 1; row <= needle.length; row++) {
		const current = new Array<number>(width)
		current[0] = row
		let rowMinimum = current[0]
		for (let col = 1; col < width; col++) {
			const cost = needle[row - 1] === haystack[col - 1] ? 0 : 1
			current[col] = Math.min(
				previous[col] + 1,
				current[col - 1] + 1,
				previous[col - 1] + cost,
			)
			rowMinimum = Math.min(rowMinimum, current[col])
		}
		if (rowMinimum > limit) return limit + 1
		previous = current
	}
	return Math.min(...previous)
}

export type QuoteMatch = {
	ok: boolean
	/** How the quote matched, for reviewer feedback and diagnostics. */
	how: 'exact' | 'fuzzy' | 'miss'
}

/**
 * Verify one citation quote against one source paragraph. Exact normalized
 * substring first; then approximate substring matching within
 * `quoteFuzzyThreshold` of the quote length in edits.
 */
export function matchQuote(quote: string, paragraphText: string): QuoteMatch {
	const needle = normalizeQuote(quote)
	const haystack = normalizeQuote(paragraphText)
	if (!needle) return { ok: false, how: 'miss' }
	if (haystack.includes(needle)) return { ok: true, how: 'exact' }
	const limit = Math.floor(needle.length * quoteFuzzyThreshold)
	if (limit >= 1 && fuzzySubstringDistance(needle, haystack, limit) <= limit)
		return { ok: true, how: 'fuzzy' }
	return { ok: false, how: 'miss' }
}
