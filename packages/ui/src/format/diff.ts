export interface TextPart {
	kind: 'same' | 'removed' | 'added'
	text: string
}

const words = new Intl.Segmenter('zh', { granularity: 'word' })
const split = (text: string) =>
	Array.from(words.segment(text), ({ segment }) => segment)

/** 逐词对照成一段；改动太大、混在一起反而难读时返回空。 */
export function inlineDiff(
	before: string,
	after: string,
): TextPart[] | undefined {
	const a = split(before)
	const b = split(after)
	let head = 0
	while (head < a.length && head < b.length && a[head] === b[head]) head++
	let tail = 0
	while (
		tail < a.length - head &&
		tail < b.length - head &&
		a[a.length - 1 - tail] === b[b.length - 1 - tail]
	)
		tail++
	const n = a.length - head - tail
	const m = b.length - head - tail
	if (n * m > 1_000_000) return
	const width = m + 1
	const best = new Uint16Array((n + 1) * width)
	for (let i = n - 1; i >= 0; i--)
		for (let j = m - 1; j >= 0; j--)
			best[i * width + j] =
				a[head + i] === b[head + j]
					? best[(i + 1) * width + j + 1] + 1
					: Math.max(best[(i + 1) * width + j], best[i * width + j + 1])

	const parts: TextPart[] = []
	let same = 0
	const add = (kind: TextPart['kind'], text: string) => {
		if (!text) return
		if (kind === 'same') same += text.length
		const last = parts.at(-1)
		if (last?.kind === kind) last.text += text
		else parts.push({ kind, text })
	}
	add('same', a.slice(0, head).join(''))
	let i = 0
	let j = 0
	while (i < n || j < m)
		if (i < n && j < m && a[head + i] === b[head + j]) {
			add('same', a[head + i])
			i++
			j++
		} else if (
			i < n &&
			(j === m || best[(i + 1) * width + j] >= best[i * width + j + 1])
		)
			add('removed', a[head + i++])
		else add('added', b[head + j++])
	add('same', a.slice(a.length - tail).join(''))
	return same < Math.min(before.length, after.length) * 0.6 ? undefined : parts
}

const CONTEXT = 16
const label = /^[^：]{1,10}：/u

/** 分行，每行只留改动前后的几个字；整行没变的保留短行，长的省略。 */
export function diffLines(parts: readonly TextPart[]): TextPart[][] {
	const lines: TextPart[][] = [[]]
	for (const { kind, text } of parts)
		for (const [i, piece] of text.split('\n').entries()) {
			if (i) lines.push([])
			if (piece) lines.at(-1)?.push({ kind, text: piece })
		}
	return lines
		.filter((line) => line.length)
		.map((line) =>
			line.map((part, i) => {
				const { kind, text } = part
				const first = i === 0
				const last = i === line.length - 1
				if (kind !== 'same' || text.length <= CONTEXT * 3) return part
				const start = first
					? (label.exec(text)?.[0] ?? (last ? text.slice(0, CONTEXT) : ''))
					: text.slice(0, CONTEXT)
				return {
					kind,
					text: `${start}……${last ? '' : text.slice(-CONTEXT)}`,
				}
			}),
		)
}
