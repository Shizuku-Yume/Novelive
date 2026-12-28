import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { quoteSpend } from '../../packages/creator/src/infra/usage'
import type { ImageConfig } from '../../packages/creator/src/models/image'
import {
	imageQuotaPause,
	imageRenderer,
	resumeImageQuota,
	testImage,
} from '../../packages/creator/src/models/image'

// 本文件的上游全部是注入的 fetch——既不回放（NL_REPLAY 环境在门模式
// 下是 strict，缺盒带会在注入 fetch 之前抛出；m1b-spend 同款起手式）
// 也不录制落盘。回放壳按注入件透传，两侧端点（edit 的抖动重试、
// generation 的不重试）都只认注入的上游。
beforeEach(() => {
	vi.stubEnv('NL_REPLAY', '')
})
afterEach(() => {
	resumeImageQuota(base)
	vi.useRealTimers()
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

const success = () => Response.json({ data: [{ b64_json: 'b2s=' }] })
function limited(error: Record<string, unknown>, after?: string) {
	return Response.json(
		{ error },
		{
			status: 429,
			headers: after ? { 'retry-after': after } : {},
		},
	)
}

it.each([
	'account_pool_quota_exhausted',
	'usage_limit_reached',
	'insufficient_quota',
	'quota_exceeded',
	'credits_exhausted',
	'billing_hard_limit_reached',
])(
	'shares the first headerless %s refusal, not the credential',
	async (code) => {
		const receipt = vi.fn()
		const onDispatch = vi.fn(() => receipt)
		const fetch = vi.fn(async () =>
			limited({
				code,
				type: 'rate_limit_error',
				message: `The usage limit has been reached. ${base.apiKey} private`,
			}),
		)
		const render = () =>
			imageRenderer({ ...base }, { onDispatch, replay: { fetch } })(
				'draw',
				[],
				size,
				false,
			)
		await expect(render()).resolves.toMatchObject({
			error: {
				code: 'insufficient_balance',
				message: expect.stringContaining('已发送 1 次'),
			},
			details: {
				imagePause: 'quota',
				providerCode: code,
				providerType: 'rate_limit_error',
				providerMessage: 'The usage limit has been reached.',
			},
		})
		const blocked = await render()
		expect(blocked).toMatchObject({
			error: {
				code: 'insufficient_balance',
				message: expect.stringContaining('没有提供恢复时间'),
			},
		})
		expect(JSON.stringify(blocked)).not.toMatch(
			/synthetic-key|private|已发送|再次收费/,
		)
		expect(imageQuotaPause(base)?.retryAt).toBeUndefined()
		expect(fetch).toHaveBeenCalledOnce()
		expect(onDispatch).toHaveBeenCalledOnce()
		expect(receipt).toHaveBeenCalledExactlyOnceWith({ imageCount: 0 })
		for (const config of [
			{ ...base, baseUrl: 'https://other.invalid/v1' },
			{ ...base, apiKey: 'other-account' },
			{ ...base, model: 'other-model' },
		]) {
			const other = imageRenderer(config, {
				replay: { fetch: async () => success() },
			})
			await expect(other('draw', [], size, false)).resolves.toHaveProperty(
				'bytes',
			)
		}
		resumeImageQuota(base)
		fetch.mockResolvedValueOnce(success())
		await expect(render()).resolves.toHaveProperty('bytes')
		expect(fetch).toHaveBeenCalledTimes(2)
	},
)

it('stops queued work at first quota refusal and keeps paid deliveries and local resumes', async () => {
	const release = Promise.withResolvers<void>()
	const full = Promise.withResolvers<void>()
	let sent = 0
	const fetch = vi.fn(async () => {
		const n = ++sent
		if (n === 4) full.resolve()
		if (n === 1) {
			await full.promise
			return limited({ type: 'usage_limit_reached' })
		}
		await release.promise
		return success()
	})
	const draws = Array.from({ length: 10 }, (_, i) =>
		imageRenderer(
			{ ...base, quality: i % 2 ? 'medium' : 'high' },
			{ replay: { fetch } },
		)(`book ${i}`, [], size, false),
	)
	for (const result of await Promise.all(draws.slice(4))) {
		expect(result).toMatchObject({ error: { code: 'insufficient_balance' } })
		expect(result).not.toHaveProperty('doNotRegenerate')
	}
	release.resolve()
	const results = await Promise.all(draws)
	expect(results.filter((r) => 'bytes' in r)).toHaveLength(3)
	expect(sent).toBe(4)
	const resume = imageRenderer(base, {
		resumeUrl: `${base.baseUrl}/result.png`,
		replay: { fetch: async () => new Response('paid') },
	})
	await expect(resume('', [], size, false)).resolves.toEqual({
		bytes: Buffer.from('paid'),
	})
})

it('rechecks quota after async spend admission, before usage or upstream', async () => {
	const admitted = Promise.withResolvers<void>()
	const waiting = Promise.withResolvers<void>()
	const onDispatch = vi.fn(() => vi.fn())
	const fetch = vi.fn(async () => success())
	const delayed = imageRenderer(base, {
		onDispatch,
		replay: {
			fetch,
			spend: async (request, send) => {
				waiting.resolve()
				await admitted.promise
				return send(request, await quoteSpend(request))
			},
		},
	})('delayed', [], size, false)
	await waiting.promise
	await imageRenderer(base, {
		replay: {
			fetch: async () => limited({ code: 'account_pool_quota_exhausted' }),
		},
	})('first', [], size, false)
	admitted.resolve()
	await expect(delayed).resolves.toMatchObject({
		error: { code: 'insufficient_balance' },
	})
	expect(fetch).not.toHaveBeenCalled()
	expect(onDispatch).not.toHaveBeenCalled()
})

const epoch = Date.UTC(2026, 11, 27)
it.each([
	['3', {}, 3],
	['3600', {}, 3600],
	[new Date(epoch + 90_000).toUTCString(), {}, 90],
	[undefined, { resets_at: epoch / 1000 + 360 }, 360],
	['invalid', { resets_in_seconds: 42 }, 42],
	[new Date(epoch - 1000).toUTCString(), { resets_at: 0 }, 0],
] as const)(
	'honors only a future reset: %s, %j',
	async (header, reset, seconds) => {
		vi.useFakeTimers({ toFake: ['Date'] })
		vi.setSystemTime(epoch)
		const fetch = vi.fn(async () =>
			limited({ type: 'usage_limit_reached', ...reset }, header),
		)
		const render = imageRenderer(base, { replay: { fetch } })
		await render('draw', [], size, false)
		expect(imageQuotaPause(base)?.retryAt).toBe(
			seconds ? epoch + seconds * 1000 : undefined,
		)
		vi.setSystemTime(epoch + seconds * 1000 - 1)
		await render('draw', [], size, false)
		expect(fetch).toHaveBeenCalledOnce()
		if (seconds) {
			vi.setSystemTime(epoch + seconds * 1000)
			fetch.mockResolvedValueOnce(success())
			await expect(render('draw', [], size, false)).resolves.toHaveProperty(
				'bytes',
			)
			expect(imageQuotaPause(base)).toBeUndefined()
		}
	},
)

it('pauses on three consecutive ordinary headerless throttles, never calls it quota', async () => {
	const fetch = vi.fn(async () =>
		limited({
			type: 'rate_limit_error',
			message: 'The usage limit has been reached.',
		}),
	)
	const render = imageRenderer(base, {
		confirmedTransientRetries: 0,
		replay: { fetch },
	})
	for (let i = 0; i < 2; i++) await render('draw', [], size, false)
	fetch.mockResolvedValueOnce(success())
	await render('draw', [], size, false)
	for (let i = 0; i < 2; i++) await render('draw', [], size, false)
	expect(imageQuotaPause(base)).toBeUndefined()
	await render('draw', [], size, false)
	const blocked = await render('draw', [], size, false)
	expect(blocked).toMatchObject({
		generationRefused: true,
		details: { imagePause: 'rate_limit' },
	})
	expect(JSON.stringify(blocked)).not.toMatch(/余额|额度|已发送/)
	expect(fetch).toHaveBeenCalledTimes(6)
})

it('keeps ordinary long throttling and uncertain 502 separate from quota', async () => {
	const fetch = vi.fn(async () => limited({ type: 'rate_limit_error' }, '3600'))
	const render = imageRenderer(base, { replay: { fetch } })
	const throttle = await render('draw', [], size, false)
	expect(JSON.stringify(throttle)).not.toMatch(/余额|额度/)
	fetch.mockResolvedValueOnce(
		Response.json(
			{ error: { type: 'server_error', code: 'upstream_unavailable' } },
			{ status: 502 },
		),
	)
	await expect(render('draw', [], size, false)).resolves.toMatchObject({
		doNotRegenerate: true,
		details: { providerCode: 'upstream_unavailable' },
	})
	expect(imageQuotaPause(base)).toBeUndefined()
	expect(fetch).toHaveBeenCalledTimes(2)
})

it('cancels queued dispatch without a receipt and wakes a sleeping retry on quota', async () => {
	const hold = Promise.withResolvers<void>()
	const full = Promise.withResolvers<void>()
	let sent = 0
	const fetch = vi.fn(async () => {
		if (++sent === 4) full.resolve()
		await hold.promise
		return success()
	})
	const stop = new AbortController()
	const onDispatch = vi.fn(() => vi.fn())
	const busy = Array.from({ length: 4 }, () =>
		imageRenderer(base, { replay: { fetch } })('draw', [], size, false),
	)
	await full.promise
	const pending = imageRenderer(base, {
		dispatchSignal: stop.signal,
		onDispatch,
		replay: { fetch },
	})('waiting', [], size, false)
	stop.abort()
	await expect(pending).resolves.toMatchObject({ error: { code: 'cancelled' } })
	hold.resolve()
	await Promise.all(busy)
	expect(onDispatch).not.toHaveBeenCalled()
	expect(sent).toBe(4)
	const refused = Promise.withResolvers<void>()
	const onRefusedRetry = vi.fn(() => 'second')
	const retry = imageRenderer(base, {
		onRefusal: refused.resolve,
		onRefusedRetry,
		replay: { fetch: async () => limited({ code: 'rate_limit_error' }, '240') },
	})('retry', [], size, false)
	await refused.promise
	await imageRenderer(base, {
		replay: { fetch: async () => limited({ code: 'insufficient_quota' }) },
	})('quota', [], size, false)
	await expect(retry).resolves.toMatchObject({
		error: { code: 'insufficient_balance' },
	})
	expect(onRefusedRetry).not.toHaveBeenCalled()
})

it('shares four slots across books, halves on queue rejection and retries off-slot', async () => {
	const config = { ...base, model: 'queue-replay' }
	const batch = Array.from({ length: 8 }, (_, i) => `book-${i % 2}-image-${i}`)
	vi.useFakeTimers()
	const sleep = (ms: number) => {
		const { promise, resolve } = Promise.withResolvers<void>()
		setTimeout(resolve, ms)
		return promise
	}
	async function replay(shared: boolean) {
		let active = 0
		let peak = 0
		let rejected = 0
		const started = performance.now()
		const fetch = async () => {
			const position = ++active
			peak = Math.max(peak, position)
			if (position > 2) {
				await sleep(1)
				active--
				rejected++
				return limited({
					type: 'rate_limit_error',
					code:
						position % 2
							? 'concurrency_queue_full'
							: 'concurrency_queue_timeout',
				})
			}
			await sleep(15)
			active--
			return success()
		}
		const onDispatch = vi.fn(() => vi.fn())
		await Promise.all(
			batch.map(async (prompt) => {
				if (shared) {
					const draw = imageRenderer(config, { onDispatch, replay: { fetch } })
					await expect(draw(prompt, [], size, false)).resolves.toHaveProperty(
						'bytes',
					)
				} else {
					for (let i = 0; i < 4; i++) {
						if ((await fetch()).ok) return
						await sleep(500)
					}
					throw new Error('Replay refused all attempts')
				}
			}),
		)
		if (shared)
			expect(onDispatch).toHaveBeenCalledTimes(batch.length + rejected)
		return { peak, rejected, ms: Math.round(performance.now() - started) }
	}
	const runs = Promise.all([replay(false), replay(true)])
	await vi.advanceTimersByTimeAsync(2000)
	const [unbounded, shared] = await runs
	console.info('8-image local replay:', { unbounded, shared })
	expect(shared.peak).toBe(4)
	expect(shared.rejected).toBe(2)
	expect(shared.rejected).toBeLessThan(unbounded.rejected)
	expect(imageQuotaPause(config)).toBeUndefined()
})

it('never interprets a queue code on 502 as evidence of non-delivery', async () => {
	const requests: string[] = []
	const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		requests.push(new URL(new Request(input, init).url).pathname)
		return Response.json(
			{
				error: { code: 'concurrency_queue_timeout', type: 'rate_limit_error' },
			},
			{ status: 502 },
		)
	})
	const onRefusal = vi.fn()
	const receipt = vi.fn()
	const draw = imageRenderer(base, {
		replay: { fetch },
		onRefusal,
		onDispatch: () => receipt,
	})
	await expect(draw('draw', [], size, false)).resolves.toMatchObject({
		doNotRegenerate: true,
		statusCode: 502,
	})
	expect(fetch).toHaveBeenCalledOnce()
	expect(onRefusal).not.toHaveBeenCalled()
	expect(receipt).not.toHaveBeenCalled()
	await testImage(base, { cacheDir: 'unused', replay: { fetch } })
	expect(requests).toEqual([
		'/v1/images/generations',
		'/v1/images/generations',
		'/v1/images/generations',
		'/v1/images/edits',
	])
})

it('pauses on a generic wrapper balance refusal and hides actual credentials in render and probe errors', async () => {
	const fetch = vi.fn(async () =>
		Response.json(
			{
				error: {
					type: 'invalid_request_error',
					message: `Insufficient balance for ${base.apiKey}`,
				},
			},
			{ status: 403 },
		),
	)
	const draw = imageRenderer(base, { replay: { fetch } })
	const first = await draw('draw', [], size, false)
	expect(first).toMatchObject({
		error: { code: 'insufficient_balance' },
		details: { providerMessage: 'Insufficient balance for' },
	})
	expect(JSON.stringify(first)).not.toContain(base.apiKey)
	await draw('blocked', [], size, false)
	expect(fetch).toHaveBeenCalledOnce()
	resumeImageQuota(base)
	const probed = await testImage(base, {
		cacheDir: 'unused',
		replay: { fetch },
	})
	expect(probed.generate).toMatchObject({
		error: { code: 'insufficient_balance' },
	})
	expect(JSON.stringify(probed)).not.toContain(base.apiKey)
	expect(fetch).toHaveBeenCalledTimes(2)
})

it.each([
	['InvalidParameter.UnsupportedParameter', 'Basic dXNlcjpwYXNz'],
	['invalid_api_key', 'relay:8443'],
	[402, 'synthetic-key'],
	['access_denied', 'synthetic-key'],
] as const)(
	'keeps safe provider identifier %s while redacting the real returned message',
	async (code, tail) => {
		const fetch = async () =>
			Response.json(
				{
					error: {
						code,
						type: 'invalid_request_error',
						message: `Access denied. ${tail}`,
					},
				},
				{ status: 403 },
			)
		const result = await imageRenderer(base, { replay: { fetch } })(
			'draw',
			[],
			size,
			false,
		)
		expect(result).toMatchObject({
			details: {
				providerCode: String(code),
				providerMessage: 'Access denied.',
			},
		})
		expect(JSON.stringify(result)).not.toContain(tail)
		const probe = await testImage(base, {
			cacheDir: 'unused',
			replay: { fetch },
		})
		expect(JSON.stringify(probe)).not.toContain(tail)
	},
)

it.each(['rate_limit_exceeded', 'concurrency_queue_timeout'])(
	'does not override %s with balance wording',
	async (code) => {
		const fetch = async () =>
			limited({
				type: 'invalid_request_error',
				code,
				message: 'Insufficient balance',
			})
		const render = imageRenderer(
			{ ...base, model: `conflict-${code}` },
			{ confirmedTransientRetries: 0, replay: { fetch } },
		)
		await expect(render('draw', [], size, false)).resolves.toMatchObject({
			generationRefused: true,
			error: { code: 'network' },
		})
		expect(
			imageQuotaPause({ ...base, model: `conflict-${code}` }),
		).toBeUndefined()
	},
)

it('prioritizes a specific throttle code over a conflicting quota type', async () => {
	const fetch = async () =>
		limited({
			code: 'rate_limit_exceeded',
			type: 'usage_limit_reached',
			message: 'Insufficient balance',
		})
	const draw = imageRenderer(base, {
		confirmedTransientRetries: 0,
		replay: { fetch },
	})
	await expect(draw('draw', [], size, false)).resolves.toMatchObject({
		generationRefused: true,
		error: { code: 'network' },
	})
	expect(imageQuotaPause(base)).toBeUndefined()
})

it.each([
	['concurrency_queue_full', 'insufficient_quota'],
	['insufficient_quota', 'concurrency_queue_full'],
])(
	'pauses the whole Seedream channel for %s followed by %s',
	async (first, second) => {
		const config = { ...base, family: 'seedream' } as const
		const fetch = vi.fn(async () =>
			Response.json({
				data: [{ error: { code: first } }, { error: { code: second } }],
			}),
		)
		const draw = imageRenderer(config, { replay: { fetch } })
		await expect(draw('draw', [], size, false)).resolves.toMatchObject({
			error: { code: 'insufficient_balance' },
		})
		const probe = await testImage(config, {
			cacheDir: 'unused',
			replay: { fetch },
		})
		expect(probe.generate).toMatchObject({
			error: { code: 'insufficient_balance' },
		})
		expect(fetch).toHaveBeenCalledOnce()
	},
)

it.each([
	{},
	{ error: { code: 'upstream_unavailable' } },
	{ error: { code: 'InvalidParameter.UnsupportedParameter', message: 'size' } },
])('does not retry a Seedream queue refusal mixed with %j', async (item) => {
	const config = { ...base, family: 'seedream' } as const
	const fetch = vi.fn(async () =>
		Response.json({
			data: [{ error: { code: 'concurrency_queue_full' } }, item],
		}),
	)
	const draw = imageRenderer(config, { replay: { fetch } })
	await expect(draw('draw', refs, size, false)).resolves.toHaveProperty('error')
	expect(fetch).toHaveBeenCalledOnce()
	expect(imageQuotaPause(config)).toBeUndefined()
})

it('applies embedded Seedream quota to both probes and generation before releasing a slot', async () => {
	const config = { ...base, family: 'seedream' } as const
	const fetch = vi.fn(async () =>
		Response.json(
			{ data: [{ error: { code: 'insufficient_quota' } }] },
			{ headers: { 'x-request-id': 'req_declined' } },
		),
	)
	const onAccepted = vi.fn()
	const draw = imageRenderer(config, { replay: { fetch }, onAccepted })
	await expect(draw('draw', [], size, false)).resolves.toMatchObject({
		error: { code: 'insufficient_balance' },
	})
	await draw('blocked', [], size, false)
	expect(fetch).toHaveBeenCalledOnce()
	expect(onAccepted).not.toHaveBeenCalled()
	resumeImageQuota(base)
	const probe = await testImage(config, {
		cacheDir: 'unused',
		replay: { fetch },
	})
	expect(probe.generate).toMatchObject({
		error: { code: 'insufficient_balance' },
	})
	expect(fetch).toHaveBeenCalledTimes(2)
	expect(imageQuotaPause(base)?.reason).toBe('quota')
})

it('retries only error-only Seedream queues and delivers mixed batches in probes and draws', async () => {
	const config = {
		...base,
		family: 'seedream',
		model: 'seedream-queue',
	} as const
	const cacheDir = await mkdtemp(join(tmpdir(), 'image-queue-'))
	try {
		const png = await sharp({
			create: { width: 8, height: 8, channels: 4, background: '#00000000' },
		})
			.png()
			.toBuffer()
		const queue = () =>
			Response.json(
				{ data: [{ error: { code: 'concurrency_queue_full' } }] },
				{ headers: { 'retry-after': '0.001' } },
			)
		const fetch = vi.fn(async () =>
			Response.json({
				data: [
					{ error: { code: 'insufficient_quota' } },
					{ b64_json: png.toString('base64') },
				],
			}),
		)
		fetch.mockResolvedValueOnce(queue())
		const onRefusal = vi.fn()
		const draw = imageRenderer(config, { replay: { fetch }, onRefusal })
		await expect(draw('draw', [], size, false)).resolves.toEqual({ bytes: png })
		expect(onRefusal).toHaveBeenCalledOnce()
		expect(fetch).toHaveBeenCalledTimes(2)
		fetch.mockResolvedValueOnce(queue())
		const probe = await testImage(config, { cacheDir, replay: { fetch } })
		expect(Object.values(probe).every((result) => result.ok)).toBe(true)
		expect(fetch).toHaveBeenCalledTimes(6)
		expect(imageQuotaPause(config)).toBeUndefined()
	} finally {
		await rm(cacheDir, { recursive: true, force: true })
	}
})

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

it('continues a known image download after reopening without sending another generation', async () => {
	const output = await sharp({
		create: { width: 8, height: 8, channels: 3, background: '#335577' },
	})
		.png()
		.toBuffer()
	let generated = 0
	let downloaded = 0
	let savedUrl: string | undefined
	let restored = false
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const req = new Request(input, init)
		if (req.method === 'POST') {
			generated++
			return Response.json({
				data: [{ url: 'https://relay.invalid/v1/candidate.png' }],
			})
		}
		expect(new URL(req.url).pathname).toBe('/v1/candidate.png')
		downloaded++
		return restored
			? new Response(new Uint8Array(output))
			: new Response(null, { status: 503 })
	}
	const render = imageRenderer(base, {
		requestKey: 'image-a',
		replay: { fetch },
		checkpointUrl: async (url) => {
			savedUrl = url
		},
	})
	await expect(
		render('draw candidate', [], size, false),
	).resolves.toMatchObject({
		error: { code: 'network' },
		doNotRegenerate: true,
	})
	expect([generated, downloaded]).toEqual([1, 3])
	expect(savedUrl).toBe('https://relay.invalid/v1/candidate.png')
	restored = true
	const resume = imageRenderer(base, {
		requestKey: 'image-a',
		resumeUrl: savedUrl,
		replay: { fetch },
	})
	await expect(resume('draw candidate', [], size, false)).resolves.toEqual({
		bytes: output,
	})
	expect([generated, downloaded]).toEqual([1, 4])
})

it.each([429, 503])(
	'HTTP %s: retries confirmed refusal with a fresh key, then stops on disconnect',
	async (refusal) => {
		const seen: (string | null)[] = []
		const fetch: typeof globalThis.fetch = async (input, init) => {
			const request = new Request(input, init)
			seen.push(request.headers.get('x-client-request-id'))
			if (seen.length === 1)
				return Response.json(
					{ error: { message: 'Rate limit' } },
					{ status: refusal, headers: { 'retry-after': '0.01' } },
				)
			throw new Error('Transport ended before delivery was known')
		}
		let refusals = 0
		const render = imageRenderer(base, {
			requestKey: 'refused',
			confirmedTransientRetries: 4,
			onRefusal: () => {
				refusals++
			},
			onRefusedRetry: () => 'next',
			replay: { fetch },
		})
		await expect(render('draw once', [], size, false)).resolves.toMatchObject({
			doNotRegenerate: true,
			error: { code: 'network' },
		})
		expect(seen).toEqual(['refused', 'next'])
		expect(refusals).toBe(1)
	},
)

it('does not retry a sent request on timeout', async () => {
	const seen: (string | null)[] = []
	const render = imageRenderer(base, {
		requestKey: 'timeout',
		confirmedTransientRetries: 1,
		onRefusedRetry: () => 'second',
		replay: {
			fetch: async (input, init) => {
				seen.push(new Request(input, init).headers.get('x-client-request-id'))
				throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })
			},
		},
	})
	await expect(render('draw', [], size, false)).resolves.toMatchObject({
		error: { code: 'network' },
		doNotRegenerate: true,
	})
	expect(seen).toEqual(['timeout'])
})

it.each([200, 408, 409, 500, 502, 504, 529])(
	'HTTP %s: an ambiguous response never authorizes a second generation',
	async (status) => {
		for (const requestKey of ['first', undefined]) {
			const fetch = vi.fn(async () =>
				Response.json(
					status === 200 ? { data: [] } : { error: { message: 'bad gateway' } },
					{ status },
				),
			)
			const render = imageRenderer(base, {
				...(requestKey && { requestKey, confirmedTransientRetries: 4 }),
				replay: { fetch },
			})
			await expect(render('draw', [], size, false)).resolves.toMatchObject({
				doNotRegenerate: true,
				error: { message: expect.stringContaining('再次收费') },
			})
			expect(fetch).toHaveBeenCalledOnce()
		}
	},
)

it('retains an image already received when processing is stopped', async () => {
	const stop = new AbortController()
	const bytes = Buffer.from('paid')
	const checkpointImage = vi.fn(async () => {})
	const render = imageRenderer(base, {
		signal: stop.signal,
		onImageReturned: () => stop.abort(),
		checkpointImage,
		replay: {
			fetch: async () =>
				Response.json({ data: [{ b64_json: bytes.toString('base64') }] }),
		},
	})
	await expect(render('draw', [], size, false)).resolves.toMatchObject({
		error: { code: 'cancelled' },
	})
	expect(checkpointImage).toHaveBeenCalledWith({ bytes }, 0)
})

it('checks steering after budget admission, not before the wait', async () => {
	const turn = new AbortController()
	const fetch = vi.fn(async () => Response.json({ data: [] }))
	const onDispatch = vi.fn(() => vi.fn())
	const render = imageRenderer(base, {
		dispatchSignal: turn.signal,
		onDispatch,
		replay: {
			fetch,
			spend: async (request, send) => {
				turn.abort()
				return send(request, await quoteSpend(request))
			},
		},
	})
	await render('draw', [], size, false)
	expect(fetch).not.toHaveBeenCalled()
	expect(onDispatch).not.toHaveBeenCalled()
})

it('does not hold a drawing for hours when the image quota is spent', async () => {
	const fetch = vi.fn(async () =>
		Response.json(
			{ error: { message: 'usage limit reached' } },
			{ status: 429, headers: { 'retry-after': '10087' } },
		),
	)
	const render = imageRenderer(base, {
		requestKey: 'spent',
		confirmedTransientRetries: 4,
		onRefusedRetry: () => 'next',
		replay: { fetch },
	})
	await expect(render('draw once', [], size, false)).resolves.toMatchObject({
		error: { message: expect.stringMatching(/等到 .*\d{2}:\d{2} 再用/u) },
	})
	expect(fetch).toHaveBeenCalledOnce()
})

it('says when a spent image quota comes back even if the relay answers 403 or 503', async () => {
	for (const status of [403, 503]) {
		resumeImageQuota(base)
		const fetch = vi.fn(async () =>
			Response.json(
				{ error: { message: 'insufficient balance', type: 'billing_error' } },
				{ status, headers: { 'retry-after': '1166' } },
			),
		)
		const render = imageRenderer(base, {
			requestKey: 'spent',
			confirmedTransientRetries: 4,
			onRefusedRetry: () => 'next',
			replay: { fetch },
		})
		await expect(render('draw once', [], size, false)).resolves.toMatchObject({
			error: {
				message: expect.stringMatching(/额度用完了，约 .*\d{2}:\d{2} 恢复/u),
			},
		})
		expect(fetch).toHaveBeenCalledOnce()
	}
})
