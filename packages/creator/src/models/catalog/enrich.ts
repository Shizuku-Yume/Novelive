import { defaultContextWindow, defaultMaxOutputTokens } from '../../config'
import {
	type CrewTextCompat,
	type CrewTextFormat,
	catalogModel,
	defaultThinkingLevels,
	supportedLevels,
} from '../../infra/config'
import {
	clampMaxOutput,
	type EnrichedModelResult,
	type EnrichSource,
	type FailedSource,
	MIN_CONTEXT_WINDOW,
	type ModelCapabilities,
	toPositiveInt,
} from './match'
import {
	fetchModelsDevCatalog,
	type ModelsDevCatalog,
	matchModelsDevEntry,
} from './models-dev'
import {
	extractOpenRouterCapabilities,
	fetchOpenRouterCatalog,
	matchOpenRouterEntry,
	type OpenRouterModelEntry,
} from './openrouter'

type Wire = { format: CrewTextFormat; compat: CrewTextCompat }

/**
 * Exact-only match against the pi-ai built-in catalog: full id, then
 * vendor-stripped id. No key normalization — a name that differs from the
 * catalog id by punctuation does not match.
 */
function matchBuiltinCatalog(
	model: string,
	wire: Wire,
): ModelCapabilities | undefined {
	const hit = catalogModel({ model, ...wire })
	if (!hit) return undefined
	const contextWindow = toPositiveInt(hit.contextWindow, MIN_CONTEXT_WINDOW)
	const maxOutputTokens = clampMaxOutput(
		toPositiveInt(hit.maxTokens, 1),
		contextWindow,
	)
	const vision = Array.isArray(hit.input)
		? hit.input.includes('image')
		: undefined
	return {
		matchedId: hit.id,
		thinkingLevels: supportedLevels(hit, wire.format),
		...(contextWindow !== undefined ? { contextWindow } : {}),
		...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
		...(vision !== undefined ? { vision } : {}),
	}
}

interface SourceData {
	openrouter?: OpenRouterModelEntry[]
	modelsDev?: ModelsDevCatalog
}

/**
 * Per-field source precedence, highest first:
 *   models.dev endpoint → models.dev lab → OpenRouter → models.dev
 *   cross-provider consensus → pi-ai built-in.
 * Every filled field records which source filled it; `matchedId` comes from
 * the highest-precedence source that matched at all.
 */
function enrichOne(
	model: { id: string; name: string },
	data: SourceData,
	providerHost: string | undefined,
	wire: Wire,
): EnrichedModelResult {
	const modelName = model.name
	const layers: {
		source: EnrichSource
		caps: ModelCapabilities | undefined
	}[] = []

	const modelsDev = data.modelsDev
		? matchModelsDevEntry(modelName, data.modelsDev, providerHost)
		: undefined
	const openrouterHit = data.openrouter
		? matchOpenRouterEntry(modelName, data.openrouter)
		: undefined
	layers.push({ source: 'models.dev', caps: modelsDev?.endpoint })
	layers.push({ source: 'models.dev', caps: modelsDev?.lab })
	layers.push({
		source: 'openrouter',
		caps: openrouterHit
			? extractOpenRouterCapabilities(openrouterHit)
			: undefined,
	})
	layers.push({ source: 'models.dev', caps: modelsDev?.cross })
	layers.push({ source: 'builtin', caps: matchBuiltinCatalog(modelName, wire) })

	const present = layers.filter(
		(layer): layer is { source: EnrichSource; caps: ModelCapabilities } =>
			layer.caps !== undefined,
	)

	const fieldSources: EnrichSource[] = []
	const pick = <
		K extends 'contextWindow' | 'maxOutputTokens' | 'vision' | 'thinkingLevels',
	>(
		key: K,
	): ModelCapabilities[K] | undefined => {
		for (const layer of present) {
			const value = layer.caps[key]
			if (value !== undefined) {
				fieldSources.push(layer.source)
				return value
			}
		}
		return undefined
	}

	const contextWindow = pick('contextWindow') ?? defaultContextWindow
	const maxOutputTokens = Math.min(
		pick('maxOutputTokens') ?? defaultMaxOutputTokens,
		contextWindow,
	)
	const vision = pick('vision')
	const thinkingLevels = pick('thinkingLevels') ?? defaultThinkingLevels
	const sources = [...new Set(fieldSources)]
	return {
		id: model.id,
		matched: present.length > 0,
		...(present.length ? { matchedId: present[0].caps.matchedId } : {}),
		...(sources.length > 0 ? { sources } : {}),
		contextWindow,
		maxOutputTokens,
		thinkingLevels,
		...(vision !== undefined ? { vision } : {}),
	}
}

function errorMessage(error: unknown): string {
	if (
		error &&
		typeof error === 'object' &&
		'message' in error &&
		typeof error.message === 'string'
	) {
		return error.message
	}
	return error instanceof Error ? error.message : String(error)
}

function isCancellation(error: unknown, signal: AbortSignal | undefined) {
	if (signal?.aborted) return true
	if (!error || typeof error !== 'object' || !('code' in error)) return false
	return error.code === 'cancelled'
}

/**
 * Fetches both catalogs concurrently and fills model capabilities per field
 * by source precedence. A source that fails (network, HTTP, malformed
 * payload) is reported in `failedSources`. Offline additions still use pi's
 * catalog and the per-field defaults for private models.
 */
export async function enrichModels(
	models: { id: string; name: string }[],
	options: {
		providerBaseUrl?: string
		format?: CrewTextFormat
		compat?: CrewTextCompat
		signal?: AbortSignal
		fetch?: typeof fetch
		openrouterUrl?: string
		modelsDevUrl?: string
		bypassCache?: boolean
	},
): Promise<{
	results: EnrichedModelResult[]
	failedSources?: FailedSource[]
}> {
	// The base URL is operator-controlled free text (`str()` in the provider
	// schema), so an unparseable value is a real configuration error — fail
	// before spending two catalog fetches on it.
	if (options.providerBaseUrl && !URL.canParse(options.providerBaseUrl)) {
		throw {
			code: 'invalid_config',
			message: `供应商接口地址无效：${options.providerBaseUrl}`,
		}
	}
	const fetchImpl = options.fetch
	const shared = {
		signal: options.signal,
		fetch: fetchImpl,
		bypassCache: options.bypassCache,
	}
	const settled = await Promise.allSettled([
		fetchOpenRouterCatalog({ ...shared, url: options.openrouterUrl }),
		fetchModelsDevCatalog({ ...shared, url: options.modelsDevUrl }),
	])

	// Cancellation wins even when a fetch backend resolves despite the abort
	// (injected test fetches, cache hits): the caller asked to stop, so the
	// partial data is never applied.
	if (options.signal?.aborted) {
		throw { code: 'cancelled', message: '已取消。' }
	}

	for (const outcome of settled) {
		if (
			outcome.status === 'rejected' &&
			isCancellation(outcome.reason, options.signal)
		) {
			throw { code: 'cancelled', message: '已取消。' }
		}
	}

	const [openrouterOutcome, modelsDevOutcome] = settled
	const data: SourceData = {}
	const failedSources: FailedSource[] = []
	if (openrouterOutcome.status === 'fulfilled') {
		data.openrouter = openrouterOutcome.value
	} else {
		failedSources.push({
			source: 'openrouter',
			message: errorMessage(openrouterOutcome.reason),
		})
	}
	if (modelsDevOutcome.status === 'fulfilled') {
		data.modelsDev = modelsDevOutcome.value
	} else {
		failedSources.push({
			source: 'models.dev',
			message: errorMessage(modelsDevOutcome.reason),
		})
	}

	const providerHost = options.providerBaseUrl
		? new URL(options.providerBaseUrl).host.toLowerCase()
		: undefined
	const wire: Wire = {
		format: options.format ?? 'openai-completions',
		compat: options.compat ?? 'auto',
	}
	const results = models.map((model) =>
		enrichOne(model, data, providerHost, wire),
	)
	return {
		results,
		...(failedSources.length > 0 ? { failedSources } : {}),
	}
}
