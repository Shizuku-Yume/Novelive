import { realpath } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import { isFsError } from '../fs-error'

/**
 * Extraction containment for unpacked share packages, mirroring the
 * realpath-containment semantics of `project/index.ts` (F3): lexical
 * validation rejects absolute paths, drive letters, backslashes and `.`/`..`
 * segments, and the realpath walk catches symlinks inside the destination
 * that would steer writes outside it. Both share import paths extract into
 * directories the caller just generated, so a symlink anywhere inside the
 * root means the host setup was tampered with and the extraction must fail
 * rather than follow the link.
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

function assertContained(root: string, resolved: string, relative: string) {
	if (resolved !== root && !resolved.startsWith(`${root}${sep}`))
		throw new PackageExtractionError(
			'escape',
			`Package extraction path escapes the destination: ${relative}`,
		)
}

// Lexical validation, same rules as `isProjectRelativePath` in project/index.ts.
export function extractionOutputPath(root: string, entryPath: string): string {
	if (
		entryPath
			.split('/')
			.some(
				(part) =>
					!part || part === '.' || part === '..' || /[\\:\0]/.test(part),
			) ||
		entryPath.startsWith('/')
	)
		throw new PackageExtractionError(
			'escape',
			`Invalid package extraction path: ${entryPath}`,
		)
	return join(root, ...entryPath.split('/'))
}

// Resolves symlinks of every existing component of `path` and verifies the
// canonical result stays inside the canonical extraction root. Components
// that do not exist yet cannot be symlinks, so walking stops at the deepest
// existing ancestor and treats the remaining lexical tail as-is.
async function assertContainment(
	root: string,
	path: string,
	relative: string,
): Promise<void> {
	const canonicalRoot = await realpath(root)
	const segments: string[] = []
	let existing = path
	for (;;) {
		try {
			const resolved = await realpath(existing)
			assertContained(canonicalRoot, resolved, relative)
			if (segments.length)
				assertContained(canonicalRoot, join(resolved, ...segments), relative)
			return
		} catch (error) {
			if (!isFsError(error, 'ENOENT')) throw error
			const parent = dirname(existing)
			if (parent === existing) throw error
			segments.unshift(existing.slice(parent.length + 1))
			existing = parent
		}
	}
}

// Writes create missing parent directories, so containment of the parent
// chain is what matters; the file itself never needs to exist. Returns the
// validated output path for the entry.
export async function assertExtractionWriteContained(
	root: string,
	entryPath: string,
): Promise<string> {
	const output = extractionOutputPath(root, entryPath)
	await assertContainment(root, dirname(output), entryPath)
	return output
}
