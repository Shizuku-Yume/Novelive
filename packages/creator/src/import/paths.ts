import { realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { assertRealpathContained, isUnsafeArchivePath } from '../containment'
import { isFsError } from '../fs-error'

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
 * Realpath-based containment check on the shared walk (F3/F3b): the
 * candidate is verified with write semantics — every existing component of
 * its parent chain, symlinks included (dangling ones resolved lexically),
 * must stay inside the canonical root.
 *
 * `root` itself may carry symlinks and is canonicalized the same way. The
 * root must exist: a directory that does not exist yet cannot contain
 * anything. Returns the canonical absolute target inside the root: the
 * canonical nearest-existing ancestor plus the remaining lexical tail,
 * which is where the filesystem will actually create the write.
 */
export async function assertContainedPath(
	root: string,
	candidate: string,
): Promise<string> {
	await assertRealpathContained(
		root,
		candidate,
		`Path escapes destination directory: ${candidate}`,
		() => new ImportPathEscapeError(root, candidate),
		{ mode: 'write' },
	)
	// Containment of the canonical parent chain is established; the returned
	// path canonicalizes the nearest existing ancestor and keeps the
	// not-yet-existing tail lexical.
	const tail: string[] = []
	let existing = candidate
	for (;;) {
		try {
			const canonicalAncestor = await realpath(existing)
			return join(canonicalAncestor, ...tail)
		} catch (error) {
			if (!isFsError(error, 'ENOENT', 'ENOTDIR')) throw error
			const parent = dirname(existing)
			if (parent === existing) throw error
			tail.unshift(existing.slice(parent.length + 1))
			existing = parent
		}
	}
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
