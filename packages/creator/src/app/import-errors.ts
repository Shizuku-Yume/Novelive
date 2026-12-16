import {
	type ImportErrorCode,
	type ImportFailure,
	importErrorCodes,
} from '../contract/errors'

function errorCode(error: unknown): string | undefined {
	if (typeof error !== 'object' || error === null) return undefined
	if (!('code' in error)) return undefined
	const { code } = error
	return typeof code === 'string' ? code : undefined
}

/**
 * An import/extraction failure carrying its machine-readable code. Import
 * code sites throw this; the command boundary surfaces it as `importFailure`.
 */
export class ImportFailureError extends Error {
	override name = 'ImportFailureError'
	constructor(
		readonly code: ImportErrorCode,
		message: string,
		options?: ErrorOptions,
	) {
		super(message, options)
	}
}

/** Classify a raw extraction failure into its import error code. */
export function importFailure(format: string, error: unknown): ImportFailure {
	const message = error instanceof Error ? error.message : String(error)
	return {
		status: 'error',
		format,
		code: importErrorCode(format, error),
		...(message ? { detail: message } : {}),
	}
}

function importErrorCode(format: string, error: unknown): ImportErrorCode {
	const code = errorCode(error)
	if (code && (importErrorCodes as readonly string[]).includes(code))
		return code as ImportErrorCode
	switch (format) {
		case 'epub':
			return 'invalid_epub'
		case 'pdf':
			return 'invalid_pdf'
		case 'markdown':
			return 'no_body_text'
		default:
			return 'invalid_docx'
	}
}
