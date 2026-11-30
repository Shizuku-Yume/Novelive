import { lstat, readlink, realpath } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { isFsError } from './fs-error'

/**
 * Path containment — the single implementation (F3/F21) for every
 * "this path must stay inside that root" check in creator. This module is a
 * leaf: it imports nothing from `project/`, `share/`, `import/` or
 * `host-runtime/`, so any of them may depend on it without creating cycles.
 *
 * ## API for consumers (tasks 04 / 05)
 *
 * Lexical checks (synchronous, no filesystem access):
 * - `isProjectRelativePath(relative)` — strict slash-separated relative
 *   path validation (no empty/`.`/`..` segments, no `\`, `:` or NUL). Use
 *   for project document paths and any archive/share entry spelling.
 * - `isUnsafeArchivePath(filename)` — zip-slip test for archive member
 *   names (the same segment rules plus control characters; tolerates the
 *   conventional trailing `/` of directory entries).
 * - `extractionOutputPath(root, entryPath, invalid?)` — lexical validation
 *   plus the joined output path for one extraction entry.
 *
 * Realpath walk (asynchronous):
 * - `assertRealpathContained(root, path, descriptor, reject?, options?)` —
 *   resolves symlinks of every existing component of `path` and verifies
 *   the canonical result stays inside the canonical `root`. Components
 *   that do not exist yet cannot be symlinks, so walking stops at the
 *   deepest existing ancestor — except when a tail component is itself a
 *   symlink: realpath reports ENOENT both for a missing component and for
 *   a symlink whose target is missing or unreachable, so each ENOENT
 *   component is lstat'd; a symlink resolves its target lexically and the
 *   walk continues through the resolution, rejecting whenever it leaves
 *   the root. Symlink loops (ELOOP or a resolution cycle entered through a
 *   missing descendant) are rejected as containment violations: nothing
 *   inside a legitimate root can loop, and operations through a truly
 *   dangling link fail at the filesystem anyway — the walk exists so a
 *   link whose target appears later can never redirect an operation
 *   outside the root.
 *   `reject` maps a violation to the caller's typed domain error (default
 *   plain `Error` mentioning the descriptor). Options:
 *   - `allowRootTarget` (default true): the canonical target may be the
 *     root itself; pass false when the target must be strictly inside
 *     (e.g. host-runtime cache reads, where the root holds no file of its
 *     own).
 *   - `mode` (default `read`): `write` walks the target's parent directory
 *     instead of the target — writes create missing parent directories, so
 *     containment of the parent chain is what constrains a write.
 *
 * Missing components (and file components used as a directory, ENOTDIR)
 * are not violations: the walk verifies the deepest existing ancestor and
 * the lexical tail beneath it, then the caller's own filesystem operation
 * surfaces the absence. `root` must already exist.
 */

export type ContainmentOptions = {
	/** The canonical target may equal the root itself (default true). */
	allowRootTarget?: boolean
	/**
	 * `read` walks the target itself (default); `write` walks its parent
	 * directory instead, because writes create missing parent directories
	 * and the file itself never needs to exist — containment of the parent
	 * chain is what constrains where the bytes land.
	 */
	mode?: 'read' | 'write'
}

function defaultReject(descriptor: string) {
	return new Error(`Path escapes its containing directory: ${descriptor}`)
}

function assertContained(
	canonicalRoot: string,
	resolved: string,
	descriptor: string,
	allowRootTarget: boolean,
	reject: (descriptor: string) => Error,
) {
	if (
		resolved === canonicalRoot
			? !allowRootTarget
			: !resolved.startsWith(`${canonicalRoot}${sep}`)
	)
		throw reject(descriptor)
}

export async function assertRealpathContained(
	root: string,
	path: string,
	descriptor: string,
	reject: (descriptor: string) => Error = defaultReject,
	options: ContainmentOptions = {},
): Promise<void> {
	const allowRootTarget = options.allowRootTarget ?? true
	const canonicalRoot = await realpath(root)
	const segments: string[] = []
	let existing = options.mode === 'write' ? dirname(path) : path
	const redirects = new Set<string>()
	for (;;) {
		try {
			const resolved = await realpath(existing)
			assertContained(
				canonicalRoot,
				resolved,
				descriptor,
				allowRootTarget,
				reject,
			)
			if (segments.length)
				assertContained(
					canonicalRoot,
					join(resolved, ...segments),
					descriptor,
					allowRootTarget,
					reject,
				)
			return
		} catch (error) {
			if (isFsError(error, 'ELOOP'))
				// A symlink loop can never resolve to a real file, so no operation
				// through it can succeed; rejecting it as a containment violation
				// is both correct (the path is unusable) and safe (nothing inside
				// the root can legitimately loop).
				throw reject(descriptor)
			if (!isFsError(error, 'ENOENT', 'ENOTDIR')) throw error
			const link = await danglingSymlinkTarget(existing)
			if (link !== undefined) {
				// The component is a symlink realpath cannot resolve. Its parent
				// chain physically exists (lstat just succeeded through it), so
				// realpath of the parent cannot fail; resolving the target against
				// the canonical parent matches kernel semantics exactly (a relative
				// target climbs from the real directory, not the lexical spelling).
				// The walk continues through the resolution. A resolution that
				// revisits an earlier target is a symlink loop — realpath reports
				// ELOOP only when the loop itself is reached, while a loop entered
				// through a missing descendant surfaces as ENOENT, so the manual
				// resolution must detect it or spin forever. Looping links are dead
				// at the filesystem anyway, so rejecting loses nothing. A target
				// outside the root is rejected; inside the root it is walked like
				// any other path.
				const parent = await realpath(dirname(existing))
				const target = resolve(parent, link)
				if (redirects.has(target)) throw reject(descriptor)
				redirects.add(target)
				assertContained(
					canonicalRoot,
					target,
					descriptor,
					allowRootTarget,
					reject,
				)
				existing = target
				continue
			}
			const parent = dirname(existing)
			if (parent === existing) throw error
			segments.unshift(existing.slice(parent.length + 1))
			existing = parent
		}
	}
}

// The link target of `path` when it is a symlink realpath cannot resolve
// (the target is missing or unreachable); undefined for anything else.
// lstat does not follow the link, so a genuine symlink is distinguishable
// from a missing component.
async function danglingSymlinkTarget(path: string) {
	try {
		const stat = await lstat(path)
		if (!stat.isSymbolicLink()) return undefined
		return await readlink(path)
	} catch (error) {
		if (isFsError(error, 'ENOENT', 'ENOTDIR')) return undefined
		throw error
	}
}

/**
 * Strict lexical validation of a slash-separated relative path: every
 * segment must be non-empty and neither `.` nor `..`, and no segment may
 * contain a backslash, colon or NUL. This is the single convention for
 * project document paths and package/archive entry spellings.
 */
export function isProjectRelativePath(relative: string) {
	return relative
		.split('/')
		.every(
			(part) => part && part !== '.' && part !== '..' && !/[\\:\0]/.test(part),
		)
}

/**
 * Lexical zip-slip test for one archive member name: empty or dot segments
 * (which include absolute paths, since a leading `/` yields an empty first
 * segment), `..` traversal, backslashes, NUL and control characters all
 * escape or confuse any destination the name is joined under. Shared by
 * every archive consumer so exactly one convention exists (F3b).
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
 * Lexical validation of one extraction entry path plus its joined output
 * path under `root`. Rejects absolute paths, drive letters, backslashes
 * and `.`/`..` segments with the caller's typed error (default Error).
 */
export function extractionOutputPath(
	root: string,
	entryPath: string,
	invalid?: (entryPath: string) => Error,
): string {
	if (!isProjectRelativePath(entryPath) || entryPath.startsWith('/'))
		throw (
			invalid?.(entryPath) ?? new Error(`Invalid extraction path: ${entryPath}`)
		)
	return join(root, ...entryPath.split('/'))
}
