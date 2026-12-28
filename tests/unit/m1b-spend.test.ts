import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript'
import sharp from 'sharp'
import { afterEach, expect, test, vi } from 'vitest'
import { imageRenderer } from '../../packages/creator/src/models/image'
import {
	buildTextModel,
	createTextStream,
} from '../../packages/creator/src/models/text'
import { createReplayFetch } from '../../packages/creator/src/replay'
import {
	chapterImageBudget,
	projectSpend,
	quoteSpend,
	type RunBudget,
} from '../../packages/creator/src/usage/spend'

const textCfg = {
	baseUrl: 'https://relay.invalid/v1',
	apiKey: 'offline-placeholder',
	format: 'openai-completions' as const,
	compat: 'auto' as const,
	contextWindow: 12_000,
	maxOutputTokens: 4096,
}
const configuration = {
	models: {
		fast: { ...textCfg, model: 'offline-art-fast' },
		main: { ...textCfg, model: 'offline-art-main', inheritFast: false },
		writing: { ...textCfg, model: 'devin-swe-2-1', inheritFast: false },
		visual: { ...textCfg, model: 'offline-art-visual', inheritFast: false },
		image: {
			baseUrl: textCfg.baseUrl,
			apiKey: textCfg.apiKey,
			model: 'offline-art-image',
			nativeMaxEdge: 1536 as const,
			concurrency: 1,
			retries: 0,
			postProcess: 'off' as const,
			quality: 'medium' as const,
			upscaleTier: 'anime' as const,
			family: 'openai' as const,
		},
	},
}

const caps = (
	tokens: number,
	images: number,
	outputOvershootFactors?: Readonly<Record<string, number>>,
): RunBudget => ({
	tokens,
	images,
	...(outputOvershootFactors
		? {
				modelBilling: Object.fromEntries(
					Object.entries(outputOvershootFactors).map(([model, factor]) => [
						model,
						{ outputOvershootFactor: factor },
					]),
				),
			}
		: {}),
})

// Explicit billing declarations matching the whitelisted models' documented
// accounting; `usage/spend` itself never branches on model ids (spec §2), so
// tests that exercise the special accounting declare it on the budget.
const sunburstBilling = {
	'gpt-image-2.6-sunburst': {
		imageOutputsPerRequest: 3,
		imageMinTokensPerRequest: 31_000,
	},
} as const
const geminiVisionBilling = {
	'gemini-3.8-flash': { visionTokensPerImage: 1120 },
} as const

afterEach(() => vi.unstubAllEnvs())

test('a stop file refuses new admissions without interrupting settlement', async () => {
	const root = await mkdtemp(join(tmpdir(), 'm1b-stop-file-'))
	const file = join(root, 'stop')
	try {
		using database = new DatabaseSync(':memory:')
		const sendStarted = Promise.withResolvers<void>()
		const reply = Promise.withResolvers<Response>()
		const send = vi.fn(() => {
			sendStarted.resolve()
			return reply.promise
		})
		const request = () =>
			new Request('https://relay.invalid/v1/chat/completions', {
				method: 'POST',
				body: JSON.stringify({
					model: 'offline-model',
					messages: [],
					max_tokens: 100,
				}),
			})
		const spend = projectSpend(database, {
			tokens: 2_000_000,
			images: 50,
			stopped: () => existsSync(file),
		})
		const inFlight = spend(request(), send)
		await sendStarted.promise
		await writeFile(file, '')
		await expect(spend(request(), send)).rejects.toThrow('已停止接受新请求')
		reply.resolve(Response.json({ usage: { total_tokens: 75 } }))
		expect((await inFlight).ok).toBe(true)
		expect(send).toHaveBeenCalledTimes(1)
		expect(
			database.prepare('SELECT actual_tokens FROM spend_reservation').all(),
		).toEqual([{ actual_tokens: 75 }])
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})

test.each([400, 403, 429, 408, 409, 503])(
	'accounts for an HTTP %i image rejection without usage',
	async (status) => {
		using database = new DatabaseSync(':memory:')
		await projectSpend(database, caps(2_000_000, 50))(
			new Request('https://relay.invalid/v1/images/generations', {
				method: 'POST',
				body: JSON.stringify({ model: 'gpt-image-2.6-sunburst', n: 1 }),
			}),
			async () => new Response('rejected', { status }),
		)
		const actual = [400, 403, 429].includes(status) ? 0 : null
		expect(
			database
				.prepare('SELECT actual_tokens, actual_images FROM spend_reservation')
				.get(),
		).toEqual({ actual_tokens: actual, actual_images: actual })
	},
)

test.each([
	{ usage: { total_tokens: 17 }, actual: 17 },
	{ usage: { prompt_tokens: 17 }, actual: null },
])(
	'retains reported usage on a definite rejection ($usage)',
	async ({ usage, actual }) => {
		using database = new DatabaseSync(':memory:')
		await projectSpend(database, caps(2_000_000, 50))(
			new Request('https://relay.invalid/v1/chat/completions', {
				method: 'POST',
				body: JSON.stringify({ max_tokens: 64, messages: [] }),
			}),
			async () => Response.json({ usage }, { status: 429 }),
		)
		expect(
			database.prepare('SELECT actual_tokens FROM spend_reservation').get(),
		).toEqual({ actual_tokens: actual })
	},
)

test('admits the recorded-size vision payload and exposes a settled 2× overshoot', async () => {
	const pixels = Buffer.alloc(1536 * 864 * 3)
	let seed = 42
	for (let i = 0; i < Math.floor(1536 * 864 * 0.64); i++) {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
		pixels[i * 3] = seed >>> 24
		pixels[i * 3 + 1] = seed >>> 16
	}
	const png = await sharp(pixels, {
		raw: { width: 1536, height: 864, channels: 3 },
	})
		.png()
		.toBuffer()
	const url = `data:image/png;base64,${png.toString('base64')}`
	expect(url.length).toBeGreaterThan(2_600_000)
	expect(url.length).toBeLessThan(2_800_000)
	const request = (image: boolean, maxTokens = 64000) =>
		new Request('https://example.invalid/v1/chat/completions', {
			method: 'POST',
			body: JSON.stringify({
				model: 'gemini-3.8-flash',
				max_tokens: maxTokens,
				messages: [
					{
						role: 'user',
						content: [
							{ type: 'text', text: 'Audit this image.' },
							...(image ? [{ type: 'image_url', image_url: { url } }] : []),
						],
					},
				],
			}),
		})
	const options = { modelBilling: geminiVisionBilling }
	const quote = await quoteSpend(request(true), options)
	// The declared flat vision rate bills an image at 1120 tokens.
	expect(
		quote.tokens - (await quoteSpend(request(false), options)).tokens,
	).toBe(1120)
	expect(quote.tokens).toBeLessThan(120_000)
	using database = new DatabaseSync(':memory:')
	const spend = projectSpend(database, {
		tokens: 2_000_000,
		images: 50,
		softFraction: 0.8,
		modelBilling: geminiVisionBilling,
	})
	await spend(request(false, 100_000), async () =>
		Response.json({ usage: { total_tokens: 161247 } }),
	)
	const settled = 2 * quote.tokens + 1
	const send = vi.fn(async () =>
		Response.json({ usage: { total_tokens: settled } }),
	)
	await spend(request(true), send)
	expect(send).toHaveBeenCalledOnce()
	expect(
		database
			.prepare(
				'SELECT tokens, actual_tokens FROM spend_reservation WHERE actual_tokens > 2 * tokens',
			)
			.all(),
	).toEqual([{ tokens: quote.tokens, actual_tokens: settled }])
})

// OpenAI (/responses): 1025x12 is three 512px tiles → 85 + 170 × 3 = 595.
// Anthropic (/messages): ceil(1025 × 12 / 750) = 17.
test.each([
	['responses', { type: 'input_image' }, 595],
	['messages', { type: 'image' }, 17],
] as const)(
	'quotes inline vision parts on /%s',
	async (route, part, perImage) => {
		const data = (
			await sharp({
				create: { width: 1025, height: 12, channels: 3, background: '#fff' },
			})
				.png()
				.toBuffer()
		).toString('base64')
		const build = (withImage: boolean) => {
			const image =
				part.type === 'input_image'
					? { ...part, image_url: `data:image/png;base64,${data}` }
					: {
							...part,
							source: { type: 'base64', media_type: 'image/png', data },
						}
			const messages = [
				{ role: 'user', content: withImage ? [image, image] : [] },
			]
			return new Request(`https://example.invalid/v1/${route}`, {
				method: 'POST',
				body: JSON.stringify(
					route === 'responses'
						? { input: messages, max_output_tokens: 32 }
						: { messages, max_tokens: 32 },
				),
			})
		}
		expect(
			(await quoteSpend(build(true))).tokens -
				(await quoteSpend(build(false))).tokens,
		).toBe(2 * perImage)
	},
)

test('reserves the tokenizer estimate for large CJK fields, not their byte length', async () => {
	const text = '字'.repeat(16_385)
	const body = {
		model: 'offline-model',
		max_tokens: 32,
		messages: [{ role: 'user', content: text }],
		metadata: { content: [{ type: 'image_url', image_url: 'text' }] },
	}
	const quote = await quoteSpend(
		new Request('https://example.invalid/v1/chat/completions', {
			method: 'POST',
			body: JSON.stringify(body),
		}),
	)
	expect(quote.images).toBe(0)
	expect(quote.tokens).toBeGreaterThan(text.length)
	expect(quote.tokens).toBeLessThan(Buffer.byteLength(text) / 2)
})

test('a model with a special-cased name but no billing declaration is billed generically', async () => {
	// spec §2: usage/spend never branches on model id strings — the names that
	// were once hardcoded now receive no special treatment unless the caller
	// declares the billing on the budget.
	const text = (model: string) =>
		new Request('https://example.invalid/v1/chat/completions', {
			method: 'POST',
			body: JSON.stringify({ model, max_tokens: 128, messages: [] }),
		})
	// The tokenizer estimate includes the model id string itself, so a
	// byte-different id shifts the total slightly; what must be identical is
	// the reservation factor applied to the 128 requested output tokens.
	const undeclaredTokens = (await quoteSpend(text('devin-swe-2-1'))).tokens
	// Undeclared, the reservation carries exactly one unit of the 128
	// requested output tokens; declaring the factor of 5 adds exactly four
	// more — the difference is the special accounting, applied only through
	// the explicit declaration.
	const declaredTokens = (
		await quoteSpend(text('devin-swe-2-1'), {
			modelBilling: { 'devin-swe-2-1': { outputOvershootFactor: 5 } },
		})
	).tokens
	expect(declaredTokens - undeclaredTokens).toBe(4 * 128)

	const image = (model: string) =>
		new Request('https://example.invalid/v1/images/generations', {
			method: 'POST',
			body: JSON.stringify({ model, n: 1 }),
		})
	const undeclared = await quoteSpend(image('gpt-image-2.6-sunburst'))
	expect(undeclared).toEqual(await quoteSpend(image('any-other-model')))
	expect(undeclared).toEqual({ tokens: 7000, images: 1 })
	// Declaring the billing yields the special accounting: three outputs per
	// requested image and the per-request token floor.
	const declaredImage = await quoteSpend(image('gpt-image-2.6-sunburst'), {
		modelBilling: {
			'gpt-image-2.6-sunburst': {
				imageOutputsPerRequest: 3,
				imageMinTokensPerRequest: 31_000,
			},
		},
	})
	expect(declaredImage).toEqual({ tokens: 31_000, images: 3 })

	const pixels = await sharp({
		create: { width: 1025, height: 12, channels: 3, background: '#fff' },
	})
		.png()
		.toBuffer()
	const vision = (model: string) =>
		new Request('https://example.invalid/v1/chat/completions', {
			method: 'POST',
			body: JSON.stringify({
				model,
				max_tokens: 32,
				messages: [
					{
						role: 'user',
						content: [
							{
								type: 'image_url',
								image_url: `data:image/png;base64,${pixels.toString('base64')}`,
							},
						],
					},
				],
			}),
		})
	// Without the flat-rate declaration, vision billing follows the OpenAI
	// wire format's size-based computation (85 + 170 × 3 tiles for 1025x12),
	// even when the model id starts with the gemini prefix.
	const visionQuote = (await quoteSpend(vision('gemini-3.8-flash'))).tokens
	const visionless = (model: string) =>
		new Request('https://example.invalid/v1/chat/completions', {
			method: 'POST',
			body: JSON.stringify({
				model,
				max_tokens: 32,
				messages: [{ role: 'user', content: [] }],
			}),
		})
	expect(
		visionQuote - (await quoteSpend(visionless('gemini-3.8-flash'))).tokens,
	).toBe(85 + 170 * 3)
})

test('different explicit billing declarations yield different reservation amounts', async () => {
	const text = () =>
		new Request('https://example.invalid/v1/chat/completions', {
			method: 'POST',
			body: JSON.stringify({
				model: 'offline-text',
				max_tokens: 128,
				messages: [],
			}),
		})
	const plain = (await quoteSpend(text())).tokens
	for (const factor of [1, 2, 5])
		expect(
			(
				await quoteSpend(text(), {
					modelBilling: { 'offline-text': { outputOvershootFactor: factor } },
				})
			).tokens - plain,
		).toBe((factor - 1) * 128)

	const image = () =>
		new Request('https://example.invalid/v1/images/generations', {
			method: 'POST',
			body: JSON.stringify({ model: 'offline-image', n: 2 }),
		})
	expect(await quoteSpend(image())).toEqual({ tokens: 2 * 7000, images: 2 })
	expect(
		await quoteSpend(image(), {
			modelBilling: { 'offline-image': { imageOutputsPerRequest: 3 } },
		}),
	).toEqual({ tokens: 6 * 7000, images: 6 })
	// The declared per-request token floor raises the reservation above the
	// per-image estimate when the estimate would be lower.
	expect(
		await quoteSpend(image(), {
			modelBilling: {
				'offline-image': {
					imageOutputsPerRequest: 3,
					imageMinTokensPerRequest: 31_000,
				},
			},
		}),
	).toEqual({ tokens: 2 * 31_000, images: 6 })
	// A floor below the per-image estimate does not lower the reservation.
	expect(
		await quoteSpend(image(), {
			modelBilling: {
				'offline-image': {
					imageOutputsPerRequest: 3,
					imageMinTokensPerRequest: 100,
				},
			},
		}),
	).toEqual({ tokens: 6 * 7000, images: 6 })

	const pixels = await sharp({
		create: { width: 1025, height: 12, channels: 3, background: '#fff' },
	})
		.png()
		.toBuffer()
	const vision = () =>
		new Request('https://example.invalid/v1/chat/completions', {
			method: 'POST',
			body: JSON.stringify({
				model: 'offline-vision',
				max_tokens: 32,
				messages: [
					{
						role: 'user',
						content: [
							{
								type: 'image_url',
								image_url: `data:image/png;base64,${pixels.toString('base64')}`,
							},
						],
					},
				],
			}),
		})
	const bare = (await quoteSpend(vision())).tokens
	for (const flat of [1, 1120])
		expect(
			(
				await quoteSpend(vision(), {
					modelBilling: { 'offline-vision': { visionTokensPerImage: flat } },
				})
			).tokens - bare,
		).toBe(flat - (85 + 170 * 3))
})

test.each([
	'https://example.invalid/image.png',
	'data:image/png;base64,broken',
])('rejects a vision input with unknown dimensions: %s', async (url) => {
	await expect(
		quoteSpend(
			new Request('https://example.invalid/v1/chat/completions', {
				method: 'POST',
				body: JSON.stringify({
					max_tokens: 32,
					messages: [
						{
							role: 'user',
							content: [{ type: 'image_url', image_url: { url } }],
						},
					],
				}),
			}),
		),
	).rejects.toThrow('无法核算此模型请求的预算')
})

test('overshoot factors change the reserved output but not dispatch or actual settlement', async () => {
	const body = {
		model: 'devin-swe-2-1',
		messages: [],
		max_completion_tokens: 128,
	}
	const request = () =>
		new Request('https://example.invalid/v1/chat/completions', {
			method: 'POST',
			body: JSON.stringify(body),
		})
	const quoted = await quoteSpend(
		request(),
		caps(10_000, 0, { 'devin-swe-2-1': 5 }),
	)
	const single = await quoteSpend(
		request(),
		caps(10_000, 0, { 'devin-swe-2-1': 1 }),
	)
	expect(quoted.tokens - single.tokens).toBe(4 * 128)
	expect(
		(await quoteSpend(request(), caps(10_000, 0, { 'devin-swe-2-1': 7 })))
			.tokens - single.tokens,
	).toBe(6 * 128)
	using database = new DatabaseSync(':memory:')
	const spend = projectSpend(database, caps(10_000, 0, { 'devin-swe-2-1': 5 }))
	const send = vi.fn(async (admitted: Request, quote: typeof quoted) => {
		expect(await admitted.json()).toEqual(body)
		expect(quote).toEqual(quoted)
		return Response.json({
			usage: { prompt_tokens: 10, completion_tokens: 509 },
		})
	})
	const tight = projectSpend(database, {
		tokens: quoted.tokens - 1,
		images: 0,
		modelBilling: { 'devin-swe-2-1': { outputOvershootFactor: 5 } },
	})
	await expect(tight(request(), send)).rejects.toThrow('超出工程预算')
	expect(send).not.toHaveBeenCalled()
	await spend(request(), send)
	expect(
		database
			.prepare('SELECT tokens, actual_tokens FROM spend_reservation')
			.get(),
	).toEqual({
		tokens: quoted.tokens,
		actual_tokens: 519,
	})
	const invalid = projectSpend(
		database,
		caps(10_000, 0, { 'devin-swe-2-1': 0 }),
	)
	await expect(invalid(request(), send)).rejects.toThrow(
		'modelBilling.outputOvershootFactor',
	)
	expect(send).toHaveBeenCalledTimes(1)
})

test('soft cutoff stops new requests at settled plus unresolved usage across guard instances', async () => {
	const budget = caps(30_000, 10)
	const request = () =>
		new Request('https://example.invalid/v1/images/generations', {
			method: 'POST',
			body: '{}',
		})
	using database = new DatabaseSync(':memory:')
	const send = vi
		.fn()
		.mockImplementationOnce(async () =>
			Response.json({
				data: [{ b64_json: 'fixture' }],
				usage: { total_tokens: 10000 },
			}),
		)
		.mockImplementation(async () => new Response(null, { status: 500 }))
	await projectSpend(database, budget)(request(), send)
	await projectSpend(database, budget)(request(), send)
	await projectSpend(database, budget)(request(), send)
	expect(
		database
			.prepare(
				'SELECT tokens, actual_tokens FROM spend_reservation ORDER BY id',
			)
			.all(),
	).toEqual([
		{ tokens: 7000, actual_tokens: 10000 },
		{ tokens: 7000, actual_tokens: null },
		{ tokens: 7000, actual_tokens: null },
	])
	const text = new Request('https://example.invalid/v1/chat/completions', {
		method: 'POST',
		body: JSON.stringify({ messages: [], max_tokens: 32 }),
	})
	await expect(projectSpend(database, budget)(text, send)).rejects.toThrow(
		'软停止线 24000 tokens',
	)
	expect(send).toHaveBeenCalledTimes(3)
	const hardOnly = projectSpend(database, { ...budget, softFraction: 1 })
	await hardOnly(text, send)
	const invalid = projectSpend(database, {
		...budget,
		softFraction: Number.NaN,
	})
	await expect(invalid(request(), send)).rejects.toThrow('softFraction')
	expect(send).toHaveBeenCalledTimes(4)
})

test('a new usage window preserves unresolved history without charging it to new admissions', async () => {
	const csv = '/offline/new-window/usage.csv'
	const budget: RunBudget = {
		tokens: 2_000_000,
		images: 50,
		softFraction: 0.8,
		usageCsv: csv,
	}
	using database = new DatabaseSync(':memory:')
	database.exec(`
		CREATE TABLE spend_reservation (
			id INTEGER PRIMARY KEY, tokens INTEGER NOT NULL, images INTEGER NOT NULL,
			actual_tokens INTEGER, actual_images INTEGER
		) STRICT;
		INSERT INTO spend_reservation VALUES (1, 1083614, 3, 1083614, 3), (2, 724974, 0, NULL, NULL);
		CREATE TABLE chapter (work_id TEXT, status TEXT NOT NULL, published INTEGER NOT NULL DEFAULT 0);
		INSERT INTO chapter VALUES ('w', 'writing', 0), ('w', 'pending', 0), ('w', 'pending', 0), ('w', 'pending', 0), ('other', 'pending', 0);
	`)
	expect(chapterImageBudget(database, 'w', budget)).toBe(11)
	const request = () =>
		new Request('https://example.invalid/v1/images/generations', {
			method: 'POST',
			body: JSON.stringify({ n: 6 }),
		})
	const send = vi.fn(async () => new Response(null, { status: 500 }))
	await projectSpend(database, budget)(request(), send)
	expect(chapterImageBudget(database, 'w', budget)).toBe(9)
	database.exec(
		"UPDATE chapter SET status = 'published', published = 1 WHERE work_id = 'w' AND status = 'writing'",
	)
	expect(chapterImageBudget(database, 'w', budget)).toBe(13)
	const tight = { ...budget, images: 10 }
	await expect(projectSpend(database, tight)(request(), send)).rejects.toThrow(
		'超出工程预算',
	)
	const anotherWindow = {
		...budget,
		usageCsv: '/offline/another-window/usage.csv',
	}
	await projectSpend(database, anotherWindow)(request(), send)
	expect(send).toHaveBeenCalledTimes(2)
	expect(
		database
			.prepare(
				'SELECT * FROM spend_reservation WHERE run_id IS NULL ORDER BY id',
			)
			.all(),
	).toEqual([
		{
			id: 1,
			tokens: 1083614,
			images: 3,
			actual_tokens: 1083614,
			actual_images: 3,
			run_id: null,
		},
		{
			id: 2,
			tokens: 724974,
			images: 0,
			actual_tokens: null,
			actual_images: null,
			run_id: null,
		},
	])
})

test('continuing an existing CSV conservatively counts legacy reservations without claiming quote matches', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'novelive-spend-window-'))
	try {
		const csv = join(dir, 'usage.csv')
		await writeFile(
			csv,
			'2026-01-01,image,1,16000,1,reservation\n2026-01-01,image,1,0,0,cassette recording (reserved output tokens)\n2026-01-01,image,1,7000,1,reservation\n',
		)
		const budget = (
			runId: string,
			usageCsv: string | undefined,
		): RunBudget => ({
			tokens: 30_000,
			images: 10,
			softFraction: 0.8,
			runId,
			...(usageCsv !== undefined ? { usageCsv } : {}),
		})
		using database = new DatabaseSync(':memory:')
		database.exec(`
			CREATE TABLE spend_reservation (
				id INTEGER PRIMARY KEY, tokens INTEGER NOT NULL, images INTEGER NOT NULL,
				actual_tokens INTEGER, actual_images INTEGER
			) STRICT;
			INSERT INTO spend_reservation VALUES (1, 99000, 3, NULL, NULL),
				(2, 16000, 1, 11000, 1), (3, 7000, 1, NULL, NULL),
				(4, 16000, 1, 15000, 1), (5, 7000, 1, 6000, 1);
			CREATE TABLE chapter (work_id TEXT, status TEXT NOT NULL, published INTEGER NOT NULL DEFAULT 0);
			INSERT INTO chapter VALUES ('w', 'writing', 0);
		`)
		const continuing = budget('continuing', csv)
		expect(chapterImageBudget(database, 'w', continuing)).toBe(0)
		const send = vi.fn()
		await expect(
			projectSpend(database, continuing)(
				new Request('https://example.invalid/v1/images/generations', {
					method: 'POST',
					body: '{}',
				}),
				send,
			),
		).rejects.toThrow('超出工程预算')
		expect(send).not.toHaveBeenCalled()
		expect(
			database
				.prepare(
					'SELECT run_id, actual_tokens FROM spend_reservation ORDER BY id',
				)
				.all(),
		).toEqual([
			{ run_id: null, actual_tokens: null },
			{ run_id: null, actual_tokens: 11000 },
			{ run_id: null, actual_tokens: null },
			{ run_id: null, actual_tokens: 15000 },
			{ run_id: null, actual_tokens: 6000 },
		])
		await writeFile(
			csv,
			'2026-01-01,image,1,0,0,cassette recording (reserved output tokens)\n',
		)
		const fresh = budget('fresh', csv)
		expect(chapterImageBudget(database, 'w', fresh)).toBe(5)
		await writeFile(csv, '2026-01-01,image,1,7000,1,reservation\n')
		expect(chapterImageBudget(database, 'w', fresh)).toBe(5)
		expect(chapterImageBudget(database, 'w', budget('fresh', ''))).toBe(5)
		expect(
			chapterImageBudget(
				database,
				'w',
				budget('explicit-without-csv', undefined),
			),
		).toBe(0)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('a settled one-image Sunburst response frees two slots but unresolved calls keep all three', async () => {
	const run: RunBudget = {
		tokens: 200_000,
		images: 50,
		runId: 'staging',
		imageTokenReserve: 7000,
		modelBilling: sunburstBilling,
	}
	using database = new DatabaseSync(':memory:')
	database.exec(
		"CREATE TABLE chapter (work_id TEXT, status TEXT NOT NULL, published INTEGER NOT NULL DEFAULT 0); INSERT INTO chapter VALUES ('w', 'writing', 0)",
	)
	const request = () =>
		new Request('https://example.invalid/v1/images/generations', {
			method: 'POST',
			body: JSON.stringify({ model: 'gpt-image-2.6-sunburst', n: 1 }),
		})
	const budget = () => chapterImageBudget(database, 'w', run)
	const spend = projectSpend(database, run)
	expect(budget()).toBe(45)
	await spend(request(), async () => {
		expect(budget()).toBe(42)
		return Response.json({
			data: [{ b64_json: 'fixture' }],
			usage: { total_tokens: 7000 },
		})
	})
	expect(budget()).toBe(44)
	await spend(request(), async () => new Response(null, { status: 503 }))
	expect(budget()).toBe(41)
})

test.each([true, false])(
	'concurrent Sunburst admission waits for a live quote to settle (usable: %s)',
	async (usable) => {
		using database = new DatabaseSync(':memory:')
		const spend = projectSpend(database, {
			...caps(200_000, 4),
			modelBilling: sunburstBilling,
		})
		const request = () =>
			new Request('https://example.invalid/v1/images/generations', {
				method: 'POST',
				body: JSON.stringify({ model: 'gpt-image-2.6-sunburst', n: 1 }),
			})
		const entered = Promise.withResolvers<void>()
		const finish = Promise.withResolvers<void>()
		const success = () =>
			Response.json({
				data: [{ b64_json: 'fixture' }],
				usage: { total_tokens: 7000 },
			})
		const first = spend(request(), async () => {
			entered.resolve()
			await finish.promise
			return usable ? success() : new Response(null, { status: 503 })
		})
		await entered.promise
		const send = vi.fn(async () => success())
		const second = spend(request(), send).then(
			(response) => ({ response }),
			(error: unknown) => ({ error }),
		)
		await setImmediate()
		expect(send).not.toHaveBeenCalled()
		finish.resolve()
		await first
		if (usable) {
			expect(await second).toEqual({ response: expect.any(Response) })
			expect(send).toHaveBeenCalledOnce()
		} else {
			expect(await second).toEqual({ error: expect.any(Error) })
			expect(send).not.toHaveBeenCalled()
		}
	},
)

test('concurrent dispatch stops before the next reservation would cross the soft cutoff', async () => {
	const run: RunBudget = {
		tokens: 2_000_000,
		images: 50,
		softFraction: 0.8,
		modelBilling: { 'devin-swe-2-1': { outputOvershootFactor: 5 } },
	}
	const request = () =>
		new Request('https://example.invalid/v1/chat/completions', {
			method: 'POST',
			body: JSON.stringify({
				model: 'devin-swe-2-1',
				max_tokens: 48000,
				messages: [{ role: 'user', content: 'Rewrite a short image brief.' }],
			}),
		})
	using database = new DatabaseSync(':memory:')
	await projectSpend(database, run)(request(), async () =>
		Response.json({ usage: { total_tokens: 1083614 } }),
	)
	const send = vi.fn(async () => new Response(null, { status: 500 }))
	const outcomes = await Promise.allSettled(
		Array.from({ length: 3 }, () =>
			projectSpend(database, run)(request(), send),
		),
	)
	expect(send).toHaveBeenCalledTimes(2)
	expect(outcomes.filter(({ status }) => status === 'rejected')).toEqual([
		{
			status: 'rejected',
			reason: expect.objectContaining({
				message: expect.stringContaining('软停止线 1600000 tokens'),
			}),
		},
	])
	expect(
		database
			.prepare(
				'SELECT COUNT(*) AS rows, SUM(COALESCE(actual_tokens, tokens)) AS exposure FROM spend_reservation',
			)
			.get(),
	).toEqual({
		rows: 3,
		exposure: 1083614 + 2 * (await quoteSpend(request(), run)).tokens,
	})
})

test('Responses recording logs the full SQLite reservation before dispatch', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'novelive-spend-'))
	try {
		const usage = join(directory, 'usage.csv')
		using database = new DatabaseSync(':memory:')
		const fetch = vi.fn(async () => {
			const row = database
				.prepare('SELECT tokens, images FROM spend_reservation')
				.get()
			expect(row?.tokens).toBeGreaterThan(512)
			expect(await readFile(usage, 'utf8')).toContain(
				`,offline-responses,1,${row?.tokens},${row?.images},cassette recording (reserved tokens and images)\n`,
			)
			return Response.json({ usage: { input_tokens: 11, output_tokens: 19 } })
		})
		const dispatch = createReplayFetch({
			mode: 'record',
			directory,
			fetch,
			spend: projectSpend(database, caps(2000, 0)),
			usageCsv: usage,
		})
		await (
			await dispatch('https://example.invalid/v1/responses', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					model: 'offline-responses',
					max_output_tokens: 512,
					input: 'Hello',
				}),
			})
		).text()
		expect(fetch).toHaveBeenCalledOnce()
	} finally {
		await rm(directory, { recursive: true, force: true })
	}
})

test('each dispatch reserves again, failed attempts stay reserved, and terminal usage settles', async () => {
	vi.stubEnv('NL_REPLAY', '')
	using database = new DatabaseSync(':memory:')
	const send = vi
		.fn<typeof globalThis.fetch>()
		.mockResolvedValueOnce(
			new Response('data: {"usage":{"total_tokens":50}}\n\ndata: [DONE]\n\n', {
				headers: { 'content-type': 'text/event-stream' },
			}),
		)
		.mockRejectedValueOnce(new Error('disconnected after dispatch'))
	const dispatch = () =>
		createReplayFetch({
			fetch: send,
			spend: projectSpend(database, caps(2000, 0)),
		})('https://example.invalid/v1/chat/completions', {
			method: 'POST',
			body: JSON.stringify({
				max_tokens: 300,
				messages: [{ role: 'user', content: 'Same request on each attempt.' }],
			}),
		})
	await (await dispatch()).text()
	await expect(dispatch()).rejects.toThrow('disconnected after dispatch')
	await expect(dispatch()).rejects.toThrow('超出工程预算')
	expect(send).toHaveBeenCalledTimes(2)
	expect(
		database
			.prepare('SELECT actual_tokens FROM spend_reservation ORDER BY id')
			.all(),
	).toEqual([{ actual_tokens: 50 }, { actual_tokens: null }])
})

test.each([
	{
		input_tokens: 8,
		cache_creation_input_tokens: 9,
		cache_read_input_tokens: 3,
		output_tokens: 7,
	},
	{
		prompt_tokens: 20,
		prompt_tokens_details: { cached_tokens: 3, cache_write_tokens: 9 },
		completion_tokens: 7,
	},
])(
	'budget counts cache traffic once when the provider omits total_tokens: %j',
	async (usage) => {
		using database = new DatabaseSync(':memory:')
		await projectSpend(database, caps(2000, 0))(
			new Request('https://example.invalid/v1/chat/completions', {
				method: 'POST',
				body: JSON.stringify({
					max_tokens: 300,
					messages: [{ role: 'user', content: 'hi' }],
				}),
			}),
			async () => Response.json({ usage }),
		)
		expect(
			database.prepare('SELECT actual_tokens FROM spend_reservation').get(),
		).toEqual({ actual_tokens: 27 })
	},
)

test('a corrupt SSE data line is skipped: the stream continues and no usage is recorded for it', async () => {
	// Usage observation is a side-channel over the response bytes; a non-JSON
	// data line carries no usage sample and must not kill the stream the
	// consumer is reading.
	vi.stubEnv('NL_REPLAY', '')
	using database = new DatabaseSync(':memory:')
	const send = vi.fn<typeof globalThis.fetch>(
		async () =>
			new Response(
				'data: {not-json\n\ndata: {"usage":{"total_tokens":42}}\n\ndata: [DONE]\n\n',
				{
					headers: { 'content-type': 'text/event-stream' },
				},
			),
	)
	const response = await createReplayFetch({
		fetch: send,
		spend: projectSpend(database, caps(2000, 0)),
	})('https://example.invalid/v1/chat/completions', {
		method: 'POST',
		body: JSON.stringify({
			max_tokens: 300,
			messages: [{ role: 'user', content: 'hi' }],
		}),
	})
	// The consumer reads the body untouched; the corrupt line records nothing,
	// the valid usage line still settles the reservation.
	await expect(response.text()).resolves.toContain('{not-json')
	expect(
		database.prepare('SELECT actual_tokens FROM spend_reservation').get(),
	).toEqual({ actual_tokens: 42 })
})

test('a malformed JSON success body skips settlement but returns the response for the consumer to fail on', async () => {
	// The guard's clone parse is observability, not consumption: the caller
	// receives the corrupt response and its own parse of the original body
	// raises the error. The reservation stays unsettled at its reserved count.
	vi.stubEnv('NL_REPLAY', '')
	using database = new DatabaseSync(':memory:')
	const send = async () =>
		new Response('not json at all', {
			headers: { 'content-type': 'application/json' },
		})
	const response = await projectSpend(database, caps(2000, 0))(
		new Request('https://example.invalid/v1/chat/completions', {
			method: 'POST',
			body: JSON.stringify({
				max_tokens: 300,
				messages: [{ role: 'user', content: 'hi' }],
			}),
		}),
		send,
	)
	expect(response.status).toBe(200)
	// The consumer's own parse of the original body surfaces the corruption.
	await expect(response.json()).rejects.toThrow()
	expect(
		database.prepare('SELECT actual_tokens FROM spend_reservation').get(),
	).toEqual({ actual_tokens: null })
})

test('a plain-text definite rejection body still settles zero usage', async () => {
	// Non-JSON rejection bodies are a known shape (error pages, empty bodies):
	// they carry no reported usage, so the reservation settles to zero.
	using database = new DatabaseSync(':memory:')
	await projectSpend(database, caps(2_000_000, 50))(
		new Request('https://example.invalid/v1/chat/completions', {
			method: 'POST',
			body: JSON.stringify({
				max_tokens: 64,
				messages: [{ role: 'user', content: 'hi' }],
			}),
		}),
		async () => new Response('rejected', { status: 400 }),
	)
	expect(
		database.prepare('SELECT actual_tokens FROM spend_reservation').get(),
	).toEqual({ actual_tokens: 0 })
})

test.each([
	{ fault: 'upstream error', tokens: undefined },
	{ fault: 'cut after usage', tokens: 27 },
	{ fault: 'missing usage', tokens: undefined },
	{ fault: 'complete', tokens: 27 },
])(
	'a guarded recording settles reservations from streamed usage after $fault',
	async ({ fault, tokens }) => {
		const directory = await mkdtemp(join(tmpdir(), 'novelive-spend-'))
		try {
			using database = new DatabaseSync(':memory:')
			const frame = (data: unknown) =>
				new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`)
			const usage = {
				prompt_tokens: 20,
				completion_tokens: 7,
				total_tokens: 27,
			}
			const send = vi.fn<typeof globalThis.fetch>(async () => {
				if (fault === 'upstream error')
					return Response.json({}, { status: 503 })
				let first = true
				return new Response(
					new ReadableStream<Uint8Array>({
						pull(controller) {
							if (!first) {
								if (fault === 'cut after usage')
									controller.error(new TypeError('Connection terminated'))
								return
							}
							first = false
							if (fault === 'cut after usage') {
								controller.enqueue(frame({ choices: [], usage }))
								return
							}
							controller.enqueue(
								frame({
									choices: [
										{ delta: { content: 'OK' }, finish_reason: 'stop' },
									],
									...(tokens && { usage }),
								}),
							)
							controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'))
							controller.close()
						},
					}),
					{ headers: { 'content-type': 'text/event-stream' } },
				)
			})
			const fetch = createReplayFetch({
				mode: 'record',
				directory,
				fetch: send,
				spend: projectSpend(database, caps(10_000, 0)),
			})
			const response = await fetch(
				'https://example.invalid/v1/chat/completions',
				{
					method: 'POST',
					body: JSON.stringify({ messages: [], max_tokens: 32 }),
				},
			)
			await response.text().catch(() => {})
			expect(send).toHaveBeenCalledOnce()
			expect(
				database.prepare('SELECT actual_tokens FROM spend_reservation').all(),
			).toEqual([{ actual_tokens: tokens ?? null }])
		} finally {
			await rm(directory, { recursive: true, force: true })
		}
	},
)

test.each([false, true])(
	'the image timeout starts at dispatch, not while waiting for budget (times out: %s)',
	async (timesOut) => {
		vi.stubEnv('NL_REPLAY', '')
		using database = new DatabaseSync(':memory:')
		const admit = projectSpend(database, {
			...caps(200_000, 4),
			modelBilling: sunburstBilling,
		})
		const request = () =>
			new Request('https://example.invalid/v1/images/generations', {
				method: 'POST',
				body: JSON.stringify({ model: 'gpt-image-2.6-sunburst', n: 1 }),
			})
		const reply = () =>
			Response.json({
				data: [{ b64_json: Buffer.from('fixture').toString('base64') }],
				usage: { total_tokens: 7000 },
			})
		const held = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const first = admit(request(), async () => {
			held.resolve()
			await release.promise
			return reply()
		})
		await held.promise
		const admitted = Promise.withResolvers<void>()
		const dispatched = Promise.withResolvers<void>()
		const send = vi.fn(async (input: RequestInfo | URL) => {
			dispatched.resolve()
			if (!timesOut) return reply()
			const { signal } = input as Request
			return new Promise<Response>((_, reject) => {
				signal.addEventListener('abort', () => reject(signal.reason), {
					once: true,
				})
			})
		})
		const render = imageRenderer(
			{
				...configuration.models.image,
				model: 'gpt-image-2.6-sunburst',
				upscaleTier: 'anime',
			},
			{
				replay: {
					fetch: send,
					spend: (request, fetch) => {
						admitted.resolve()
						return admit(request, fetch)
					},
				},
			},
		)
		vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
		const deadline = vi
			.spyOn(AbortSignal, 'timeout')
			.mockImplementation((ms) => {
				const controller = new AbortController()
				setTimeout(
					() => controller.abort(new DOMException('Timed out', 'TimeoutError')),
					ms,
				)
				return controller.signal
			})
		try {
			const result = render('fixture', [], { width: 1024, height: 1024 }, false)
			const beforeRenderSettles = (milestone: Promise<void>, name: string) =>
				Promise.race([
					milestone,
					result.then(() => {
						throw new Error(`Image render finished before ${name}`)
					}),
				])
			await beforeRenderSettles(admitted.promise, 'budget admission')
			await setImmediate()
			await vi.advanceTimersByTimeAsync(300_001)
			expect(send).not.toHaveBeenCalled()
			expect(deadline).not.toHaveBeenCalled()
			release.resolve()
			await first
			await beforeRenderSettles(dispatched.promise, 'provider dispatch')
			expect(deadline).toHaveBeenCalledExactlyOnceWith(300_000)
			await vi.advanceTimersByTimeAsync(300_000)
			if (timesOut) {
				// A timeout leaves the original reservation outstanding without a second admission.
				await expect(result).resolves.toMatchObject({
					doNotRegenerate: true,
					error: { code: 'network' },
				})
				expect(send).toHaveBeenCalledTimes(1)
			} else {
				expect(await result).toEqual({ bytes: Buffer.from('fixture') })
				expect(send).toHaveBeenCalledTimes(1)
			}
			expect(
				database
					.prepare('SELECT actual_images FROM spend_reservation ORDER BY id')
					.all(),
			).toEqual(
				timesOut
					? [{ actual_images: 1 }, { actual_images: null }]
					: [{ actual_images: 1 }, { actual_images: 1 }],
			)
		} finally {
			release.resolve()
			deadline.mockRestore()
			vi.useRealTimers()
		}
	},
)

test('strict drawing replay consumes identical generation requests in recording order', async () => {
	const root = await mkdtemp(join(tmpdir(), 'm1b-draw-sequence-'))
	try {
		const config = {
			...configuration.models.image,
			baseUrl: 'https://relay.invalid/v1',
			model: 'gpt-image-2.6-sunburst',
			upscaleTier: 'anime' as const,
		}
		let next = 0
		const renderer = imageRenderer(config, {
			replay: {
				mode: 'record',
				directory: root,
				fetch: async () =>
					Response.json({
						data: [
							{
								b64_json: Buffer.from(`candidate-${++next}`).toString('base64'),
							},
						],
					}),
			},
		})
		const size = { width: 1024, height: 1024 }
		await renderer('same prompt', [], size, false)
		await renderer('same prompt', [], size, false)
		const reopen = () =>
			imageRenderer(config, {
				replay: { mode: 'strict', directory: root },
			})
		for (const render of [reopen(), reopen()]) {
			await expect(render('same prompt', [], size, false)).resolves.toEqual({
				bytes: Buffer.from('candidate-1'),
			})
			await expect(render('same prompt', [], size, false)).resolves.toEqual({
				bytes: Buffer.from('candidate-2'),
			})
		}
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})

test('exhausted image and token caps block image edits, generation, and visual review', async () => {
	vi.stubEnv('NL_REPLAY', '')
	using database = new DatabaseSync(':memory:')
	const fetch = vi
		.fn<typeof globalThis.fetch>()
		.mockRejectedValue(new Error('The provider must not be called'))
	const replay = { fetch, spend: projectSpend(database, caps(0, 0)) }
	const image = imageRenderer(
		{
			...configuration.models.image,
			baseUrl: 'https://api.openai.com/v1',
			apiKey: 'fixture',
			model: 'gpt-image-2.6-sunburst',
			upscaleTier: 'anime',
		},
		{ replay },
	)
	const size = { width: 1024, height: 1024 }
	await expect(image('first', [], size, false)).rejects.toThrow('超出工程预算')
	await expect(
		image('edit', [Buffer.from('fixture')], size, false),
	).rejects.toThrow('超出工程预算')
	const stream = createTextStream({ fetch: createReplayFetch(replay) })
	const visualResult = await stream(
		buildTextModel({ ...configuration.models.visual, vision: true }),
		normalizeContext({
			messages: [
				{
					role: 'user',
					content: [{ type: 'text', text: 'review' }],
					timestamp: Date.now(),
				},
			],
		}),
		{ apiKey: configuration.models.visual.apiKey },
	).result()
	expect(visualResult.stopReason).toBe('error')
	expect(visualResult.errorMessage).toContain('超出工程预算')
	expect(fetch).not.toHaveBeenCalled()
})

test.each(['generations', 'edits'])(
	'Sunburst %s reserve for three outputs per requested image',
	async (route) => {
		const run: RunBudget = {
			tokens: 200_000,
			images: 2,
			imageTokenReserve: 7000,
			modelBilling: sunburstBilling,
		}
		const request = () => {
			const body = new FormData()
			body.set('model', 'gpt-image-2.6-sunburst')
			body.set('n', '1')
			body.append('image[]', new Blob(['first']), 'first.png')
			body.append('image[]', new Blob(['second']), 'second.png')
			return new Request(`https://example.invalid/v1/images/${route}`, {
				method: 'POST',
				body:
					route === 'edits'
						? body
						: JSON.stringify({ n: 1, model: 'gpt-image-2.6-sunburst' }),
			})
		}
		using database = new DatabaseSync(':memory:')
		const send = vi.fn(async () =>
			Response.json({
				data: Array.from({ length: 3 }, () => ({ b64_json: 'fixture' })),
				usage: { total_tokens: 30_509 },
			}),
		)
		await expect(projectSpend(database, run)(request(), send)).rejects.toThrow(
			'超出工程预算',
		)
		expect(send).not.toHaveBeenCalled()
		await projectSpend(database, { ...run, images: 3 })(request(), send)
		expect(send).toHaveBeenCalledOnce()
		expect(
			database
				.prepare(
					'SELECT tokens, images, actual_tokens, actual_images FROM spend_reservation',
				)
				.all(),
		).toEqual([
			{ tokens: 31_000, images: 3, actual_tokens: 30_509, actual_images: 3 },
		])
		expect(
			await quoteSpend(request(), { ...run, imageTokenReserve: 12_000 }),
		).toEqual({
			tokens: 36_000,
			images: 3,
		})
	},
)

test('image reservations settle the returned image count and any measured token usage', async () => {
	vi.stubEnv('NL_REPLAY', '')
	using database = new DatabaseSync(':memory:')
	const send = vi.fn<typeof globalThis.fetch>().mockImplementation(async () =>
		Response.json({
			data: [{ b64_json: 'fixture' }],
			usage: { input_tokens: 10, output_tokens: 20 },
		}),
	)
	const dispatch = (n: number) =>
		createReplayFetch({
			fetch: send,
			spend: projectSpend(database, caps(200_000, 2)),
		})('https://example.invalid/v1/images/generations', {
			method: 'POST',
			body: JSON.stringify({ n }),
		})
	await dispatch(2)
	await dispatch(1)
	await expect(dispatch(1)).rejects.toThrow('超出工程预算')
	expect(send).toHaveBeenCalledTimes(2)
	expect(
		database
			.prepare('SELECT actual_tokens, actual_images FROM spend_reservation')
			.all(),
	).toEqual([
		{ actual_tokens: 30, actual_images: 1 },
		{ actual_tokens: 30, actual_images: 1 },
	])
})

test.each(['response.completed', 'response.incomplete'])(
	'quotes Responses requests and settles from terminal %s usage without a DONE marker',
	async (type) => {
		vi.stubEnv('NL_REPLAY', '')
		using database = new DatabaseSync(':memory:')
		const send = vi
			.fn<typeof globalThis.fetch>()
			.mockImplementation(
				async () =>
					new Response(
						`data: ${JSON.stringify({ type, response: { usage: { input_tokens: 11, output_tokens: 19 } } })}\n\n`,
						{ headers: { 'content-type': 'text/event-stream' } },
					),
			)
		const dispatch = createReplayFetch({
			fetch: send,
			spend: projectSpend(database, caps(2500, 0)),
		})
		const request = (max_output_tokens: number) =>
			dispatch('https://example.invalid/v1/responses', {
				method: 'POST',
				body: JSON.stringify({
					max_output_tokens,
					input: [
						{ role: 'user', content: [{ type: 'input_text', text: 'Hello' }] },
					],
				}),
			})
		await expect(request(2000)).rejects.toThrow('超出工程预算')
		expect(send).not.toHaveBeenCalled()
		for (let i = 0; i < 2; i++) await (await request(500)).text()
		expect(send).toHaveBeenCalledTimes(2)
		expect(
			database.prepare('SELECT actual_tokens FROM spend_reservation').all(),
		).toEqual([{ actual_tokens: 30 }, { actual_tokens: 30 }])
	},
)
