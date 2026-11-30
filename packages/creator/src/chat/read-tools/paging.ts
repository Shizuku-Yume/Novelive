/* Paging cursors for the chat read-only tools: base-36 offset encoding and
 * bounded window slicing, plus the one-line/compact text shaping used to
 * keep tool output small. */

export const defaultLimit = 20
export const maximumLimit = 50

export function encodeCursor(offset: number): string {
	return offset.toString(36)
}

export function decodeCursor(cursor: string | undefined): number {
	if (cursor === undefined) return 0
	if (!/^[0-9a-z]+$/.test(cursor)) throw new Error(`Invalid cursor "${cursor}"`)
	const offset = Number.parseInt(cursor, 36)
	if (!Number.isSafeInteger(offset))
		throw new Error(`Invalid cursor "${cursor}"`)
	return offset
}

export function page<T>(
	items: readonly T[],
	cursor: string | undefined,
	limit: number | undefined,
): { items: T[]; cursor?: string } {
	const start = decodeCursor(cursor)
	const size = Math.min(
		Math.max(1, Math.floor(limit ?? defaultLimit)),
		maximumLimit,
	)
	const slice = items.slice(start, start + size)
	const end = start + slice.length
	return {
		items: slice,
		...(end < items.length ? { cursor: encodeCursor(end) } : {}),
	}
}

export function truncate(text: string, limit: number): string {
	return text.length > limit ? `${text.slice(0, limit)}…` : text
}

/** One-line text, whitespace folded. */
export function inline(text: string, limit = 120): string {
	return truncate(text.replace(/\s+/g, ' ').trim(), limit)
}
