import type { WriterReplacement } from './config-schema'

export const regexFlagsPattern = /^[dgimsuvy]*$/

/**
 * Validate a regex pattern and optional flags string.
 * Returns `null` when valid, or the error reason when invalid.
 */
export function validateReplacementRegex(
	find: string,
	flags?: string,
): string | null {
	if (!find) return 'Pattern must not be empty'
	const effectiveFlags = flags ?? 'g'
	if (!regexFlagsPattern.test(effectiveFlags))
		return `Invalid regex flags: ${effectiveFlags}`
	try {
		new RegExp(find, effectiveFlags)
		return null
	} catch (error) {
		return Object.prototype.isPrototypeOf.call(Error.prototype, error as object)
			? (error as Error).message
			: String(error)
	}
}

export type ImportRegexError = 'invalid_json' | 'unrecognized_format'

export type ImportRegexResult =
	| {
			ok: true
			rules: WriterReplacement[]
			skippedContext: number
			skippedInvalid: number
	  }
	| {
			ok: false
			error: ImportRegexError
	  }
