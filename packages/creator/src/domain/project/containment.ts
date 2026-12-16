import { lstat, readlink, realpath } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { DomainProjectError, isFsError } from './errors'

export function isProjectRelativePath(relative: string): boolean {
	if (!relative) return false
	return relative
		.split('/')
		.every(
			(part) =>
				part.length > 0 &&
				part !== '.' &&
				part !== '..' &&
				!/[\\:\0]/.test(part),
		)
}

function escapeViolation(relative: string): DomainProjectError {
	return new DomainProjectError(
		'path_escape',
		`Project path escapes the project directory: ${relative}`,
		relative,
	)
}

function assertContained(
	canonicalRoot: string,
	resolved: string,
	relative: string,
	allowRootTarget: boolean,
): void {
	const inside =
		resolved === canonicalRoot
			? allowRootTarget
			: resolved.startsWith(`${canonicalRoot}${sep}`)
	if (!inside) {
		throw escapeViolation(relative)
	}
}

async function danglingSymlinkTarget(
	path: string,
): Promise<string | undefined> {
	try {
		const info = await lstat(path)
		if (!info.isSymbolicLink()) return undefined
		return await readlink(path)
	} catch (error) {
		if (isFsError(error, 'ENOENT', 'ENOTDIR')) return undefined
		throw error
	}
}

async function assertWalkContained(
	canonicalRoot: string,
	targetPath: string,
	relative: string,
	allowRootTarget: boolean,
): Promise<void> {
	const segments: string[] = []
	let existing = targetPath
	const redirects = new Set<string>()

	for (;;) {
		try {
			const resolved = await realpath(existing)
			assertContained(
				canonicalRoot,
				resolved,
				relative,
				allowRootTarget || segments.length > 0,
			)
			if (segments.length > 0) {
				assertContained(
					canonicalRoot,
					join(resolved, ...segments),
					relative,
					allowRootTarget,
				)
			}
			return
		} catch (error) {
			if (isFsError(error, 'ELOOP')) {
				throw escapeViolation(relative)
			}
			if (!isFsError(error, 'ENOENT', 'ENOTDIR')) {
				throw error
			}
			const link = await danglingSymlinkTarget(existing)
			if (link !== undefined) {
				const parent = await realpath(dirname(existing))
				const target = resolve(parent, link)
				if (redirects.has(target)) {
					throw escapeViolation(relative)
				}
				redirects.add(target)
				assertContained(canonicalRoot, target, relative, allowRootTarget)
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

export async function assertProjectPathContained(
	root: string,
	relative: string,
	mode: 'read' | 'write',
): Promise<string> {
	if (!isProjectRelativePath(relative)) {
		throw escapeViolation(relative)
	}
	const canonicalRoot = await realpath(root)
	const targetPath = join(canonicalRoot, ...relative.split('/'))
	if (mode === 'write') {
		await assertWalkContained(
			canonicalRoot,
			dirname(targetPath),
			relative,
			true,
		)
		const leafLink = await danglingSymlinkTarget(targetPath)
		if (leafLink !== undefined) {
			await assertWalkContained(canonicalRoot, targetPath, relative, false)
		}
	} else {
		await assertWalkContained(canonicalRoot, targetPath, relative, false)
	}
	return targetPath
}
