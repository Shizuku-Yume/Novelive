import { lettersOf } from '../../alike'

type State = {
	length: number
	end: number
	suffix: State | undefined
	next: Map<string, State>
}

// A suffix automaton over whole lines. Each state remembers one actual occurrence;
// even a refrain with thousands of identical prefixes needs no list of candidates.
function passageIndex() {
	const root: State = { length: 0, end: -1, suffix: undefined, next: new Map() }
	let last = root
	function append(text: string, end: number) {
		const current: State = {
			length: last.length + 1,
			end,
			suffix: root,
			next: new Map(),
		}
		let p: State | undefined = last
		last = current
		let target = p.next.get(text)
		while (p && !target) {
			p.next.set(text, current)
			p = p.suffix
			target = p?.next.get(text)
		}
		if (!p || !target) return
		if (target.length === p.length + 1) {
			current.suffix = target
			return
		}
		// Split off the shorter suffixes that now have another continuation.
		const split = {
			...target,
			length: p.length + 1,
			next: new Map(target.next),
		}
		while (p && p.next.get(text) === target) {
			p.next.set(text, split)
			p = p.suffix
		}
		target.suffix = split
		current.suffix = split
	}
	return { root, append }
}

/** Longest exact passage at the first qualifying start, then resume after it. */
export function* repeatedPassages(
	timeline: readonly { evidence: { text: string } }[],
	indexes: ReadonlyMap<string, number[]>,
) {
	let remainingScenes = 0
	for (const rows of indexes.values()) if (rows.length >= 6) remainingScenes++
	if (remainingScenes < 2) return
	const { root, append } = passageIndex()
	for (const rows of indexes.values()) {
		if (rows.length < 6) continue
		remainingScenes--
		const text = rows.map((i) => lettersOf(timeline[i].evidence.text))
		const counts = new Map<string, number>()
		let characters = 0
		let start = 0
		let state = root
		// Try the longest remaining suffix before advancing. Both ends of the
		// window move only forward, including on low-diversity or very short text.
		for (let end = 0; end <= rows.length; end++) {
			const line = text[end]
			while (state.suffix && (!line || !state.next.has(line))) {
				const length = end - start
				if (length >= 6 && characters >= 80 && counts.size >= 3) {
					yield {
						lines: rows.slice(start, end),
						earlier: state.end - length + 1,
					}
					state = root
				} else state = state.suffix
				while (start < end - state.length) {
					const removed = text[start++]
					characters -= removed.length
					const count = counts.get(removed)
					if (count && count > 1) counts.set(removed, count - 1)
					else counts.delete(removed)
				}
			}
			const next = line && state.next.get(line)
			if (!next) {
				start = end + 1
				continue
			}
			state = next
			characters += line.length
			counts.set(line, (counts.get(line) ?? 0) + 1)
		}
		if (!remainingScenes) return
		// Only completed scenes can supply a match. Empty text is a separator,
		// never a beat that contributes to a passage or joins unrelated scenes.
		for (const [i, row] of rows.entries()) append(text[i], row)
		append('', -1)
	}
}
