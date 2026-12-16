import { createHash } from 'node:crypto'

export function canonicalizeValue(value: unknown): unknown {
	if (value === null || typeof value !== 'object') {
		return value
	}
	if (Array.isArray(value)) {
		return value.map((item) =>
			item === undefined ? null : canonicalizeValue(item),
		)
	}
	const record = value as Record<string, unknown>
	const sorted: Record<string, unknown> = {}
	for (const key of Object.keys(record).sort()) {
		const field = record[key]
		if (field !== undefined) {
			sorted[key] = canonicalizeValue(field)
		}
	}
	return sorted
}

export function computeStepInputHash(parts: Record<string, unknown>): string {
	const canonical = JSON.stringify(canonicalizeValue(parts))
	return createHash('sha256').update(canonical).digest('hex')
}

export function hashUtf8(text: string): string {
	return createHash('sha256').update(text, 'utf8').digest('hex')
}
