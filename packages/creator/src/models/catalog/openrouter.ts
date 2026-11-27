import {
	getBuiltinModels,
	getBuiltinProviders,
} from '@earendil-works/pi-ai/providers/all'

export interface OpenRouterModelEntry {
	id: string
	canonical_slug?: string | null
	name?: string
	context_length?: number | null
	top_provider?: {
		context_length?: number | null
		max_completion_tokens?: number | null
	} | null
	architecture?: {
		input_modalities?: string[] | null
		output_modalities?: string[] | null
	} | null
}

export interface EnrichedModelResult {
	id: string
	matched: boolean
	matchedId?: string
	contextWindow?: number
	maxOutputTokens?: number
	vision?: boolean
}

const DEFAULT_OPENROUTER_URL = 'https://openrouter.ai/api/v1/models'
const CACHE_TTL_MS = 15 * 60 * 1000
const MIN_CONTEXT_WINDOW = 4096

let cachedCatalog:
	| { url: string; fetchedAt: number; entries: OpenRouterModelEntry[] }
	| undefined

function stripVendor(id: string): string {
	const slash = id.indexOf('/')
	return slash >= 0 ? id.slice(slash + 1) : id
}

function stripVariant(id: string): string {
	const colon = id.indexOf(':')
	return colon >= 0 ? id.slice(0, colon) : id
}

function normalizeModelKey(id: string): string {
	return id
		.trim()
		.toLowerCase()
		.replace(/^~/, '')
		.replace(/[._\s]+/g, '-')
		.replace(/-+/g, '-')
		.replace(/^-|-$/g, '')
}

function stripReleaseSuffix(normalized: string): string {
	return normalized
		.replace(/-(?:20\d{6}|20\d{2}-\d{2}-\d{2}|\d{4})$/, '')
		.replace(/-(?:preview|latest|exp|experimental|instruct|chat|beta)$/, '')
		.replace(/-(?:20\d{6}|20\d{2}-\d{2}-\d{2}|\d{4})$/, '')
}

function isPreferredVariant(id: string, queryHasColon: boolean): boolean {
	if (id.startsWith('~')) return false
	if (!queryHasColon && id.includes(':')) return false
	return true
}

function rankCandidate(entry: OpenRouterModelEntry, queryHasColon: boolean) {
	let score = 0
	if (!entry.id.startsWith('~')) score += 4
	if (queryHasColon || !entry.id.includes(':')) score += 8
	if (entry.top_provider?.max_completion_tokens) score += 2
	if (entry.context_length) score += 1
	return score
}

function pickBest(
	candidates: OpenRouterModelEntry[],
	queryHasColon: boolean,
): OpenRouterModelEntry | undefined {
	if (candidates.length === 0) return undefined
	return [...candidates].sort((a, b) => {
		const diff =
			rankCandidate(b, queryHasColon) - rankCandidate(a, queryHasColon)
		if (diff !== 0) return diff
		return a.id.length - b.id.length
	})[0]
}

export function matchOpenRouterEntry(
	queryName: string,
	entries: OpenRouterModelEntry[],
): OpenRouterModelEntry | undefined {
	const raw = queryName.trim().toLowerCase()
	if (!raw) return undefined
	const queryHasColon = raw.includes(':')
	const queryNoVariant = queryHasColon ? raw : stripVariant(raw)
	const queryBare = stripVendor(queryNoVariant)
	const queryNorm = normalizeModelKey(queryBare)
	const queryBase = stripReleaseSuffix(queryNorm)

	const pool = entries.filter((entry) => Boolean(entry.id?.trim()))
	const preferredPool = pool.filter((entry) =>
		isPreferredVariant(entry.id, queryHasColon),
	)
	const searchPools = preferredPool.length > 0 ? [preferredPool, pool] : [pool]

	for (const list of searchPools) {
		// 1. Exact full ID or canonical_slug match
		const exactFull = list.filter((entry) => {
			const id = entry.id.trim().toLowerCase()
			const slug = entry.canonical_slug?.trim().toLowerCase()
			return id === raw || slug === raw
		})
		if (exactFull.length > 0) return pickBest(exactFull, queryHasColon)

		// 2. Exact bare ID match (vendor-stripped)
		const exactBare = list.filter((entry) => {
			const idBare = stripVendor(
				queryHasColon
					? entry.id.trim().toLowerCase()
					: stripVariant(entry.id.trim().toLowerCase()),
			)
			const slugBare = entry.canonical_slug
				? stripVendor(
						queryHasColon
							? entry.canonical_slug.trim().toLowerCase()
							: stripVariant(entry.canonical_slug.trim().toLowerCase()),
					)
				: ''
			return idBare === queryBare || (slugBare && slugBare === queryBare)
		})
		if (exactBare.length > 0) return pickBest(exactBare, queryHasColon)

		// 3. Normalized match (e.g. claude-sonnet-5-5 <-> anthropic/claude-sonnet-5.5)
		const exactNorm = list.filter((entry) => {
			const idNorm = normalizeModelKey(
				stripVendor(queryHasColon ? entry.id : stripVariant(entry.id)),
			)
			const slugNorm = entry.canonical_slug
				? normalizeModelKey(
						stripVendor(
							queryHasColon
								? entry.canonical_slug
								: stripVariant(entry.canonical_slug),
						),
					)
				: ''
			return idNorm === queryNorm || (slugNorm && slugNorm === queryNorm)
		})
		if (exactNorm.length > 0) return pickBest(exactNorm, queryHasColon)

		// 4. Release/date suffix stripped match (e.g. deepseek-v4.1-flash <-> deepseek/deepseek-v4.1-flash-1017)
		if (queryBase.length >= 4) {
			const baseMatches = list.filter((entry) => {
				const idBase = stripReleaseSuffix(
					normalizeModelKey(
						stripVendor(queryHasColon ? entry.id : stripVariant(entry.id)),
					),
				)
				const slugBase = entry.canonical_slug
					? stripReleaseSuffix(
							normalizeModelKey(
								stripVendor(
									queryHasColon
										? entry.canonical_slug
										: stripVariant(entry.canonical_slug),
								),
							),
						)
					: ''
				return idBase === queryBase || (slugBase && slugBase === queryBase)
			})
			if (baseMatches.length > 0) return pickBest(baseMatches, queryHasColon)
		}
	}

	return undefined
}

function toPositiveInt(value: unknown, min: number): number | undefined {
	if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
	const rounded = Math.floor(value)
	return rounded >= min ? rounded : undefined
}

function extractOpenRouterCapabilities(entry: OpenRouterModelEntry): {
	matchedId: string
	contextWindow?: number
	maxOutputTokens?: number
	vision?: boolean
} {
	const contextWindow =
		toPositiveInt(entry.context_length, MIN_CONTEXT_WINDOW) ??
		toPositiveInt(entry.top_provider?.context_length, MIN_CONTEXT_WINDOW)
	const rawMaxOut = toPositiveInt(entry.top_provider?.max_completion_tokens, 1)
	const maxOutputTokens =
		rawMaxOut !== undefined && contextWindow !== undefined
			? Math.min(rawMaxOut, contextWindow)
			: rawMaxOut
	const inputModalities = entry.architecture?.input_modalities
	const vision = Array.isArray(inputModalities)
		? inputModalities.includes('image')
		: undefined
	return {
		matchedId: entry.id,
		...(contextWindow !== undefined ? { contextWindow } : {}),
		...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
		...(vision !== undefined ? { vision } : {}),
	}
}

function matchBuiltinCatalog(queryName: string):
	| {
			matchedId: string
			contextWindow?: number
			maxOutputTokens?: number
			vision?: boolean
	  }
	| undefined {
	const raw = queryName.trim().toLowerCase()
	if (!raw) return undefined
	const queryBare = stripVendor(raw)
	const queryNorm = normalizeModelKey(queryBare)
	const allModels = getBuiltinProviders().flatMap((provider) =>
		getBuiltinModels(provider),
	)
	const hit =
		allModels.find((model) => model.id.toLowerCase() === raw) ??
		allModels.find(
			(model) => stripVendor(model.id.toLowerCase()) === queryBare,
		) ??
		allModels.find(
			(model) => normalizeModelKey(stripVendor(model.id)) === queryNorm,
		)
	if (!hit) return undefined
	const contextWindow = toPositiveInt(hit.contextWindow, MIN_CONTEXT_WINDOW)
	const rawMaxOut = toPositiveInt(hit.maxTokens, 1)
	const maxOutputTokens =
		rawMaxOut !== undefined && contextWindow !== undefined
			? Math.min(rawMaxOut, contextWindow)
			: rawMaxOut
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

export async function fetchOpenRouterCatalog(options?: {
	signal?: AbortSignal
	fetch?: typeof fetch
	url?: string
	bypassCache?: boolean
}): Promise<OpenRouterModelEntry[]> {
	const url =
		options?.url ??
		process.env.NL_OPENROUTER_MODELS_URL?.trim() ??
		DEFAULT_OPENROUTER_URL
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
			throw {
				code: 'network',
				message: `OpenRouter HTTP ${response.status}`,
			}
		}
		const payload: unknown = await response.json()
		const rawList =
			payload &&
			typeof payload === 'object' &&
			'data' in payload &&
			Array.isArray(payload.data)
				? payload.data
				: Array.isArray(payload)
					? payload
					: []
		const list = rawList.filter(
			(item): item is OpenRouterModelEntry =>
				Boolean(item) &&
				typeof item === 'object' &&
				'id' in item &&
				typeof item.id === 'string',
		)
		if (!options?.fetch) {
			cachedCatalog = { url, fetchedAt: now, entries: list }
		}
		return list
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
					: '无法连接到 OpenRouter 模型数据库',
		}
	} finally {
		clearTimeout(timeout)
		options?.signal?.removeEventListener('abort', onExternalAbort)
	}
}

export async function enrichModelsWithOpenRouter(
	models: { id: string; name: string }[],
	options?: {
		signal?: AbortSignal
		fetch?: typeof fetch
		url?: string
		bypassCache?: boolean
	},
): Promise<{ source: 'openrouter'; results: EnrichedModelResult[] }> {
	const entries = await fetchOpenRouterCatalog(options)
	const results: EnrichedModelResult[] = models.map((model) => {
		const openRouterHit = matchOpenRouterEntry(model.name, entries)
		if (openRouterHit) {
			const caps = extractOpenRouterCapabilities(openRouterHit)
			return {
				id: model.id,
				matched: true,
				...caps,
			}
		}
		const builtinHit = matchBuiltinCatalog(model.name)
		if (builtinHit) {
			return {
				id: model.id,
				matched: true,
				...builtinHit,
			}
		}
		return { id: model.id, matched: false }
	})
	return { source: 'openrouter', results }
}
