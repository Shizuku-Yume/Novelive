import { compile } from '@earendil-works/pi-schema'
import { describe, expect, test } from 'vitest'
import { commands } from '../../packages/creator/src/contract'
import { enrichModels } from '../../packages/creator/src/models/catalog/enrich'
import type { ModelsDevCatalog } from '../../packages/creator/src/models/catalog/models-dev'
import {
	matchOpenRouterEntry,
	type OpenRouterModelEntry,
} from '../../packages/creator/src/models/catalog/openrouter'

const openRouterCatalog: OpenRouterModelEntry[] = [
	{
		id: 'deepseek/deepseek-v4.1-flash:batch',
		context_length: 1_000_000,
		top_provider: { max_completion_tokens: 128_000 },
		architecture: { input_modalities: ['text', 'image'] },
	},
	{
		id: 'deepseek/deepseek-v4.1-flash',
		context_length: 1_000_000,
		top_provider: { max_completion_tokens: 128_000 },
		architecture: { input_modalities: ['text', 'image', 'file'] },
	},
	{
		id: 'cognition/devin-swe-2-1',
		context_length: 1_048_576,
		top_provider: { max_completion_tokens: 65_536 },
		architecture: { input_modalities: ['text', 'image'] },
	},
]

/**
 * Small hand-made models.dev fixture. `mygateway` is the endpoint provider
 * the user's base URL host matches; `deepseek` is the lab provider; `othernet`
 * and `thirdhost` carry the same bare model ids with conflicting or agreeing
 * fields for the cross-provider consensus tests.
 */
const modelsDevFixture: ModelsDevCatalog = {
	mygateway: {
		id: 'mygateway',
		api: 'https://api.mygateway.example/v1',
		models: {
			'deepseek-v4.1-flash': {
				id: 'deepseek-v4.1-flash',
				limit: { context: 512_000, output: 32_000 },
				modalities: { input: ['text'], output: ['text'] },
			},
		},
	},
	deepseek: {
		id: 'deepseek',
		api: 'https://api.deepseek.com',
		models: {
			'deepseek-v4.1-flash': {
				id: 'deepseek-v4.1-flash',
				limit: { context: 128_000, output: 8_000 },
				modalities: { input: ['text', 'image'], output: ['text'] },
			},
		},
	},
	othernet: {
		id: 'othernet',
		api: 'https://othernet.example/v1',
		models: {
			'deepseek/deepseek-v4.1-flash': {
				id: 'deepseek/deepseek-v4.1-flash',
				limit: { context: 128_000, output: 16_000 },
				modalities: { input: ['text', 'image'], output: ['text'] },
			},
			'devin-swe-2-1': {
				id: 'devin-swe-2-1',
				limit: { context: 1_048_576, output: 65_536 },
				modalities: { input: ['text', 'image'], output: ['text'] },
			},
		},
	},
	thirdhost: {
		id: 'thirdhost',
		api: 'https://thirdhost.example/v1',
		models: {
			'deepseek/deepseek-v4.1-flash': {
				id: 'deepseek/deepseek-v4.1-flash',
				limit: { context: 128_000, output: 16_000 },
				modalities: { input: ['text', 'image'], output: ['text'] },
			},
			'devin-swe-2-1': {
				id: 'devin-swe-2-1',
				limit: { context: 1_048_576, output: 32_768 },
				modalities: { input: ['text', 'image'], output: ['text'] },
			},
		},
	},
}

function jsonResponse(payload: unknown, status = 200): Response {
	return new Response(JSON.stringify(payload), {
		status,
		headers: { 'content-type': 'application/json' },
	})
}

/**
 * Injected fetch routing by URL: the two catalog endpoints are served the
 * given payloads (or failures) without any network access.
 */
function routerFetch(routes: {
	openrouter?: Response | (() => Promise<Response>)
	modelsdev?: Response | (() => Promise<Response>)
}): typeof fetch {
	return (async (input: RequestInfo | URL) => {
		const url = String(input)
		if (url.includes('openrouter.ai')) {
			if (!routes.openrouter) throw new Error('openrouter unreachable')
			const out = routes.openrouter
			return typeof out === 'function' ? out() : out.clone()
		}
		if (url.includes('models.dev')) {
			if (!routes.modelsdev) throw new Error('models.dev unreachable')
			const out = routes.modelsdev
			return typeof out === 'function' ? out() : out.clone()
		}
		throw new Error(`unexpected URL ${url}`)
	}) as typeof fetch
}

const enrichOptions = {
	providerBaseUrl: 'https://api.mygateway.example/v1',
	bypassCache: true,
}

describe('matchOpenRouterEntry exact matching', () => {
	test('matches exact full id and vendor-stripped id, preferring non-variant entries', () => {
		expect(
			matchOpenRouterEntry('deepseek/deepseek-v4.1-flash', openRouterCatalog)
				?.id,
		).toBe('deepseek/deepseek-v4.1-flash')
		expect(
			matchOpenRouterEntry('deepseek-v4.1-flash', openRouterCatalog)?.id,
		).toBe('deepseek/deepseek-v4.1-flash')
		expect(
			matchOpenRouterEntry('unknown-custom-model-xyz', openRouterCatalog),
		).toBeUndefined()
	})

	test('dot/dash-folded queries no longer match (former level 3)', () => {
		// `deepseek-v4-1-flash` differs from the catalog id only by a folded dot;
		// the old normalizeModelKey heuristic matched it, exact matching does not.
		expect(
			matchOpenRouterEntry('deepseek-v4-1-flash', openRouterCatalog),
		).toBeUndefined()
		expect(
			matchOpenRouterEntry('gemini-3-8-flash', [
				{ id: 'google/gemini-3.8-flash', context_length: 1_048_576 },
			]),
		).toBeUndefined()
	})

	test('date or release suffixed queries no longer match (former level 4)', () => {
		expect(
			matchOpenRouterEntry(
				'deepseek/deepseek-v4.1-flash-20260401',
				openRouterCatalog,
			),
		).toBeUndefined()
		expect(
			matchOpenRouterEntry('devin-swe-2-1-preview', openRouterCatalog),
		).toBeUndefined()
	})
})

describe('enrichModels source precedence', () => {
	test('endpoint match beats OpenRouter for every field it fills', async () => {
		const { results } = await enrichModels(
			[{ id: '1', name: 'deepseek-v4.1-flash' }],
			{
				...enrichOptions,
				fetch: routerFetch({
					openrouter: jsonResponse({ data: openRouterCatalog }),
					modelsdev: jsonResponse(modelsDevFixture),
				}),
			},
		)
		expect(results).toEqual([
			{
				id: '1',
				matched: true,
				matchedId: 'deepseek-v4.1-flash',
				sources: ['models.dev', 'builtin'],
				thinkingLevels: ['low', 'high', 'max'],
				contextWindow: 512_000,
				maxOutputTokens: 32_000,
				vision: false,
			},
		])
	})

	test('lab match fills fields the endpoint match leaves empty and beats OpenRouter', async () => {
		// Query with a vendor prefix that is a models.dev provider id; the
		// endpoint provider does not carry the vendored id, so the lab entry
		// (deepseek provider, bare key) is the highest-precedence match — and
		// outranks the OpenRouter entry, which disagrees on every field.
		const { results } = await enrichModels(
			[{ id: '1', name: 'deepseek/deepseek-v4.1-flash' }],
			{
				...enrichOptions,
				fetch: routerFetch({
					openrouter: jsonResponse({ data: openRouterCatalog }),
					modelsdev: jsonResponse({
						deepseek: modelsDevFixture.deepseek,
					}),
				}),
			},
		)
		expect(results).toEqual([
			{
				id: '1',
				matched: true,
				matchedId: 'deepseek-v4.1-flash',
				sources: ['models.dev', 'builtin'],
				thinkingLevels: ['low', 'high', 'max'],
				contextWindow: 128_000,
				maxOutputTokens: 8_000,
				vision: true,
			},
		])
	})

	test('cross-provider agreement fills a field only when all candidates agree', async () => {
		// `devin-swe-2-1` exists in two providers with the same context window
		// but different max output: only the latter gets the private-model default.
		const fixture: ModelsDevCatalog = {
			othernet: modelsDevFixture.othernet,
			thirdhost: modelsDevFixture.thirdhost,
		}
		const { results } = await enrichModels(
			[{ id: '1', name: 'devin-swe-2-1' }],
			{
				...enrichOptions,
				fetch: routerFetch({
					openrouter: jsonResponse({ data: [] }),
					modelsdev: jsonResponse(fixture),
				}),
			},
		)
		const hit = results[0]
		expect(hit.matched).toBe(true)
		expect(hit.contextWindow).toBe(1_048_576)
		expect(hit.maxOutputTokens).toBe(65_536)
		expect(hit.vision).toBe(true)
		expect(hit.sources).toContain('models.dev')
	})

	test('per-field precedence: OpenRouter wins over cross-provider consensus, builtin is last resort', async () => {
		// gemini-3.8-flash is a pi-ai built-in; here OpenRouter fills the
		// context window while cross-provider models.dev fills nothing because
		// the two hosting providers disagree, so max output falls to builtin.
		const disagreeing: ModelsDevCatalog = {
			hosta: {
				id: 'hosta',
				api: 'https://hosta.example/v1',
				models: {
					'gemini-3.8-flash': {
						id: 'gemini-3.8-flash',
						limit: { context: 1_048_576, output: 65_536 },
						modalities: { input: ['text', 'image'], output: ['text'] },
					},
				},
			},
			hostb: {
				id: 'hostb',
				api: 'https://hostb.example/v1',
				models: {
					'gemini-3.8-flash': {
						id: 'gemini-3.8-flash',
						limit: { context: 1_048_576, output: 128_000 },
						modalities: { input: ['text', 'image'], output: ['text'] },
					},
				},
			},
		}
		const { results } = await enrichModels(
			[{ id: '1', name: 'gemini-3.8-flash' }],
			{
				...enrichOptions,
				fetch: routerFetch({
					openrouter: jsonResponse({ data: [] }),
					modelsdev: jsonResponse(disagreeing),
				}),
			},
		)
		const hit = results[0]
		expect(hit.matched).toBe(true)
		// Context agrees across providers (1_048_576) so models.dev fills it.
		expect(hit.contextWindow).toBe(1_048_576)
		// Max output disagrees (65_536 vs 128_000): neither models.dev nor
		// OpenRouter fills it, so the pi-ai built-in catalog is the source.
		expect(hit.sources).toEqual(['models.dev', 'builtin'])
		expect(hit.maxOutputTokens).toBe(64_000)
		expect(hit.vision).toBe(true)
	})

	test('sources report names every distinct source that filled a field', async () => {
		// Endpoint match supplies context/output but reports vision=false;
		// only the missing effort levels come from pi-ai.
		const { results } = await enrichModels(
			[{ id: '1', name: 'deepseek-v4.1-flash' }],
			{
				...enrichOptions,
				fetch: routerFetch({
					openrouter: jsonResponse({ data: openRouterCatalog }),
					modelsdev: jsonResponse(modelsDevFixture),
				}),
			},
		)
		expect(results[0].sources).toEqual(['models.dev', 'builtin'])
	})

	test('max output is clamped to the context window', async () => {
		const clampFixture: ModelsDevCatalog = {
			mygateway: {
				id: 'mygateway',
				api: 'https://api.mygateway.example/v1',
				models: {
					'devin-swe-2-1': {
						id: 'devin-swe-2-1',
						limit: { context: 8_192, output: 1_000_000 },
						modalities: { input: ['text'], output: ['text'] },
					},
				},
			},
		}
		const { results } = await enrichModels(
			[{ id: '1', name: 'devin-swe-2-1' }],
			{
				...enrichOptions,
				fetch: routerFetch({
					openrouter: jsonResponse({ data: [] }),
					modelsdev: jsonResponse(clampFixture),
				}),
			},
		)
		expect(results[0].contextWindow).toBe(8_192)
		expect(results[0].maxOutputTokens).toBe(8_192)
	})

	test('92 · explicit unsupported beats defaults; missing capacities are filled independently', async () => {
		const { results } = await enrichModels(
			['relay-a', 'relay-b', 'gpt-4o'].map((name) => ({ id: name, name })),
			{
				...enrichOptions,
				fetch: routerFetch({
					openrouter: jsonResponse({
						data: [
							{
								id: 'relay-b',
								supported_parameters: ['temperature'],
								context_length: 128_000,
							},
						],
					}),
					modelsdev: jsonResponse({
						relay: {
							id: 'relay',
							api: enrichOptions.providerBaseUrl,
							models: {
								'relay-a': {
									id: 'relay-a',
									reasoning: false,
									limit: { output: 4096 },
								},
							},
						},
					}),
				}),
			},
		)
		expect(results).toMatchObject([
			{ thinkingLevels: [], contextWindow: 262_144, maxOutputTokens: 4096 },
			{ thinkingLevels: [], contextWindow: 128_000, maxOutputTokens: 65_536 },
			{ thinkingLevels: [], contextWindow: 128_000, maxOutputTokens: 16_384 },
		])
	})

	test('unmatched models report matched: false and no sources', async () => {
		const { results } = await enrichModels(
			[{ id: '1', name: 'totally-unknown-xyz-999' }],
			{
				...enrichOptions,
				fetch: routerFetch({
					openrouter: jsonResponse({ data: openRouterCatalog }),
					modelsdev: jsonResponse(modelsDevFixture),
				}),
			},
		)
		expect(results).toEqual([
			{
				id: '1',
				matched: false,
				contextWindow: 262_144,
				maxOutputTokens: 65_536,
				thinkingLevels: ['low', 'medium', 'high'],
			},
		])
	})
})

describe('enrichModels failure semantics', () => {
	test('one failing source yields partial results with failedSources', async () => {
		const { results, failedSources } = await enrichModels(
			[{ id: '1', name: 'devin-swe-2-1' }],
			{
				...enrichOptions,
				fetch: routerFetch({
					openrouter: jsonResponse({ data: openRouterCatalog }),
					// models.dev absent: the router throws for it.
				}),
			},
		)
		expect(results[0].matched).toBe(true)
		expect(results[0].sources).toEqual(['openrouter'])
		expect(failedSources).toHaveLength(1)
		expect(failedSources?.[0].source).toBe('models.dev')
		expect(failedSources?.[0].message).toBeTruthy()
	})

	test('an HTTP error counts as a failure for that source', async () => {
		const { failedSources } = await enrichModels(
			[{ id: '1', name: 'devin-swe-2-1' }],
			{
				...enrichOptions,
				fetch: routerFetch({
					openrouter: jsonResponse({ data: openRouterCatalog }),
					modelsdev: jsonResponse({}, 500),
				}),
			},
		)
		expect(failedSources?.[0].source).toBe('models.dev')
		expect(failedSources?.[0].message).toContain('500')
	})

	test('a malformed payload counts as a failure for that source', async () => {
		const { results, failedSources } = await enrichModels(
			[{ id: '1', name: 'devin-swe-2-1' }],
			{
				...enrichOptions,
				fetch: routerFetch({
					openrouter: jsonResponse({ unexpected: true }),
					modelsdev: jsonResponse(modelsDevFixture),
				}),
			},
		)
		expect(failedSources?.some(({ source }) => source === 'openrouter')).toBe(
			true,
		)
		// models.dev still fills the model.
		expect(results[0].matched).toBe(true)
	})

	test('a malformed models.dev payload counts as a failure', async () => {
		const { failedSources } = await enrichModels(
			[{ id: '1', name: 'devin-swe-2-1' }],
			{
				...enrichOptions,
				fetch: routerFetch({
					openrouter: jsonResponse({ data: openRouterCatalog }),
					modelsdev: jsonResponse(['not', 'an', 'object']),
				}),
			},
		)
		expect(failedSources?.some(({ source }) => source === 'models.dev')).toBe(
			true,
		)
	})

	test('offline additions retain known limits and fill missing private model fields', async () => {
		const { results, failedSources } = await enrichModels(
			[
				{ id: '1', name: 'gpt-4o' },
				{ id: '2', name: 'unknown-relay-model' },
			],
			{ ...enrichOptions, fetch: routerFetch({}) },
		)
		expect(failedSources?.map(({ source }) => source).sort()).toEqual([
			'models.dev',
			'openrouter',
		])
		expect(results).toMatchObject([
			{
				matched: true,
				contextWindow: 128000,
				maxOutputTokens: 16384,
				thinkingLevels: [],
			},
			{
				matched: false,
				contextWindow: 262144,
				maxOutputTokens: 65536,
				thinkingLevels: ['low', 'medium', 'high'],
			},
		])
	})

	test('an unparseable provider base URL throws invalid_config naming the URL', async () => {
		await expect(
			enrichModels([{ id: '1', name: 'devin-swe-2-1' }], {
				...enrichOptions,
				providerBaseUrl: 'not a url',
				fetch: routerFetch({
					openrouter: jsonResponse({ data: openRouterCatalog }),
					modelsdev: jsonResponse(modelsDevFixture),
				}),
			}),
		).rejects.toMatchObject({
			code: 'invalid_config',
			message: expect.stringContaining('not a url'),
		})
	})

	test('cancellation throws cancelled', async () => {
		const controller = new AbortController()
		controller.abort()
		await expect(
			enrichModels([{ id: '1', name: 'devin-swe-2-1' }], {
				...enrichOptions,
				signal: controller.signal,
				fetch: routerFetch({
					openrouter: jsonResponse({ data: openRouterCatalog }),
					modelsdev: jsonResponse(modelsDevFixture),
				}),
			}),
		).rejects.toMatchObject({ code: 'cancelled' })
	})
})

describe('enrichModels contract output validation', () => {
	test('results and failedSources pass the strict command output schema', async () => {
		const output = await enrichModels(
			[
				{ id: '1', name: 'deepseek-v4.1-flash' },
				{ id: '2', name: 'totally-unknown-xyz-999' },
			],
			{
				...enrichOptions,
				fetch: routerFetch({
					openrouter: jsonResponse({ data: openRouterCatalog }),
					// models.dev failing exercises the failedSources branch.
				}),
			},
		)
		const validate = compile(commands['model.enrichModels'].output)
		expect(validate.check(output)).toBe(true)
		// The schema is strict: unknown sources or extra keys are rejected.
		expect(
			validate.check({
				...output,
				results: [
					{
						id: '1',
						matched: true,
						sources: ['not-a-source'],
					},
				],
			}),
		).toBe(false)
	})
})
