import { createReadStream } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { isFsError } from '../../../packages/creator/src/fs-error'

const mime = new Map([
	['.webp', 'image/webp'],
	['.png', 'image/png'],
	['.jpg', 'image/jpeg'],
	['.svg', 'image/svg+xml'],
])

export async function serveResource(
	root: string,
	request: IncomingMessage,
	response: ServerResponse,
) {
	response.setHeader('cross-origin-resource-policy', 'same-site')
	response.setHeader('x-content-type-options', 'nosniff')
	response.setHeader('content-security-policy', "default-src 'none'")
	if (request.method !== 'GET' && request.method !== 'HEAD') {
		response.writeHead(405).end()
		return
	}
	const notFound = () => {
		response.writeHead(404).end()
	}
	const path = request.url?.split('?')[0]
	if (!path?.startsWith('/cache/')) {
		notFound()
		return
	}
	let name: string
	try {
		name = decodeURIComponent(path.slice('/cache/'.length))
	} catch (error) {
		// A malformed percent-encoding is one expected client input error,
		// answered 404 at this HTTP boundary; anything else propagates.
		if (error instanceof URIError) {
			notFound()
			return
		}
		throw error
	}
	if (
		name.includes('\\') ||
		name.includes('\0') ||
		name.split('/').includes('..') ||
		isAbsolute(name)
	) {
		notFound()
		return
	}
	const base = await realpath(root)
	const candidate = resolve(base, name)
	const type = mime.get(extname(candidate).toLowerCase())
	if (!type) {
		notFound()
		return
	}
	let target: string
	try {
		target = await realpath(candidate)
	} catch (error) {
		// No such cache entry (or a dangling symlink) is the expected 404
		// case at this HTTP boundary; other filesystem errors propagate.
		if (isFsError(error, 'ENOENT')) {
			notFound()
			return
		}
		throw error
	}
	const rel = relative(base, target)
	if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
		notFound()
		return
	}
	const entry = await stat(target)
	if (!entry.isFile()) {
		notFound()
		return
	}
	response.writeHead(200, {
		'content-type': type,
		'content-length': entry.size,
	})
	if (request.method === 'HEAD') response.end()
	else
		createReadStream(target)
			.on('error', () => response.destroy())
			.pipe(response)
}
