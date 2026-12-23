export const lettersOf = (text: string) => text.replace(/[^\p{L}\p{N}]/gu, '')

export const letterPairs = (text: string) => {
	const letters = lettersOf(text)
	return new Set(
		Array.from(letters.slice(1), (letter, i) => letters[i] + letter),
	)
}

/** `line` 里有 `pairs` 一半以上的相邻字：说的是同一句。 */
export const alike = (
	line: ReadonlySet<string>,
	pairs: ReadonlySet<string>,
) => {
	let shared = 0
	for (const pair of pairs) if (line.has(pair)) shared += 1
	return shared * 2 >= pairs.size
}
