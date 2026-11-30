import { readFile, realpath, stat } from 'node:fs/promises'
import { extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { isFsError } from '../fs-error'

const mime = new Map([
	['.webp', 'image/webp'],
	['.png', 'image/png'],
	['.jpg', 'image/jpeg'],
	['.svg', 'image/svg+xml'],
])

function within(root: string, target: string) {
	const child = relative(root, target)
	return (
		child &&
		child !== '..' &&
		!child.startsWith(`..${sep}`) &&
		!isAbsolute(child)
	)
}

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
		const directory = await realpath(root)
		target = await realpath(resolve(directory, name))
		if (!within(directory, target)) return new Response(null, { status: 403 })
	} catch (error) {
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
