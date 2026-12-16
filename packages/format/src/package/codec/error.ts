export class PackageCodecError extends Error {
	constructor(
		readonly code:
			| 'corrupt_package'
			| 'unsupported_format'
			| 'unsupported_reader'
			| 'stale_export'
			| 'stale_import'
			| 'invalid_selection'
			| 'write_failed'
			| 'cancelled',
		message: string,
		options?: ErrorOptions,
	) {
		super(message, options)
		this.name = 'PackageCodecError'
	}
}

export function corrupt(path: string, detail: string, cause?: unknown) {
	return new PackageCodecError('corrupt_package', `${path}: ${detail}`, {
		cause,
	})
}
