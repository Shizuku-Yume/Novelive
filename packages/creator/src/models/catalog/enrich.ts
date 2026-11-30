import {
	getBuiltinModels,
	getBuiltinProviders,
} from '@earendil-works/pi-ai/providers/all'
import {
	clampMaxOutput,
	type EnrichedModelResult,
	type EnrichSource,
	type FailedSource,
	MIN_CONTEXT_WINDOW,
	type ModelCapabilities,
	stripVendor,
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

/**
 * Exact-only match against the pi-ai built-in catalog: full id, then
 * vendor-stripped id. No key normalization — a name that differs from the
 * catalog id by punctuation does not match.
 */
function matchBuiltinCatalog(queryName: string): ModelCapabilities | undefined {
	const raw = queryName.trim().toLowerCase()
	if (!raw) return undefined
	const queryBare = stripVendor(raw)
	const allModels = getBuiltinProviders().flatMap((provider) =>
		getBuiltinModels(provider),
	)
	const hit =
		allModels.find((model) => model.id.toLowerCase() === raw) ??
		allModels.find((model) => stripVendor(model.id.toLowerCase()) === queryBare)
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
	layers.push({ source: 'builtin', caps: matchBuiltinCatalog(modelName) })

	const present = layers.filter(
		(layer): layer is { source: EnrichSource; caps: ModelCapabilities } =>
			layer.caps !== undefined,
	)
	if (present.length === 0) return { id: model.id, matched: false }

	const fieldSources: EnrichSource[] = []
	const pick = <K extends 'contextWindow' | 'maxOutputTokens' | 'vision'>(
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

	const contextWindow = pick('contextWindow')
	const maxOutputTokens = clampMaxOutput(pick('maxOutputTokens'), contextWindow)
	const vision = pick('vision')
	const sources = [...new Set(fieldSources)]
	return {
		id: model.id,
		matched: true,
		matchedId: present[0].caps.matchedId,
		...(sources.length > 0 ? { sources } : {}),
		...(contextWindow !== undefined ? { contextWindow } : {}),
		...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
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
 * payload) is reported in `failedSources` while the other still contributes;
 * if every network source fails the command throws `{ code: 'network' }`.
 */
export async function enrichModels(
	models: { id: string; name: string }[],
	options: {
		providerBaseUrl?: string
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

	if (!data.openrouter && !data.modelsDev) {
		throw {
			code: 'network',
			message: failedSources.map(({ message }) => message).join('；'),
		}
	}

	const providerHost = options.providerBaseUrl
		? new URL(options.providerBaseUrl).host.toLowerCase()
		: undefined
	const results = models.map((model) => enrichOne(model, data, providerHost))
	return {
		results,
		...(failedSources.length > 0 ? { failedSources } : {}),
	}
}
