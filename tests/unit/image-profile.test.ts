import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buffer } from 'node:stream/consumers'
import sharp from 'sharp'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import { createConfigStore } from '../../packages/creator/src/config'
import { imageProfile } from '../../packages/creator/src/contract'
import {
	type ImageConfig,
	imageRenderer,
	testImage,
} from '../../packages/creator/src/models/image'
import { createRegistry } from '../../packages/creator/src/registry'
import { registerStyleLibraryCommands } from '../../packages/creator/src/style-library/commands'
import { imageSmokeConfig } from '../fixtures/image-models/smoke-config'
import { createTestCipher } from '../fixtures/test-cipher'

it('recognizes versioned image IDs without opting vision chat models in', () => {
	expect(imageProfile('openai/gpt-image-2.6-sunburst-2026-05-01')).toEqual({
		family: 'openai',
		edges: [1536, 2048, 2560, 2816, 3840],
		resolutions: [],
	})
	expect(imageProfile('doubao-seedream-4-5-251128')?.resolutions).toEqual([
		'2K',
		'4K',
	])
	expect(imageProfile('gemini-3.1-flash-lite-image')).toEqual({
		family: 'gemini',
		edges: [],
		resolutions: [],
	})
	expect(imageProfile('gemini-nano-banana-2.1')?.resolutions).toEqual([
		'1K',
		'2K',
		'4K',
	])
	for (const name of [
		'gpt-4o',
		'gemini-3-pro-preview',
		'gemini-3.1-flash',
		'image-vision',
		'ep-unknown',
	])
		expect(imageProfile(name)).toBeUndefined()
})

let base: ImageConfig
let png: Buffer
const replay = { mode: 'replay' as const, directory: '' }
const requests: Array<{
	path: string | undefined
	size: string
	quality?: string
	refs: number
}> = []
const server = createServer(async (req, res) => {
	const body = new Response(await buffer(req), {
		headers: { 'content-type': req.headers['content-type'] ?? '' },
	})
	if (req.url === '/v1/images/edits') {
		const form = await body.formData()
		requests.push({
			path: req.url,
			size: String(form.get('size')),
			quality: form.get('quality')?.toString(),
			refs: [...form.values()].filter((v) => typeof v !== 'string').length,
		})
	} else {
		const { size, quality, image } = await body.json()
		requests.push({ path: req.url, size, quality, refs: image?.length ?? 0 })
	}
	res
		.writeHead(200, { 'content-type': 'application/json' })
		.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }))
})

beforeAll(async () => {
	replay.directory = await mkdtemp(join(tmpdir(), 'novelive-image-profiles-'))
	png = await sharp({
		create: { width: 32, height: 32, channels: 4, background: 'transparent' },
	})
		.png()
		.toBuffer()
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')
	const address = server.address()
	if (!address || typeof address === 'string')
		throw new Error('Expected TCP address')
	base = imageSmokeConfig(`http://127.0.0.1:${address.port}`, 'synthetic-key')
})
beforeEach(() => {
	requests.length = 0
})
afterAll(async () => {
	await server[Symbol.asyncDispose]()
	await rm(replay.directory, { recursive: true, force: true })
})

it.each([
	['gpt-image-1-mini', undefined, '1536x1024', '1024x1536', 16],
	['gpt-image-2.6-sunburst', undefined, '3840x2160', '2336x3520', 16],
	['doubao-seedream-4-0-250828', '1K', '1280x720', '832x1248', 14],
	['seedream-4.5', '4K', '5504x3040', '3328x4992', 14],
	['seedream-5-0-lite-260128', '3K', '4096x2304', '2496x3744', 14],
	['seedream-5-0-flash', '1.5K', '2048x1152', '1248x1872', 10],
	['seedream-5.0-pro', '2K', '2816x1584', '1664x2496', 10],
	['seedream-5.5', '1.5K', '2048x1152', '1248x1872', 10],
	[
		'google/gemini-2.5-flash-image-preview',
		undefined,
		'1344x768',
		'832x1248',
		3,
	],
	['nano-banana-2', '512px', '688x384', '424x632', 14],
	['gemini-3-pro-image-preview', '4K', '5504x3072', '3392x5056', 14],
	['nano-banana-2.1', '2K', '2752x1536', '1696x2528', 14],
	['gemini-nano-banana-3', '8K', '10880x6120', '6656x9984', 14],
] as const)(
	'sends scene and sprite sizes for %s',
	async (model, resolution, scene, sprite, refs) => {
		const render = imageRenderer(
			{ ...base, model, resolution, nativeMaxEdge: 3840 },
			{ replay },
		)
		const quality = model.startsWith('gpt') ? 'high' : undefined
		const generate = '/v1/images/generations'
		const edit = model.includes('seedream') ? generate : '/v1/images/edits'
		expect(
			await render('scene', [], { width: 1920, height: 1080 }, false),
		).toEqual({ bytes: png })
		expect(
			await render(
				'sprite',
				Array(17).fill(png),
				{ width: 1024, height: 1440 },
				true,
			),
		).toEqual({ bytes: png })
		expect(requests).toEqual([
			{ path: generate, size: scene, refs: 0, quality },
			{ path: edit, size: sprite, refs, quality },
		])
	},
)

it('keeps an explicit OpenAI relay on multipart edits at the selected tier', async () => {
	const render = imageRenderer(
		{ ...base, model: 'seedream-4-5', family: 'openai', resolution: '4K' },
		{ replay },
	)
	await render('edit', [png], { width: 1536, height: 864 }, false)
	expect(requests).toEqual([
		{ path: '/v1/images/edits', size: '5504x3040', quality: 'high', refs: 1 },
	])
})

it('probes generation, transparency and editing at the selected resolution', async () => {
	const results = await testImage(
		{ ...base, model: 'gemini-3.1-flash-image-preview', resolution: '512px' },
		{ cacheDir: replay.directory, replay },
	)
	expect(Object.values(results).every((result) => result.ok)).toBe(true)
	expect(requests.map((r) => r.size)).toEqual(['688x384', '688x384', '688x384'])
})

it('uses the model default for a portrait style trial through the command registry', async () => {
	const config = createConfigStore(replay.directory, createTestCipher(), true)
	await config.update({
		models: {
			image: {
				baseUrl: base.baseUrl,
				apiKey: base.apiKey,
				model: 'seedream-5-5',
				family: 'seedream',
			},
		},
	})
	const registry = createRegistry()
	registerStyleLibraryCommands(registry, {
		dataDir: replay.directory,
		config,
		publish: () => {},
		strictReplayOptions: () => replay,
	})
	const signal = new AbortController().signal
	const { id } = (await registry.run(
		'styleLibrary.create',
		{ name: '试画' },
		signal,
	)) as { id: string }
	await registry.run(
		'styleLibrary.drawTrial',
		{ styleId: id, assetType: 'sprite', prompt: '蓝色机器人' },
		signal,
	)
	expect(requests).toMatchObject([
		{ path: '/v1/images/generations', size: '1664x2496' },
	])
})
