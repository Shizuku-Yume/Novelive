import { describe, expect, test } from 'vitest'
import {
	enrichModelsWithOpenRouter,
	matchOpenRouterEntry,
	type OpenRouterModelEntry,
} from '../../packages/creator/src/models/catalog/openrouter'

const sampleCatalog: OpenRouterModelEntry[] = [
	{
		id: 'anthropic/claude-sonnet-5.5:batch',
		context_length: 1_000_000,
		top_provider: { max_completion_tokens: 128_000 },
		architecture: { input_modalities: ['text', 'image'] },
	},
	{
		id: 'anthropic/claude-sonnet-5.5',
		context_length: 1_000_000,
		top_provider: { max_completion_tokens: 128_000 },
		architecture: { input_modalities: ['text', 'image', 'file'] },
	},
	{
		id: 'google/gemini-4-hydrogen',
		context_length: 1_048_576,
		top_provider: { max_completion_tokens: 65_536 },
		architecture: { input_modalities: ['text', 'image', 'audio'] },
	},
	{
		id: 'deepseek/deepseek-v4.1-flash-1017',
		context_length: 1_048_576,
		top_provider: { max_completion_tokens: 393_216 },
		architecture: { input_modalities: ['text'] },
	},
	{
		id: 'deepseek/deepseek-v4.1-flash',
		context_length: 1_048_576,
		top_provider: { max_completion_tokens: 65_536 },
		architecture: { input_modalities: ['text', 'image'] },
	},
]

describe('OpenRouter model catalog enrichment', () => {
	test('matches vendor-stripped, hyphen/dot normalized, and canonical entries over :batch variants', () => {
		expect(matchOpenRouterEntry('claude-sonnet-5-5', sampleCatalog)?.id).toBe(
			'anthropic/claude-sonnet-5.5',
		)
		expect(matchOpenRouterEntry('gemini-4-hydrogen', sampleCatalog)?.id).toBe(
			'google/gemini-4-hydrogen',
		)
		expect(matchOpenRouterEntry('deepseek-v4.1-flash', sampleCatalog)?.id).toBe(
			'deepseek/deepseek-v4.1-flash',
		)
		expect(
			matchOpenRouterEntry('claude-sonnet-5-5-20260401', sampleCatalog)?.id,
		).toBe('anthropic/claude-sonnet-5.5')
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
				{ id: '1', name: 'claude-sonnet-5-5' },
				{ id: '2', name: 'gemini-4-hydrogen' },
				{ id: '3', name: 'totally-unknown-xyz-999' },
			],
			{ fetch: fakeFetch, bypassCache: true },
		)
		expect(results).toEqual([
			{
				id: '1',
				matched: true,
				matchedId: 'anthropic/claude-sonnet-5.5',
				contextWindow: 1_000_000,
				maxOutputTokens: 128_000,
				vision: true,
			},
			{
				id: '2',
				matched: true,
				matchedId: 'google/gemini-4-hydrogen',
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
