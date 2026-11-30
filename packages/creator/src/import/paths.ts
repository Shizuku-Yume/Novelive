import { realpath } from 'node:fs/promises'
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from 'node:path'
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

function contained(root: string, target: string) {
	const child = relative(root, target)
	return (
		child === '' ||
		(child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child))
	)
}

/**
 * Realpath-based containment check, mirroring the F3 project semantics:
 * existing paths are canonicalized directly; paths being written are checked
 * through the canonical realpath of their nearest existing ancestor (the
 * parent directory chain), so a symlinked component anywhere in the chain is
 * caught before a write follows it.
 *
 * `root` itself may carry symlinks and is canonicalized the same way. The
 * root must exist: a directory that does not exist yet cannot contain
 * anything. Returns the canonical absolute target inside the root.
 */
export async function assertContainedPath(
	root: string,
	candidate: string,
): Promise<string> {
	const canonicalRoot = await realpath(resolve(root))
	const tail: string[] = []
	let existing = resolve(candidate)
	for (;;) {
		try {
			const canonicalAncestor = await realpath(existing)
			if (!contained(canonicalRoot, canonicalAncestor))
				throw new ImportPathEscapeError(canonicalRoot, candidate)
			return join(canonicalAncestor, ...tail)
		} catch (error) {
			if (error instanceof ImportPathEscapeError) throw error
			if (!isFsError(error, 'ENOENT', 'ENOTDIR')) throw error
			const parent = dirname(existing)
			if (parent === existing) throw error
			tail.unshift(basename(existing))
			existing = parent
		}
	}
}

/**
 * Lexical zip-slip test for one archive member name: empty or dot segments
 * (which include absolute paths, since a leading `/` yields an empty first
 * segment), `..` traversal, backslashes, NUL and control characters all
 * escape or confuse any destination the name is joined under. Shared by the
 * EPUB, DOCX and illustration passes so exactly one convention exists (F3b).
 */
export function isUnsafeArchivePath(filename: string) {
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
