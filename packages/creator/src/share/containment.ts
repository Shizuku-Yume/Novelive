import {
	assertRealpathContained,
	extractionOutputPath as validateExtractionOutputPath,
} from '../containment'

/**
 * Extraction containment for unpacked share packages, built on the shared
 * realpath-containment walk (F3/F3b): lexical validation rejects absolute
 * paths, drive letters, backslashes and `.`/`..` segments, and the realpath
 * walk catches symlinks — including dangling ones whose target does not
 * exist yet — inside the destination that would steer writes outside it.
 * Both share import paths extract into directories the caller just
 * generated, so a symlink anywhere inside the root means the host setup was
 * tampered with and the extraction must fail rather than follow the link.
 */

export class PackageExtractionError extends Error {
	constructor(
		readonly code: 'escape',
		message: string,
		options?: ErrorOptions,
	) {
		super(message, options)
		this.name = 'PackageExtractionError'
	}
}

// Lexical validation, the shared zip-slip convention; rejects with the
// typed extraction error.
export function extractionOutputPath(root: string, entryPath: string): string {
	return validateExtractionOutputPath(
		root,
		entryPath,
		(path) =>
			new PackageExtractionError(
				'escape',
				`Invalid package extraction path: ${path}`,
			),
	)
}

// Writes create missing parent directories, so containment of the parent
// chain is what matters; the file itself never needs to exist. Returns the
// validated output path for the entry.
export async function assertExtractionWriteContained(
	root: string,
	entryPath: string,
): Promise<string> {
	const output = extractionOutputPath(root, entryPath)
	await assertRealpathContained(
		root,
		output,
		`Package extraction path escapes the destination: ${entryPath}`,
		(descriptor) => new PackageExtractionError('escape', descriptor),
		{ mode: 'write' },
	)
	return output
}
