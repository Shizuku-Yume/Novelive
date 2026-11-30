import type { Api, AssistantMessage, Model, Usage } from '@earendil-works/pi-ai'
import { isContextOverflow } from '@earendil-works/pi-ai/utils/overflow'
import { isRetryableAssistantError } from '@earendil-works/pi-ai/utils/retry'
import type { SpendBudgetError } from '../../usage/spend'
import { noUsage } from './usage.js'

/**
 * Which orchestration layer owns automatic retries for a run:
 * - `transport`: `createTextStream` owns header + no-side-effect stream resends.
 * - `kernel`: `runAgent` owns whole-turn retries (for custom/raw streams).
 * - `scheduler`: `ChapterScheduler` owns persisted stage-boundary retries.
 * - `none`: no automatic retries (probes or caller-managed loops).
 *
 * It lives beside the error types because retry attribution is part of the
 * error contract (`TextModelError.retryOwner`); the policy layer above
 * consumes it from here, keeping the import direction one-way.
 */
export type RetryOwner = 'transport' | 'kernel' | 'scheduler' | 'none'

/**
 * Text-model error codes actually produced here: classified HTTP/stream
 * outcomes, spend-guard refusals, reasoning-only exhaustion and cancellation.
 * These flow into `CommandError['code']` at the command boundary, but the
 * model layer never emits import/project/scheduler codes, so the union is
 * narrower than the wire type.
 */
export const textModelErrorCodes = [
	'network',
	'auth',
	'not_found',
	'moderation',
	'invalid_config',
	'reasoning_limit',
	'context_limit',
	'timed_out',
	'cancelled',
	'internal',
] as const
export type TextModelErrorCode = (typeof textModelErrorCodes)[number]
type Code = TextModelErrorCode

export class TextModelError extends Error {
	constructor(
		readonly code: Code,
		message: string,
		readonly usage?: Usage,
		options?: ErrorOptions & { retriesUsed?: number; retryOwner?: RetryOwner },
	) {
		super(message, options)
		if (options?.retriesUsed !== undefined)
			this.retriesUsed = options.retriesUsed
		if (options?.retryOwner !== undefined) this.retryOwner = options.retryOwner
	}
	readonly retriesUsed?: number
	readonly retryOwner?: RetryOwner
}

export const descriptions: Record<Code, string> = {
	auth: 'Model authentication failed',
	not_found: 'Model or endpoint not found',
	network: 'Model connection interrupted or unavailable',
	moderation: 'Model declined the request due to content moderation',
	invalid_config: 'Model request configuration was rejected',
	reasoning_limit: 'Model generated reasoning but no answer',
	context_limit: 'Model context window exceeded',
	timed_out: 'Model request timed out',
	cancelled: 'Model request cancelled',
	internal: 'Model returned an unexpected response',
}
const moderation =
	/(?:content[_ -]filter|moderation|content[_ -]policy|safety|refusal)/i
const temporary =
	/(?:service[_ -]unavailable|overload|rate[_ -]limit|temporar(?:y|ily))/i
const interruption =
	/(?:stream ended|connection|socket|terminated|fetch failed|network[_ -]error|timed? ?out|unexpected eof|malformed server-sent event)/i

export function errorFields(value: unknown): string {
	if (typeof value !== 'object' || value === null) return ''
	return Object.entries(value)
		.map(([key, item]) => {
			if (['error', 'response', 'incomplete_details'].includes(key))
				return errorFields(item)
			return [
				'code',
				'type',
				'reason',
				'stop_reason',
				'finish_reason',
			].includes(key) && typeof item === 'string'
				? item
				: ''
		})
		.join(' ')
}

export function classify(
	message: AssistantMessage,
	status: number | undefined,
	fields: string,
	contextWindow?: number,
): Code {
	const reason = `${fields} ${message.rawStopReason ?? ''}`
	if (
		message.rawStopReason === 'sensitive' ||
		moderation.test(reason) ||
		moderation.test(message.errorMessage ?? '')
	)
		return 'moderation'
	if (temporary.test(reason)) return 'network'
	// Provider context-overflow rejections (typically a 400/413 whose error
	// text matches the provider patterns pi-ai knows) must classify as
	// context_limit, not invalid_config: callers use the code to distinguish
	// "shrink the input" from "the request configuration is wrong" (spec §2.4).
	if (isContextOverflow(message, contextWindow)) return 'context_limit'
	if (/(?:model_not_found|not_found_error)/i.test(reason) || status === 404)
		return 'not_found'
	if (status === 401 || status === 403) return 'auth'
	if (status === 400 || status === 422) return 'invalid_config'
	if (
		status === 408 ||
		status === 409 ||
		status === 429 ||
		(status !== undefined && status >= 500) ||
		interruption.test(message.errorMessage ?? '') ||
		isRetryableAssistantError(message)
	)
		return 'network'
	return 'internal'
}

export function failed(
	model: Model<Api>,
	code: Code,
	detail?: string,
	previous?: AssistantMessage,
): AssistantMessage {
	return {
		role: 'assistant',
		api: model.api,
		model: model.id,
		provider: model.provider,
		timestamp: previous?.timestamp ?? Date.now(),
		content: [],
		usage: previous?.usage ?? noUsage,
		stopReason: code === 'cancelled' ? 'aborted' : 'error',
		errorMessage: `[${code}] ${detail ?? descriptions[code]}`,
	}
}

export const retryMetadata = new WeakMap<
	AssistantMessage,
	{ retriesUsed: number; retryOwner: RetryOwner }
>()
export const spendRefusals = new WeakMap<AssistantMessage, SpendBudgetError>()

const descriptionsByPrefix = /^\[([a-z_]+)\] /

export function textResultError(result: AssistantMessage, fallback: string) {
	const message = result.errorMessage ?? fallback
	const match = descriptionsByPrefix.exec(message)
	const meta = retryMetadata.get(result)
	return new TextModelError(
		(match?.[1] as Code | undefined) ?? 'internal',
		message,
		result.usage,
		{
			cause: spendRefusals.get(result),
			...(meta ? meta : {}),
		},
	)
}
