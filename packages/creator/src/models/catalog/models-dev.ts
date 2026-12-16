import {
	clampMaxOutput,
	MIN_CONTEXT_WINDOW,
	type ModelCapabilities,
	stripVendor,
	toPositiveInt,
} from './match'

export interface ModelsDevModelEntry {
	id: string
	name?: string
	reasoning?: boolean
	limit?: { context?: number; input?: number; output?: number }
	modalities?: { input?: string[]; output?: string[] }
}

export interface ModelsDevProviderEntry {
	id: string
	name?: string
	api?: string
	models?: Record<string, ModelsDevModelEntry>
}

export type ModelsDevCatalog = Record<string, ModelsDevProviderEntry>

const DEFAULT_MODELS_DEV_URL = 'https://models.dev/api.json'
const CACHE_TTL_MS = 15 * 60 * 1000

let cachedCatalog:
	| { url: string; fetchedAt: number; entries: ModelsDevCatalog }
	| undefined

function shapeError(): never {
	throw { code: 'network', message: 'models.dev 模型数据格式不正确' }
}

function validateCatalog(payload: unknown): ModelsDevCatalog {
	if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
		shapeError()
	}
	for (const provider of Object.values(payload)) {
		if (!provider || typeof provider !== 'object' || Array.isArray(provider)) {
			shapeError()
		}
		const record = provider as Record<string, unknown>
		if (record.api !== undefined && typeof record.api !== 'string') shapeError()
		if (record.models !== undefined) {
			if (
				!record.models ||
				typeof record.models !== 'object' ||
				Array.isArray(record.models)
			) {
				shapeError()
			}
			for (const model of Object.values(record.models)) {
				if (!model || typeof model !== 'object' || Array.isArray(model)) {
					shapeError()
				}
				if (typeof (model as Record<string, unknown>).id !== 'string') {
					shapeError()
				}
			}
		}
	}
	return payload as ModelsDevCatalog
}

export async function fetchModelsDevCatalog(options?: {
	signal?: AbortSignal
	fetch?: typeof fetch
	url?: string
	bypassCache?: boolean
}): Promise<ModelsDevCatalog> {
	const url = options?.url ?? DEFAULT_MODELS_DEV_URL
	const now = Date.now()
	if (
		!options?.bypassCache &&
		!options?.fetch &&
		cachedCatalog &&
		cachedCatalog.url === url &&
		now - cachedCatalog.fetchedAt < CACHE_TTL_MS
	) {
		return cachedCatalog.entries
	}

	const controller = new AbortController()
	const timeout = setTimeout(() => controller.abort(), 15_000)
	const onExternalAbort = () => controller.abort()
	options?.signal?.addEventListener('abort', onExternalAbort, { once: true })

	try {
		const fetchImpl = options?.fetch ?? fetch
		const response = await fetchImpl(url, {
			headers: { Accept: 'application/json' },
			signal: controller.signal,
		})
		if (!response.ok) {
			throw { code: 'network', message: `models.dev HTTP ${response.status}` }
		}
		const payload: unknown = await response.json()
		const catalog = validateCatalog(payload)
		if (!options?.fetch) {
			cachedCatalog = { url, fetchedAt: now, entries: catalog }
		}
		return catalog
	} catch (error) {
		if (options?.signal?.aborted) {
			throw { code: 'cancelled', message: '已取消。' }
		}
		if (
			error &&
			typeof error === 'object' &&
			'code' in error &&
			'message' in error
		) {
			throw error
		}
		throw {
			code: 'network',
			message:
				error instanceof Error
					? error.message
					: '无法连接到 models.dev 模型数据库',
		}
	} finally {
		clearTimeout(timeout)
		options?.signal?.removeEventListener('abort', onExternalAbort)
	}
}

function extractCapabilities(
	entry: ModelsDevModelEntry,
	matchedId: string,
): ModelCapabilities {
	const contextWindow = toPositiveInt(entry.limit?.context, MIN_CONTEXT_WINDOW)
	const maxOutputTokens = clampMaxOutput(
		toPositiveInt(entry.limit?.output, 1),
		contextWindow,
	)
	const input = entry.modalities?.input
	const vision = Array.isArray(input) ? input.includes('image') : undefined
	return {
		matchedId,
		...(entry.reasoning === false ? { thinkingLevels: [] } : {}),
		...(contextWindow !== undefined ? { contextWindow } : {}),
		...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
		...(vision !== undefined ? { vision } : {}),
	}
}

function apiHost(api: string | undefined): string | undefined {
	// A malformed catalog URL simply cannot endpoint-match; the entry is
	// still valid for lab and cross-provider lookups.
	if (!api || !URL.canParse(api)) return undefined
	return new URL(api).host.toLowerCase()
}

function lookupInside(
	provider: ModelsDevProviderEntry,
	query: string,
): ModelsDevModelEntry | undefined {
	const models = provider.models ?? {}
	const raw = query.trim().toLowerCase()
	const bare = stripVendor(raw)
	for (const [key, entry] of Object.entries(models)) {
		const id = key.trim().toLowerCase()
		if (id === raw || stripVendor(id) === bare) return entry
	}
	return undefined
}

export interface ModelsDevMatches {
	/** Provider whose `api` host equals the user's provider base URL host. */
	endpoint?: ModelCapabilities
	/** Provider whose id is exactly the query's `vendor/` prefix. */
	lab?: ModelCapabilities
	/**
	 * Per-field consensus across every provider carrying the model: a field is
	 * filled only when all candidates that fill it agree on the value.
	 */
	cross?: ModelCapabilities
}

/**
 * Exact structural lookup of a model name in the models.dev catalog, in the
 * deterministic endpoint → lab → cross-provider order. All ids compare
 * case-insensitively but byte-exact otherwise; the only stripping ever
 * applied is the `vendor/` prefix.
 */
export function matchModelsDevEntry(
	queryName: string,
	catalog: ModelsDevCatalog,
	providerBaseUrlHost?: string,
): ModelsDevMatches {
	const raw = queryName.trim().toLowerCase()
	if (!raw) return {}
	const slash = raw.indexOf('/')
	const vendor = slash >= 0 ? raw.slice(0, slash) : undefined
	const bare = stripVendor(raw)
	const matches: ModelsDevMatches = {}

	// 1. Endpoint match: same host as the user's provider base URL.
	if (providerBaseUrlHost) {
		for (const provider of Object.values(catalog)) {
			if (apiHost(provider.api) !== providerBaseUrlHost) continue
			const hit = lookupInside(provider, raw)
			if (hit) {
				matches.endpoint = extractCapabilities(hit, hit.id)
				break
			}
		}
	}

	// 2. Lab match: the query's vendor prefix is itself a models.dev provider.
	if (vendor) {
		const labProvider = catalog[vendor]
		if (labProvider) {
			// Inside the lab the exact model id is looked up in both its forms:
			// the full query id (some providers key vendored ids verbatim) and
			// the vendor-stripped form (the vendor prefix already selected the
			// provider). Both are exact structural matches.
			const models = labProvider.models ?? {}
			for (const [key, entry] of Object.entries(models)) {
				const id = key.trim().toLowerCase()
				if (id === raw || id === bare) {
					matches.lab = extractCapabilities(entry, entry.id)
					break
				}
			}
		}
	}

	// 3. Cross-provider consensus: every entry whose full or vendor-stripped
	//    id equals the query; per-field, disagreement means unfilled.
	const candidates: ModelsDevModelEntry[] = []
	for (const provider of Object.values(catalog)) {
		for (const [key, entry] of Object.entries(provider.models ?? {})) {
			const id = key.trim().toLowerCase()
			if (id === raw || stripVendor(id) === bare) {
				candidates.push(entry)
			}
		}
	}
	if (candidates.length > 0) {
		const extracted = candidates.map((entry) =>
			extractCapabilities(entry, entry.id),
		)
		const agree = <T>(values: (T | undefined)[]): T | undefined => {
			const filled = values.filter((value) => value !== undefined)
			if (filled.length === 0) return undefined
			return filled.every((value) => value === filled[0])
				? filled[0]
				: undefined
		}
		const contextWindow = agree(extracted.map((caps) => caps.contextWindow))
		const maxOutputTokens = agree(extracted.map((caps) => caps.maxOutputTokens))
		const vision = agree(extracted.map((caps) => caps.vision))
		const reasoning = agree(candidates.map((entry) => entry.reasoning))
		matches.cross = {
			...(reasoning === false ? { thinkingLevels: [] } : {}),
			matchedId: extracted[0].matchedId,
			...(contextWindow !== undefined ? { contextWindow } : {}),
			...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
			...(vision !== undefined ? { vision } : {}),
		}
	}

	return matches
}
