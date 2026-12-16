export type DomainProjectErrorCode =
	| 'unsupported_database'
	| 'path_escape'
	| 'invalid_document'
	| 'not_found'
	| 'conflict'
	| 'invalid_attachment'

export class DomainProjectError extends Error {
	readonly code: DomainProjectErrorCode
	readonly target?: string

	constructor(
		code: DomainProjectErrorCode,
		message: string,
		target?: string,
		options?: ErrorOptions,
	) {
		super(message, options)
		this.name = 'DomainProjectError'
		this.code = code
		this.target = target
	}
}

export function isFsError(
	error: unknown,
	code: string,
	...moreCodes: string[]
): error is NodeJS.ErrnoException {
	if (!(error instanceof Error) || !('code' in error)) return false
	const errCode = String(error.code)
	return errCode === code || moreCodes.includes(errCode)
}
