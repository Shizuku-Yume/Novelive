import { readFile, stat } from 'node:fs/promises'
import { extname, isAbsolute, resolve } from 'node:path'
import { assertRealpathContained } from '../containment'
import { isFsError } from '../fs-error'

const mime = new Map([
	['.webp', 'image/webp'],
	['.png', 'image/png'],
	['.jpg', 'image/jpeg'],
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
