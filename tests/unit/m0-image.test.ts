import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import OpenAI from 'openai'
import sharp from 'sharp'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cacheResponse } from '../../packages/creator/src/host-runtime/cache'
import {
	hasTransparency,
	type ImageConfig,
	imageCapabilities,
	imageError,
	imageSize,
	resolveImageCapabilities,
	testImage,
} from '../../packages/creator/src/models/image'
import { imageDownloadUpstream } from '../../packages/creator/src/models/image/download'
import { createReplayFetch } from '../../packages/creator/src/replay'

it('rejects non-web image destinations and checks redirects outside the configured origin', async () => {
	const upstream = vi.fn(
		async () =>
			new Response(null, {
				status: 302,
				headers: { location: 'http://[::ffff:127.0.0.1]/' },
			}),
	)
	const download = imageDownloadUpstream('http://127.0.0.1:8123/v1', upstream)
	await expect(download('file:///image.png')).rejects.toThrow(
		'Invalid image download URL',
	)
	await expect(download('http://127.0.0.1:8123/image.png')).rejects.toThrow(
		'requires a public address',
	)
	expect(upstream).toHaveBeenCalledTimes(1)
	expect(upstream).toHaveBeenCalledWith(
		new URL('http://127.0.0.1:8123/image.png'),
		expect.objectContaining({
			redirect: 'manual',
			dispatcher: undefined,
		}),
	)
})

it('refuses image hostnames whose DNS answers are private', async () => {
	const download = imageDownloadUpstream(base.baseUrl)
	await expect(download('http://localhost/image.png')).rejects.toMatchObject({
		cause: { message: 'Image download requires a public address' },
	})
})

it('permits image downloads from the configured private origin’s own network', async () => {
	// Regression: a relay on a non-public address serves images from a CDN on the
	// same non-public /16 — the guard must not brick those downloads.
	const png = await sharp({
		create: { width: 1, height: 1, channels: 3, background: 'blue' },
	})
		.png()
		.toBuffer()
	const server = createServer((_request, response) => {
		response.writeHead(200, { 'content-type': 'image/png' }).end(png)
	})
	server.listen(0, '127.0.0.1')
	try {
		await once(server, 'listening')
		const address = server.address()
		if (!address || typeof address === 'string')
			throw new Error('Expected TCP address')
		// A *different* loopback port counts as an external same-network CDN host.
		const cdn = `http://127.0.0.1:${address.port}`
		const bytes = await imageDownloadUpstream('http://127.0.0.1:1/v1')(
			`${cdn}/image.png`,
		)
		expect(bytes.ok).toBe(true)
		expect(Buffer.from(await bytes.arrayBuffer())).toEqual(png)
	} finally {
		await new Promise<void>((resolve, reject) =>
			server.close((error) => (error ? reject(error) : resolve())),
		)
	}
})

it('still refuses image downloads from a foreign private network', async () => {
	// 10.x.x.x shares no /16 with a 127.x.x.x base — must stay blocked offline.
	await expect(
		imageDownloadUpstream('http://127.0.0.1:1/v1')('http://10.9.9.9/image.png'),
	).rejects.toThrow('requires a public address')
})

it('still refuses link-local and metadata ranges even on a same-network base', async () => {
	// A non-public base must never pull cloud-metadata / link-local ranges into
	// the same-network allowance — these stay blocked unconditionally.
	for (const host of [
		'http://169.254.169.254/latest/meta-data/image.png',
		'http://[fe80::1]/image.png',
		'http://[fd00:ec2::254]/image.png',
	])
		await expect(
			imageDownloadUpstream('http://169.254.10.10/v1')(host),
		).rejects.toThrow('requires a public address')
})

it('forwards a custom download dispatcher through the record-mode replay path', async () => {
	// new Request(input, init) inside replayFetch drops init.dispatcher; the
	// record path must forward it so the same-network Agent reaches the wire.
	const directory = await mkdtemp(join(tmpdir(), 'novelive-image-'))
	dirs.push(directory)
	const dispatcher = { marker: 'same-network-agent' }
	let seen: unknown
	const upstream: typeof fetch = async (_input, init) => {
		seen = (init as { dispatcher?: unknown } | undefined)?.dispatcher
		return new Response('ok')
	}
	const record = createReplayFetch({
		directory,
		mode: 'record',
		fetch: upstream,
	})
	const request = new Request('https://relay.invalid/image.png')
	// fetch has no typed dispatcher field; pass it the same way the download
	// upstream does (undici extension on RequestInit).
	await record(request, { dispatcher } as RequestInit)
	expect(seen).toBe(dispatcher)
})

it('forwards cancellation from the replay layer’s Request to image downloads', async () => {
	const caller = new AbortController()
	const request = new Request('https://relay.invalid/image.png', {
		signal: caller.signal,
	})
	const upstream: typeof fetch = async (_input, options) => {
		expect(options?.signal).toBe(request.signal)
		caller.abort()
		options?.signal?.throwIfAborted()
		return new Response()
	}
	await expect(
		imageDownloadUpstream(base.baseUrl, upstream)(request),
	).rejects.toMatchObject({
		name: 'AbortError',
	})
})

it('downloads and records image bytes through a same-origin HTTP redirect', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'novelive-image-'))
	dirs.push(directory)
	const png = await sharp({
		create: { width: 1, height: 1, channels: 3, background: 'blue' },
	})
		.png()
		.toBuffer()
	const paths: (string | undefined)[] = []
	const server = createServer((request, response) => {
		paths.push(request.url)
		if (request.url === '/start') {
			response.writeHead(302, { location: '/image.png' }).end()
		} else if (request.url === '/image.png') {
			response.writeHead(200, { 'content-type': 'image/png' }).end(png)
		} else response.writeHead(404).end()
	})
	server.listen(0, '127.0.0.1')
	try {
		await once(server, 'listening')
		const address = server.address()
		if (!address || typeof address === 'string')
			throw new Error('Expected TCP address')
		const origin = `http://127.0.0.1:${address.port}`
		const record = createReplayFetch({
			directory,
			mode: 'record',
			fetch: imageDownloadUpstream(`${origin}/v1`),
		})
		const recorded = await record(`${origin}/start`)
		expect(recorded.ok).toBe(true)
		expect(Buffer.from(await recorded.arrayBuffer())).toEqual(png)
		const upstream = vi.fn<typeof fetch>()
		const replay = createReplayFetch({
			directory,
			mode: 'strict',
			fetch: upstream,
		})
		const replayed = await replay(`${origin}/start`)
		expect(Buffer.from(await replayed.arrayBuffer())).toEqual(png)
		expect(upstream).not.toHaveBeenCalled()
		expect(paths).toEqual(['/start', '/image.png'])
	} finally {
		await new Promise<void>((resolve, reject) =>
			server.close((error) => (error ? reject(error) : resolve())),
		)
	}
})

const directory = 'tests/fixtures/image-models'
const dirs: string[] = []
afterEach(async () => {
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
	await Promise.all(
		dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
	)
})
const base: ImageConfig = {
	baseUrl: 'https://relay.invalid/v1',
	apiKey: 'synthetic-key',
	model: '',
	concurrency: 8,
	retries: 3,
	quality: 'high',
	nativeMaxEdge: 1536,
	postProcess: 'single',
	upscaleTier: 'anime',
}

it('reports malformed configured URLs for all image capabilities', async () => {
	const cacheDir = await mkdtemp(join(tmpdir(), 'novelive-image-'))
	dirs.push(cacheDir)
	const fetch = vi.fn()
	const results = await testImage(
		{ ...base, baseUrl: 'not a URL', model: 'test-image' },
		{ cacheDir, replay: { fetch } },
	)
	const invalid = { ok: false, error: { code: 'invalid_config' } }
	expect(results).toMatchObject({
		generate: invalid,
		transparent: invalid,
		edit: invalid,
	})
	expect(fetch).not.toHaveBeenCalled()
})

async function probe(scenario: string, seedream = false, signal?: AbortSignal) {
	const cacheDir = await mkdtemp(join(tmpdir(), 'novelive-image-'))
	dirs.push(cacheDir)
	const network = vi.fn(() => {
		throw new Error('Real network forbidden')
	})
	vi.stubGlobal('fetch', network)
	const results = await testImage(
		{
			...base,
			baseUrl: seedream ? 'https://ark.cn-beijing.volces.com/v1' : base.baseUrl,
			family: seedream ? 'seedream' : 'openai',
			model:
				scenario === 'endpoint'
					? 'ep-synthetic-endpoint'
					: `${seedream || scenario === 'relay' ? 'seedream-5.5' : 'gpt-image'}-synthetic-${scenario}`,
		},
		{ cacheDir, signal, replay: { mode: 'strict', directory } },
	)
	expect(network).not.toHaveBeenCalled()
	return { results, cacheDir }
}

describe('native sizes', () => {
	for (const family of ['openai', 'seedream'] as const) {
		for (const tier of [1536, 2048, 2560, 2816, 3840] as const) {
			for (const portrait of [false, true])
				it(`${family} ${tier} portrait=${portrait}`, () => {
					const caps = imageCapabilities(family)
					const { width, height } = imageSize(caps, tier, portrait)
					expect(width % 16).toBe(0)
					expect(height % 16).toBe(0)
					const pixels = width * height
					expect(pixels).toBeLessThanOrEqual(caps.maxPixels)
					expect(pixels).toBeGreaterThanOrEqual(caps.minPixels)
					expect(width / height).toBeCloseTo(portrait ? 2 / 3 : 16 / 9, 1)
					// The long edge stays within the tier unless the family pixel
					// floor forces a lift above it (seedream's high minimum at small
					// tiers); when a lift occurs the pixels assertions above govern.
					if (family === 'openai')
						expect(Math.max(width, height)).toBeLessThanOrEqual(tier)
				})
		}
	}
	it('resolves capabilities from the explicitly declared family', () => {
		expect(imageCapabilities('openai')).toMatchObject({
			family: 'openai',
			referenceLimit: 16,
			minPixels: 0,
		})
		expect(imageCapabilities('seedream')).toMatchObject({
			family: 'seedream',
			referenceLimit: 10,
			minPixels: 3686400,
			maxPixels: 4624220,
		})
	})
	it('uses the declared default family when the connection pins none', () => {
		expect(resolveImageCapabilities(undefined).family).toBe('openai')
		expect(resolveImageCapabilities('seedream').family).toBe('seedream')
	})
	it('known tier examples', () => {
		expect(imageSize(imageCapabilities('openai'), 1536)).toEqual({
			width: 1536,
			height: 864,
		})
		expect(imageSize(imageCapabilities('openai'), 1536, true)).toEqual({
			width: 1024,
			height: 1536,
		})
		expect(imageSize(imageCapabilities('openai'), 3840)).toEqual({
			width: 3840,
			height: 2160,
		})
		// Seedream's high pixel floor lifts the 1536 tier up to the minimum.
		expect(imageSize(imageCapabilities('seedream'), 1536)).toEqual({
			width: 2560,
			height: 1440,
		})
	})
})

it('uses OpenAI multipart edits for Seedream-named models on a relay', async () => {
	const { results } = await probe('relay')
	expect(Object.values(results).every((result) => result.ok)).toBe(true)
})

it('requests one image for each OpenAI-compatible connection test capability', async () => {
	const cacheDir = await mkdtemp(join(tmpdir(), 'novelive-image-'))
	dirs.push(cacheDir)
	const png = await sharp({
		create: {
			width: 32,
			height: 32,
			channels: 4,
			background: { r: 0, g: 0, b: 0, alpha: 0 },
		},
	})
		.png()
		.toBuffer()
	const requests: Array<{ path: string; n: unknown }> = []
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init)
		const path = new URL(request.url).pathname
		const n =
			path === '/v1/images/edits'
				? (await request.formData()).get('n')
				: (await request.json()).n
		requests.push({ path, n })
		return Response.json({ data: [{ b64_json: png.toString('base64') }] })
	}
	const results = await testImage(
		{ ...base, model: 'gpt-image-synthetic' },
		{ cacheDir, replay: { mode: 'replay', directory: cacheDir, fetch } },
	)
	expect(Object.values(results).every((result) => result.ok)).toBe(true)
	expect(requests).toEqual([
		{ path: '/v1/images/generations', n: 1 },
		{ path: '/v1/images/generations', n: 1 },
		{ path: '/v1/images/edits', n: '1' },
	])
})

it('bounds URL downloads to 90 seconds and maps timeout to network', async () => {
	const timeout = vi
		.spyOn(AbortSignal, 'timeout')
		.mockImplementation(() =>
			AbortSignal.abort(new DOMException('Deadline', 'TimeoutError')),
		)
	const { results } = await probe('url')
	for (const result of Object.values(results))
		expect(result).toMatchObject({ ok: false, error: { code: 'network' } })
	expect(timeout).toHaveBeenCalledWith(90000)
})
it('preserves caller cancellation during URL downloads', async () => {
	const caller = new AbortController()
	vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
		caller.abort()
		return new AbortController().signal
	})
	const { results } = await probe('url', false, caller.signal)
	for (const result of Object.values(results))
		expect(result).toMatchObject({ ok: false, error: { code: 'cancelled' } })
})
it('uses intersected size range for opaque Ark endpoint ids', async () => {
	const { results } = await probe('endpoint', true)
	expect(Object.values(results).every((result) => result.ok)).toBe(true)
})

it.each([
	['item-unsupported', 'unsupported'],
	['item-sensitive', 'moderation'],
	['item-risk', 'moderation'],
	['item-rate-limit', 'network'],
	['item-overloaded', 'network'],
] as const)(
	'classifies Seedream per-item error %s as %s',
	async (scenario, code) => {
		const { results } = await probe(scenario, true)
		for (const result of Object.values(results))
			expect(result).toMatchObject({ ok: false, error: { code } })
	},
)

for (const seedream of [false, true])
	describe(seedream ? 'Seedream' : 'OpenAI', () => {
		it('three independent capabilities and protocol-readable images + thumbnails (synthetic)', async () => {
			const { results, cacheDir } = await probe('alpha', seedream)
			for (const result of Object.values(results)) {
				expect(result.ok).toBe(true)
				if (!result.ok) throw new Error(JSON.stringify(result))
				for (const path of [result.path, result.thumbnail]) {
					const response = await cacheResponse(
						cacheDir,
						`novelive://cache/${path}`,
					)
					expect(response.status).toBe(200)
					expect(
						(await sharp(Buffer.from(await response.arrayBuffer())).metadata())
							.width,
					).toBeGreaterThan(0)
				}
			}
		})
		it.each([
			['opaque', 'transparent', 'unsupported'],
			['edit404', 'edit', 'unsupported'],
			['size400', 'generate', 'unsupported'],
			['unsupported', 'transparent', 'unsupported'],
			['moderation', 'generate', 'moderation'],
			['auth', 'generate', 'auth'],
			['network', 'generate', 'network'],
			['empty', 'generate', 'internal'],
			['bad-image', 'generate', 'internal'],
			['url-error', 'generate', 'network'],
		] as const)('%s → %s %s', async (scenario, capability, code) => {
			const { results } = await probe(scenario, seedream)
			const result = results[capability]
			expect(result).toMatchObject({ ok: false, error: { code } })
			if (code === 'unsupported' && !result.ok)
				expect(result.error.message).toMatch(/透明底|图片编辑|文生图/)
			if (scenario === 'size400') expect(results.edit.ok).toBe(true)
		})
		it('normalizes downloaded URL images through replay too', async () => {
			const { results } = await probe('url', seedream)
			expect(Object.values(results).every((result) => result.ok)).toBe(true)
		})
	})

it('alpha threshold requires fully transparent pixels, including exact 0.5%', async () => {
	for (const [count, alpha, expected] of [
		[2, 0, true],
		[1, 0, false],
		[400, 1, false],
	] as const) {
		const pixels = Buffer.alloc(20 * 20 * 4, 255)
		for (let i = 0; i < count; i++) pixels[i * 4 + 3] = alpha
		const png = await sharp(pixels, {
			raw: { width: 20, height: 20, channels: 4 },
		})
			.png()
			.toBuffer()
		expect(await hasTransparency(png)).toBe(expected)
	}
})
it('missing configuration and cancellation never issue a request', async () => {
	const fetch = vi.fn(() => {
		throw new Error('Unexpected network')
	})
	vi.stubGlobal('fetch', fetch)
	const empty = await testImage(base, { cacheDir: 'unused' })
	expect(empty.generate).toMatchObject({
		ok: false,
		error: { code: 'invalid_config' },
	})
	const cancelled = await testImage(
		{ ...base, model: 'synthetic' },
		{ cacheDir: 'unused', signal: AbortSignal.abort() },
	)
	for (const result of Object.values(cancelled))
		expect(result).toMatchObject({ ok: false, error: { code: 'cancelled' } })
	expect(fetch).not.toHaveBeenCalled()
})
it('error precedence, connection errors and safe messages', () => {
	expect(
		imageError(
			new OpenAI.APIConnectionError({ message: 'private relay' }),
			'edit',
		).code,
	).toBe('network')
	const error = new OpenAI.APIError(
		404,
		{ code: 'model_not_found' },
		'private relay',
		new Headers(),
	)
	expect(imageError(error, 'edit').code).toBe('not_found')
	expect(imageError(error, 'edit').message).not.toContain('private relay')
})
