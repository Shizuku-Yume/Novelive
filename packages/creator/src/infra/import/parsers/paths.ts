/**
 * Lexical zip-slip test for one archive member name: empty or dot segments
 * (which include absolute paths, since a leading `/` yields an empty first
 * segment), `..` traversal, backslashes, NUL and control characters all
 * escape or confuse any destination the name is joined under.
 */
export function isUnsafeArchivePath(filename: string): boolean {
	// Directory entries conventionally end in `/`; strip it before the
	// segment check so a plain `word/` is not a false positive.
	const name = filename.replace(/\/$/, '')
	return (
		name.split('/').some((part) => !part || part === '.' || part === '..') ||
		/[\\:\0]/.test(name) ||
		[...name].some((char) => char.charCodeAt(0) < 32)
	)
}

/**
 * Zip-slip and symlink rejection for archive entries. A symlink entry's
 * target is attacker-controlled text that any extractor materializing the
 * archive would follow; imports never need links, so the archive is
 * rejected before any entry is consumed. `reject` builds the caller's
 * typed domain error.
 */
export function assertSafeZipEntries(
	entries: readonly {
		filename: string
		directory: boolean
		symlink: boolean
	}[],
	reject: (message: string) => Error,
) {
	for (const entry of entries) {
		if (entry.symlink) throw reject('Symlink archive entry')
		if (isUnsafeArchivePath(entry.filename)) throw reject('Unsafe archive path')
	}
}
