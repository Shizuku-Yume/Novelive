import {
	clampMaxOutput,
	MIN_CONTEXT_WINDOW,
	type ModelCapabilities,
	stripVariant,
	stripVendor,
	toPositiveInt,
} from './match'

export interface OpenRouterModelEntry {
	id: string
	canonical_slug?: string | null
	supported_parameters?: string[]
	name?: string
	context_length?: number | null
	max_completion_tokens?: number
	max_output_tokens?: number
	top_provider?: {
		context_length?: number | null
		max_completion_tokens?: number | null
	} | null
	architecture?: {
		input_modalities?: string[] | null
		output_modalities?: string[] | null
	} | null
}

const DEFAULT_OPENROUTER_URL = 'https://openrouter.ai/api/v1/models'
const CACHE_TTL_MS = 15 * 60 * 1000

let cachedCatalog:
	| { url: string; fetchedAt: number; entries: OpenRouterModelEntry[] }
	| undefined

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

/**
 * Exact structural match only: the full id or `canonical_slug`, then the
 * vendor-stripped id, with `:variant` suffixes ignored unless the query
 * carries one. No key normalization, no release-suffix stripping — a query
 * that differs from the catalog id by punctuation or a date does not match.
 */
export function matchOpenRouterEntry(
	queryName: string,
	entries: OpenRouterModelEntry[],
): OpenRouterModelEntry | undefined {
	const raw = queryName.trim().toLowerCase()
	if (!raw) return undefined
	const queryHasColon = raw.includes(':')
	const queryNoVariant = queryHasColon ? raw : stripVariant(raw)
	const queryBare = stripVendor(queryNoVariant)

	const pool = entries.filter((entry) => Boolean(entry.id?.trim()))
	const preferredPool = pool.filter((entry) =>
		isPreferredVariant(entry.id, queryHasColon),
	)
	const searchPools = preferredPool.length > 0 ? [preferredPool, pool] : [pool]

	for (const list of searchPools) {
		// 1. Exact full id or canonical_slug match.
		const exactFull = list.filter((entry) => {
			const id = entry.id.trim().toLowerCase()
			const slug = entry.canonical_slug?.trim().toLowerCase()
			return id === raw || slug === raw
		})
		if (exactFull.length > 0) return pickBest(exactFull, queryHasColon)

		// 2. Exact vendor-stripped id match.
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
			return idBare === queryBare || (slugBare !== '' && slugBare === queryBare)
		})
		if (exactBare.length > 0) return pickBest(exactBare, queryHasColon)
	}

	return undefined
}

export function extractOpenRouterCapabilities(
	entry: OpenRouterModelEntry,
): ModelCapabilities {
	const contextWindow =
		toPositiveInt(entry.context_length, MIN_CONTEXT_WINDOW) ??
		toPositiveInt(entry.top_provider?.context_length, MIN_CONTEXT_WINDOW)
	const maxOutputTokens = clampMaxOutput(
		toPositiveInt(
			entry.top_provider?.max_completion_tokens ??
				entry.max_completion_tokens ??
				entry.max_output_tokens,
			1,
		),
		contextWindow,
	)
	const inputModalities = entry.architecture?.input_modalities
	const vision = Array.isArray(inputModalities)
		? inputModalities.includes('image')
		: undefined
	return {
		matchedId: entry.id,
		...(Array.isArray(entry.supported_parameters) &&
		!entry.supported_parameters.some(
			(key) => key === 'reasoning' || key === 'reasoning_effort',
		)
			? { thinkingLevels: [] }
			: {}),
		...(contextWindow !== undefined ? { contextWindow } : {}),
		...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
		...(vision !== undefined ? { vision } : {}),
	}
}

function shapeError(message: string): never {
	throw { code: 'network', message }
}

function validateEntry(item: unknown): OpenRouterModelEntry {
	if (!item || typeof item !== 'object' || Array.isArray(item)) {
		shapeError('OpenRouter 模型数据格式不正确')
	}
	const entry = item as Record<string, unknown>
	if (typeof entry.id !== 'string' || !entry.id.trim()) {
		shapeError('OpenRouter 模型数据格式不正确')
	}
	return item as OpenRouterModelEntry
}

export async function fetchOpenRouterCatalog(options?: {
	signal?: AbortSignal
	fetch?: typeof fetch
	url?: string
	bypassCache?: boolean
}): Promise<OpenRouterModelEntry[]> {
	const url = options?.url ?? DEFAULT_OPENROUTER_URL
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
					: shapeError('OpenRouter 模型数据格式不正确')
		const list = rawList.map(validateEntry)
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
