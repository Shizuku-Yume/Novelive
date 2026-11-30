import type { ImageContent } from '@earendil-works/pi-ai'

/* Tool response shaping for the chat read-only tools: compact text/image
 * content and actionable not-found errors listing the closest candidates. */

export function toolText(text: string) {
	return { content: [{ type: 'text' as const, text }], details: undefined }
}

export function toolImage(text: string, image: ImageContent) {
	return {
		content: [{ type: 'text' as const, text }, image],
		details: undefined,
	}
}

/** Actionable "not found" error listing the closest candidates. */
export function notFound(
	what: string,
	id: string,
	candidates: readonly string[],
): Error {
	const similar = candidates
		.filter((candidate) => {
			const left = candidate.toLowerCase()
			const right = id.toLowerCase()
			return (
				left.includes(right) ||
				right.includes(left) ||
				left.replaceAll(/[-_]/g, '').includes(right.replaceAll(/[-_]/g, ''))
			)
		})
		.slice(0, 5)
	const hint = similar.length
		? `similar ids: ${similar.join(', ')}`
		: candidates.length
			? `existing ids include: ${candidates.slice(0, 5).join(', ')}${candidates.length > 5 ? `, … (${candidates.length} total)` : ''}`
			: 'no candidates exist yet'
	return new Error(`${what} "${id}" not found — ${hint}`)
}
