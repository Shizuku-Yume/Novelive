import { assertRealpathContained } from '../containment'

export { assertSafeZipEntries } from '../infra/import'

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
