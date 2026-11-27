import { estimateTextTokens } from '@earendil-works/pi-ai/utils/estimate'

/**
 * Split digest input items at item boundaries so every chunk stays within
 * `budget` estimated tokens of payload text (joining newline overhead
 * included). An item larger than the whole budget forms its own over-budget
 * chunk: cutting a chapter preview mid-JSON loses far more fidelity than one
 * oversized chunk costs, and the reduce pass will compress it back under the
 * budget before the final digest sees it.
 */
export function chunkDigestItems(
	items: readonly string[],
	budget: number,
	countTokens: (text: string) => number = estimateTextTokens,
): string[][] {
	if (!Number.isSafeInteger(budget) || budget < 1)
		throw new Error('Invalid digest token budget')
	const chunks: string[][] = []
	let current: string[] = []
	let currentTokens = 0
	for (const item of items) {
		const tokens = countTokens(item)
		if (current.length > 0 && currentTokens + 1 + tokens > budget) {
			chunks.push(current)
			current = []
			currentTokens = 0
		}
		current.push(item)
		currentTokens += (current.length > 1 ? 1 : 0) + tokens
	}
	if (current.length) chunks.push(current)
	return chunks
}
