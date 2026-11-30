export function pretty(value: string) {
	try {
		return JSON.stringify(JSON.parse(value), null, 2)
	} catch {
		return value
	}
}

export function parseJson(value: string | undefined): unknown {
	if (!value) return undefined
	try {
		return JSON.parse(value)
	} catch {
		return undefined
	}
}

export const isPlainObject = (
	value: unknown,
): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value)

export function summarize(value: unknown): string {
	if (typeof value === 'string') return value
	if (typeof value === 'number' || typeof value === 'boolean')
		return String(value)
	if (value === null || value === undefined) return ''
	try {
		return JSON.stringify(value)
	} catch {
		return String(value)
	}
}

export function readString(
	record: Record<string, unknown>,
	key: string,
): string {
	const value = record[key]
	return typeof value === 'string' ? value : ''
}
