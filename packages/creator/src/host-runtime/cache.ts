import { readFile, stat } from 'node:fs/promises'
import { extname, isAbsolute, join, resolve } from 'node:path'
import { assertRealpathContained } from '../containment'
import { isFsError } from '../fs-error'

const mime = new Map([
	['.webp', 'image/webp'],
	['.png', 'image/png'],
	['.jpg', 'image/jpeg'],
	['.jpeg', 'image/jpeg'],
	['.gif', 'image/gif'],
	['.svg', 'image/svg+xml'],
])
// The protocol boundary type for a containment violation: the caller never
// sees this error — it is caught below and answered with a visible 403.
class EscapesCacheRoot extends Error {}

export async function cacheResponse(root: string, url: string) {
	// Protocol boundary: a missing cache entry is a visible 404, a traversal
	// attempt a visible 403. Filesystem failures other than ENOENT (unreadable
	// cache directory, I/O errors) propagate to the protocol handler instead
	// of masquerading as a missing file.
	const request = new URL(url)
	if (request.hostname !== 'cache') return new Response(null, { status: 404 })
	const name = decodeURIComponent(request.pathname.slice(1))
	if (
		name.includes('\\') ||
		name.includes('\0') ||
		isAbsolute(name) ||
		name.split('/').includes('..')
	)
		return new Response(null, { status: 403 })
	let target: string
	try {
		target = resolve(root, name)
		// Read semantics: the entry itself is walked, so symlinks — including
		// dangling ones and loops — cannot escape the cache root even when the
		// target file does not exist yet. A missing entry is a visible 404, a
		// containment violation a visible 403. The default root-target
		// tolerance is safe here: the lexical check above rejects empty and
		// `.` segments, so `name` always carries at least one segment below
		// the root and the canonical target can never be the root itself —
		// the tolerance only decides whether a *missing* entry's deepest
		// existing ancestor may be the root, which is exactly the 404 case.
		await assertRealpathContained(
			root,
			target,
			name,
			() => new EscapesCacheRoot(),
		)
	} catch (error) {
		if (error instanceof EscapesCacheRoot)
			return new Response(null, { status: 403 })
		if (isFsError(error, 'ENOENT', 'ENOTDIR'))
			return new Response(null, { status: 404 })
		throw error
	}
	const type = mime.get(extname(target).toLowerCase())
	if (!type) return new Response(null, { status: 404 })
	let bytes: Buffer<ArrayBuffer>
	try {
		if (!(await stat(target)).isFile())
			return new Response(null, { status: 404 })
		bytes = await readFile(target)
	} catch (error) {
		if (isFsError(error, 'ENOENT', 'ENOTDIR'))
			return new Response(null, { status: 404 })
		throw error
	}
	return new Response(bytes, {
		headers: {
			'content-type': type,
			'x-content-type-options': 'nosniff',
			'content-security-policy': "default-src 'none'",
		},
	})
}

function isValidAttachmentWorkId(workId: string): boolean {
	return (
		workId.length > 0 &&
		workId !== '.' &&
		workId !== '..' &&
		!workId.includes('/') &&
		!workId.includes('\\') &&
		!workId.includes('\0')
	)
}

async function serveContainedImage(
	root: string,
	relPath: string,
): Promise<Response> {
	if (
		!relPath ||
		relPath.includes('\\') ||
		relPath.includes('\0') ||
		isAbsolute(relPath) ||
		relPath.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
	) {
		return new Response(null, { status: 403 })
	}

	let target: string
	try {
		target = resolve(root, relPath)
		await assertRealpathContained(
			root,
			target,
			relPath,
			() => new EscapesCacheRoot(),
		)
	} catch (error) {
		if (error instanceof EscapesCacheRoot)
			return new Response(null, { status: 403 })
		if (isFsError(error, 'ENOENT', 'ENOTDIR'))
			return new Response(null, { status: 404 })
		throw error
	}

	const type = mime.get(extname(target).toLowerCase())
	if (!type) return new Response(null, { status: 404 })

	let bytes: Buffer<ArrayBuffer>
	try {
		if (!(await stat(target)).isFile())
			return new Response(null, { status: 404 })
		bytes = await readFile(target)
	} catch (error) {
		if (isFsError(error, 'ENOENT', 'ENOTDIR'))
			return new Response(null, { status: 404 })
		throw error
	}

	return new Response(bytes, {
		headers: {
			'content-type': type,
			'x-content-type-options': 'nosniff',
			'content-security-policy': "default-src 'none'",
		},
	})
}

export async function attachmentResponse(
	resolveProjectDir: (workId: string) => Promise<string | null>,
	url: string,
): Promise<Response> {
	const request = new URL(url)
	if (request.hostname !== 'attachment') {
		return new Response(null, { status: 404 })
	}
	const rawSegments = request.pathname.slice(1).split('/')
	if (rawSegments.length < 2) {
		return new Response(null, { status: 403 })
	}
	let workId: string
	let relSegments: string[]
	try {
		workId = decodeURIComponent(rawSegments[0] ?? '')
		relSegments = rawSegments.slice(1).map((seg) => decodeURIComponent(seg))
	} catch {
		return new Response(null, { status: 403 })
	}
	if (!isValidAttachmentWorkId(workId)) {
		return new Response(null, { status: 403 })
	}
	const relPath = relSegments.join('/')
	if (
		!relPath ||
		relSegments.some(
			(seg) =>
				!seg ||
				seg === '.' ||
				seg === '..' ||
				seg.includes('/') ||
				seg.includes('\\') ||
				seg.includes('\0'),
		)
	) {
		return new Response(null, { status: 403 })
	}
	const projectDir = await resolveProjectDir(workId)
	if (!projectDir) {
		return new Response(null, { status: 404 })
	}
	const attachmentsRoot = join(projectDir, 'attachments')
	try {
		await assertRealpathContained(
			projectDir,
			attachmentsRoot,
			'attachments',
			() => new EscapesCacheRoot(),
		)
	} catch (error) {
		if (error instanceof EscapesCacheRoot)
			return new Response(null, { status: 403 })
		if (isFsError(error, 'ENOENT', 'ENOTDIR'))
			return new Response(null, { status: 404 })
		throw error
	}
	return serveContainedImage(attachmentsRoot, relPath)
}

export async function noveliveResourceResponse(
	options: {
		cacheRoot: string
		resolveProjectDir: (workId: string) => Promise<string | null>
	},
	url: string,
): Promise<Response> {
	const request = new URL(url)
	if (request.hostname === 'cache') {
		return cacheResponse(options.cacheRoot, url)
	}
	if (request.hostname === 'attachment') {
		return attachmentResponse(options.resolveProjectDir, url)
	}
	return new Response(null, { status: 404 })
}
