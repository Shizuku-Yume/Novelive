import { assertRealpathContained, isUnsafeArchivePath } from '../containment'

/**
 * A path resolved outside its intended destination directory — either
 * lexically (`..`, absolute paths inside archives) or through a symlink
 * whose realpath escapes the destination.
 */
export class ImportPathEscapeError extends Error {
	override name = 'ImportPathEscapeError'
	constructor(
		readonly container: string,
		readonly candidate: string,
	) {
		super(`Path escapes destination directory: ${candidate}`)
	}
}

/**
 * Realpath-based containment check on the shared walk (F3/F3b): every
 * existing component of the candidate — the candidate itself included,
 * symlinks included (dangling ones resolved lexically) — must stay inside
 * the canonical root. The candidate itself is examined because the import
 * target is a directory an attacker can pre-plant as a symlink; read
 * semantics walk it, while a not-yet-existing target is not a violation —
 * the walk verifies the nearest existing ancestor and the lexical tail
 * beneath it, and the caller's own filesystem operation surfaces the rest.
 *
 * `root` itself may carry symlinks and is canonicalized the same way. The
 * root must exist: a directory that does not exist yet cannot contain
 * anything.
 */
export async function assertContainedPath(
	root: string,
	candidate: string,
): Promise<void> {
	await assertRealpathContained(
		root,
		candidate,
		`Path escapes destination directory: ${candidate}`,
		() => new ImportPathEscapeError(root, candidate),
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
