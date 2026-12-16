/**
 * Shared exact-and-structural model-id matching helpers plus the capability
 * shape every catalog source fills. Normalizing heuristics (dot/dash folding,
 * release-suffix stripping) are deliberately absent: a model id either is the
 * catalog id, or it is that id with the `vendor/` prefix removed, or — for
 * OpenRouter-style ids — the `:variant` suffix dropped when the query carries
 * none. Anything looser invents matches the user did not ask for.
 */

import type { ThinkingLevel } from '@earendil-works/pi-ai'

export { stripVendor } from '../../infra/config'

export type EnrichSource = 'models.dev' | 'openrouter' | 'builtin'

export interface ModelCapabilities {
	matchedId: string
	contextWindow?: number
	maxOutputTokens?: number
	vision?: boolean
	thinkingLevels?: ThinkingLevel[]
}

export interface EnrichedModelResult {
	id: string
	matched: boolean
	matchedId?: string
	sources?: EnrichSource[]
	contextWindow?: number
	maxOutputTokens?: number
	vision?: boolean
	thinkingLevels?: ThinkingLevel[]
}

export interface FailedSource {
	source: 'models.dev' | 'openrouter'
	message: string
}

export const MIN_CONTEXT_WINDOW = 4096

export function stripVariant(id: string): string {
	const colon = id.indexOf(':')
	return colon >= 0 ? id.slice(0, colon) : id
}

export function toPositiveInt(value: unknown, min: number): number | undefined {
	if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
	const rounded = Math.floor(value)
	return rounded >= min ? rounded : undefined
}

/** Max output never exceeds the context window the model actually has. */
export function clampMaxOutput(
	maxOutput: number | undefined,
	contextWindow: number | undefined,
): number | undefined {
	return maxOutput !== undefined && contextWindow !== undefined
		? Math.min(maxOutput, contextWindow)
		: maxOutput
}
