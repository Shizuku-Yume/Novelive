import { describe, expect, test } from 'vitest'
import {
	enrichModelsWithOpenRouter,
	matchOpenRouterEntry,
	type OpenRouterModelEntry,
} from '../../packages/creator/src/models/catalog/openrouter'

const sampleCatalog: OpenRouterModelEntry[] = [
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
		id: 'google/gemini-3.8-flash',
		context_length: 1_048_576,
		top_provider: { max_completion_tokens: 65_536 },
		architecture: { input_modalities: ['text', 'image', 'audio'] },
	},
	{
		id: 'cognition/devin-swe-2-1-1017',
		context_length: 1_048_576,
		top_provider: { max_completion_tokens: 393_216 },
		architecture: { input_modalities: ['text'] },
	},
	{
		id: 'cognition/devin-swe-2-1',
		context_length: 1_048_576,
		top_provider: { max_completion_tokens: 65_536 },
		architecture: { input_modalities: ['text', 'image'] },
	},
]

describe('OpenRouter model catalog enrichment', () => {
	test('matches vendor-stripped, hyphen/dot normalized, and canonical entries over :batch variants', () => {
		expect(matchOpenRouterEntry('deepseek-v4-1-flash', sampleCatalog)?.id).toBe(
			'deepseek/deepseek-v4.1-flash',
		)
		expect(matchOpenRouterEntry('gemini-3.8-flash', sampleCatalog)?.id).toBe(
			'google/gemini-3.8-flash',
		)
		expect(matchOpenRouterEntry('deepseek-v4.1-flash', sampleCatalog)?.id).toBe(
			'deepseek/deepseek-v4.1-flash',
		)
		expect(
			matchOpenRouterEntry('deepseek-v4-1-flash-20260401', sampleCatalog)?.id,
		).toBe('deepseek/deepseek-v4.1-flash')
		expect(
			matchOpenRouterEntry('unknown-custom-model-xyz', sampleCatalog),
		).toBeUndefined()
	})

	test('enriches context window, max output tokens, and vision from OpenRouter payload', async () => {
		const fakeFetch: typeof fetch = async () =>
			new Response(JSON.stringify({ data: sampleCatalog }), {
				status: 200,
				headers: { 'content-type': 'application/json' },
			})
		const { results } = await enrichModelsWithOpenRouter(
			[
				{ id: '1', name: 'deepseek-v4.1-flash' },
				{ id: '2', name: 'gemini-3.8-flash' },
				{ id: '3', name: 'totally-unknown-xyz-999' },
			],
			{ fetch: fakeFetch, bypassCache: true },
		)
		expect(results).toEqual([
			{
				id: '1',
				matched: true,
				matchedId: 'deepseek/deepseek-v4.1-flash',
				contextWindow: 1_000_000,
				maxOutputTokens: 128_000,
				vision: true,
			},
			{
				id: '2',
				matched: true,
				matchedId: 'google/gemini-3.8-flash',
				contextWindow: 1_048_576,
				maxOutputTokens: 65_536,
				vision: true,
			},
			{
				id: '3',
				matched: false,
			},
		])
	})
})
