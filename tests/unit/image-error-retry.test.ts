import sharp from 'sharp'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ImageConfig } from '../../packages/creator/src/models/image'
import { imageRenderer } from '../../packages/creator/src/pipeline/art/models'

// 本文件的上游全部是注入的 fetch——既不回放（NL_REPLAY 环境在门模式
// 下是 strict，缺盒带会在注入 fetch 之前抛出；m1b-spend 同款起手式）
// 也不录制落盘。回放壳按注入件透传，两侧端点（edit 的抖动重试、
// generation 的不重试）都只认注入的上游。
beforeEach(() => {
	vi.stubEnv('NL_REPLAY', '')
})
afterEach(() => {
	vi.restoreAllMocks()
	vi.unstubAllEnvs()
	vi.unstubAllGlobals()
})

const base: ImageConfig = {
	baseUrl: 'https://relay.invalid/v1',
	apiKey: 'synthetic-key',
	model: 'gpt-image-2.6-sunburst',
	concurrency: 8,
	retries: 3,
	quality: 'high',
	nativeMaxEdge: 1536,
	postProcess: 'single',
	upscaleTier: 'anime',
}

const size = { width: 1536, height: 864 }
const refs = [Buffer.from('reference')]

function invalidParameter400() {
	return Response.json(
		{
			error: {
				code: 'InvalidParameter.UnsupportedParameter',
				message: "Invalid parameter: size '1536x864' is not supported",
				param: 'size',
				type: 'invalid_request_error',
			},
		},
		{ status: 400 },
	)
}

async function editHarness(
	respond: (dispatch: number, request: Request) => Response | Promise<Response>,
) {
	let dispatches = 0
	const upstream = vi.fn(
		async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init)
			if (!request.url.endsWith('/images/edits'))
				throw new Error(`Unexpected request: ${request.url}`)
			dispatches++
			// 多部分表单体必须在这里排空，模拟真实端点消费请求。
			await request.arrayBuffer().catch(() => undefined)
			return respond(dispatches, request)
		},
	) as unknown as typeof fetch & ReturnType<typeof vi.fn>
	vi.stubGlobal('fetch', upstream)
	// 注入件经 replay.fetch 透传（beforeEach 已关停 NL_REPLAY 回放/录制）。
	const render = imageRenderer(
		{ ...base, family: 'openai' },
		{ replay: { fetch: upstream } },
	)
	return {
		dispatches: () => dispatches,
		render: () => render('把圆球改成红色。', refs, size, false),
		upstream,
	}
}

it('retries a transient 400 InvalidParameter edit refusal instead of ending unsupported at once', async () => {
	const png = await sharp({
		create: { width: 8, height: 8, channels: 3, background: '#334455' },
	})
		.png()
		.toBuffer()
	const harness = await editHarness((dispatch) =>
		dispatch === 1
			? invalidParameter400()
			: Response.json({
					data: [{ b64_json: png.toString('base64') }],
					usage: { total_tokens: 7000 },
				}),
	)
	const result = await harness.render()
	expect(harness.dispatches()).toBe(2)
	expect(result).toHaveProperty('bytes')
})

it('still ends in an unsupported error when the 400 InvalidParameter persists through the bounded retry', async () => {
	const harness = await editHarness(() => invalidParameter400())
	const result = await harness.render()
	expect(harness.dispatches()).toBe(2)
	expect(result).toMatchObject({
		error: { code: 'unsupported' },
	})
})

it('does not retry a 400 invalid-parameter refusal on the generation endpoint', async () => {
	let dispatches = 0
	vi.stubGlobal(
		'fetch',
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init)
			if (!request.url.endsWith('/images/generations'))
				throw new Error(`Unexpected request: ${request.url}`)
			dispatches++
			return invalidParameter400()
		}),
	)
	const render = imageRenderer(
		{ ...base, family: 'openai' },
		{ replay: { fetch: globalThis.fetch } },
	)
	const result = await render('画一个蓝色圆球。', [], size, false)
	expect(dispatches).toBe(1)
	expect(result).toMatchObject({
		error: { code: 'unsupported' },
	})
})

it('does not retry non-parameter 400s or moderation refusals on the edit endpoint', async () => {
	for (const [body, code] of [
		[
			{
				error: {
					code: 'invalid_request_error',
					message: 'The prompt is empty',
					type: 'invalid_request_error',
				},
			},
			'invalid_config',
		],
		[
			{
				error: {
					code: 'InputImageSensitiveContentDetected',
					message:
						'Input image size violates SensitiveContentDetected moderation policy',
					type: 'invalid_request_error',
				},
			},
			'moderation',
		],
	] as const) {
		const harness = await editHarness(() =>
			Response.json(body, { status: 400 }),
		)
		const result = await harness.render()
		expect(harness.dispatches()).toBe(1)
		expect(result).toMatchObject({
			error: { code },
		})
	}
})
