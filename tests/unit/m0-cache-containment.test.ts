import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import {
	cacheResponse,
	noveliveResourceResponse,
} from '../../packages/creator/src/host-runtime/cache'

let directory: string
let root: string
let outside: string
beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), 'novelive-cache-containment-'))
	root = join(directory, 'cache')
	outside = join(directory, 'outside')
	await mkdir(root)
	await mkdir(outside)
	await writeFile(join(outside, 'secret.png'), 'outside-bytes')
	await writeFile(join(root, 'inside.png'), 'inside-bytes')
})
afterEach(async () => {
	await rm(directory, { recursive: true, force: true })
})

const url = (name: string) => `novelive://cache/${name}`

test('serves a real cache entry inside the root', async () => {
	const response = await cacheResponse(root, url('inside.png'))
	expect(response.status).toBe(200)
	expect(await response.text()).toBe('inside-bytes')
})

test('streams byte ranges only for hashed player music, never attachments', async () => {
	const name = `${'b'.repeat(64)}.ogg`
	await mkdir(join(root, 'player'))
	await mkdir(join(root, 'attachments'))
	for (const directory of ['player', 'attachments', ''])
		await writeFile(join(root, directory, name), '0123456789')
	const request = (path: string, range?: string) =>
		noveliveResourceResponse(
			{ cacheRoot: root, resolveProjectDir: async () => root, range },
			path,
		)
	const path = url(`player/${name}`)
	const response = await request(path, 'bytes=2-5')
	expect(response.status).toBe(206)
	expect(response.headers.get('content-type')).toBe('audio/ogg')
	expect(response.headers.get('content-range')).toBe('bytes 2-5/10')
	expect(await response.text()).toBe('2345')
	expect(await (await request(path, 'bytes=-3')).text()).toBe('789')
	expect((await request(path, 'bytes=10-')).status).toBe(416)
	expect((await request(url(name))).status).toBe(404)
	expect((await request(`novelive://attachment/work/${name}`)).status).toBe(404)
})

test('answers 403 for a symlink that escapes the cache root', async () => {
	await symlink(join(outside, 'secret.png'), join(root, 'escape.png'))
	const response = await cacheResponse(root, url('escape.png'))
	expect(response.status).toBe(403)
})

test('answers 403 for a symlinked directory that escapes the cache root', async () => {
	await symlink(outside, join(root, 'dir'))
	const response = await cacheResponse(root, url('dir/secret.png'))
	expect(response.status).toBe(403)
})

test('answers 403 for a dangling symlink whose target is outside the root', async () => {
	// The target does not exist yet — realpath alone would report a missing
	// entry, but the link must never redirect a later write outside the root.
	await symlink(join(outside, 'not-yet.png'), join(root, 'dangling.png'))
	const response = await cacheResponse(root, url('dangling.png'))
	expect(response.status).toBe(403)
})

test('answers 404 for a missing entry inside the root', async () => {
	const response = await cacheResponse(root, url('missing.png'))
	expect(response.status).toBe(404)
})

test('answers 403 for a symlink loop', async () => {
	await symlink(join(root, 'loop-a.png'), join(root, 'loop-b.png'))
	await symlink(join(root, 'loop-b.png'), join(root, 'loop-a.png'))
	const response = await cacheResponse(root, url('loop-a.png'))
	expect(response.status).toBe(403)
})

test('answers 403 for lexical traversal in the request path', async () => {
	const response = await cacheResponse(
		root,
		`novelive://cache/${encodeURIComponent('../outside/secret.png')}`,
	)
	expect(response.status).toBe(403)
})
