import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEvent,
	type Context,
	createAssistantMessageEventStream,
	type ImageContent,
	type Model,
	type SimpleStreamOptions,
	type StreamFunction,
	type Usage,
} from '@earendil-works/pi-ai'
import { streamSimple } from '@earendil-works/pi-ai/compat'
import {
	type BuiltinProvider,
	getBuiltinModels,
	getBuiltinProviders,
} from '@earendil-works/pi-ai/providers/all'
import { isContextOverflow } from '@earendil-works/pi-ai/utils/overflow'
import {
	isRetryableAssistantError,
	retryDelayMs,
} from '@earendil-works/pi-ai/utils/retry'
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript'
import {
	type CapabilityCheck,
	isDeadlineAbortReason,
	type ModelCapability,
	type RetryOwner,
	type RunExecution,
	type TextCapabilities,
} from '../../agent/policy.js'
import {
	type ModelAttemptTrace,
	modelAttemptTrace,
} from '../../agent/trace-context.js'
import type { MaskedConfig } from '../../config/index.js'
import { createReplayFetch } from '../../replay/index.js'
import { recordTextUsage } from '../../usage'
import { SpendBudgetError } from '../../usage/spend'
import { textUsageSlots } from '../../usage/text-slots'

type Settings = MaskedConfig['models']['fast']
type Format = Settings['format']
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
export type TextConnection = Omit<Settings, 'apiKeyMasked'> & {
	apiKey: string
	/** Provider-model vision capability, resolved at the config layer. */
	vision?: boolean
}

const vendors: Record<Exclude<Settings['compat'], 'auto'>, BuiltinProvider> = {
	openai: 'openai',
	deepseek: 'deepseek',
	qwen: 'qwen-token-plan',
	zhipu: 'zai',
	openrouter: 'openrouter',
	'anthropic-compat': 'anthropic',
}
const watchdogMs = 90_000
const minHeaderDeadlineMs = 90_000
const maxHeaderDeadlineMs = 600_000
const headerMsPerOutputToken = 25
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
const noUsage: Usage = { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } }

function sumUsage(first: Usage, last: Usage): Usage {
	return {
		input: first.input + last.input,
		output: first.output + last.output,
		cacheRead: first.cacheRead + last.cacheRead,
		cacheWrite: first.cacheWrite + last.cacheWrite,
		...(first.cacheWrite1h !== undefined || last.cacheWrite1h !== undefined
			? { cacheWrite1h: (first.cacheWrite1h ?? 0) + (last.cacheWrite1h ?? 0) }
			: {}),
		...(first.reasoning !== undefined || last.reasoning !== undefined
			? { reasoning: (first.reasoning ?? 0) + (last.reasoning ?? 0) }
			: {}),
		totalTokens: first.totalTokens + last.totalTokens,
		cost: {
			input: first.cost.input + last.cost.input,
			output: first.cost.output + last.cost.output,
			cacheRead: first.cost.cacheRead + last.cost.cacheRead,
			cacheWrite: first.cost.cacheWrite + last.cost.cacheWrite,
			total: first.cost.total + last.cost.total,
			totalFromProvider:
				first.cost.totalFromProvider === true &&
				last.cost.totalFromProvider === true,
		},
	}
}

export const textConnectionImage: ImageContent = {
	type: 'image',
	mimeType: 'image/png',
	data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
}

function vendor(config: Pick<Settings, 'format' | 'compat'>) {
	return config.compat === 'auto'
		? config.format === 'anthropic-messages'
			? 'anthropic'
			: 'openai'
		: vendors[config.compat]
}

function catalogModel(config: Pick<Settings, 'model' | 'format' | 'compat'>) {
	const preferred = vendor(config)
	const matches = [
		preferred,
		...getBuiltinProviders().filter((id) => id !== preferred),
	].flatMap((id) =>
		getBuiltinModels(id).filter((model) => model.id === config.model),
	)
	return (
		matches.find(
			(model) => model.provider === preferred && model.api === config.format,
		) ??
		matches.find((model) => model.provider === preferred) ??
		matches.find((model) => model.api === config.format) ??
		matches[0]
	)
}

export function suggestContextWindow(
	config: Pick<Settings, 'model' | 'format' | 'compat'>,
) {
	const context = catalogModel(config)?.contextWindow
	return context !== undefined && context > 0 ? context : null
}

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

export function buildTextModel(config: TextConnection): Model<Format> {
	let url: URL
	try {
		url = new URL(config.baseUrl)
	} catch {
		throw new TextModelError(
			'invalid_config',
			'Enter a valid model endpoint URL',
		)
	}
	if (
		!['http:', 'https:'].includes(url.protocol) ||
		url.username ||
		url.password ||
		!config.model.trim() ||
		!config.apiKey.trim()
	) {
		throw new TextModelError(
			'invalid_config',
			'Enter a model, API key, and HTTP(S) endpoint',
		)
	}
	const entry = catalogModel(config)
	const contextWindow = config.contextWindow ?? entry?.contextWindow
	if (contextWindow === undefined || !Number.isSafeInteger(contextWindow)) {
		throw new TextModelError(
			'invalid_config',
			'Enter the model context window in tokens',
		)
	}
	const provider = config.compat === 'auto' ? 'custom' : vendor(config)
	// Relay and custom endpoints inherit the catalog compat of the configured
	// wire format (strict mode, thinking format, token field); requiring a
	// provider match would silently drop every capability behind a relay.
	// pi-ai openai-completions only sends `prompt_cache_key` in 'auto' mode
	// against api.openai.com or with long retention — a relayed or custom
	// endpoint with default short retention would drop the key, and the key
	// is what routes the request to the cache-owning backend (spec §2.3).
	// 'enabled' sends it whenever caching is active and a sessionId is
	// present; endpoints that reject the field can pin a compat preset.
	// openai-responses already sends the key whenever caching is active in
	// 'auto' mode, so only openai-completions needs the explicit mode.
	// An explicit `qwen` preset is the operator's wire-format choice and wins
	// over the catalog entry: the token-plan endpoint only accepts the legacy
	// `max_tokens` field regardless of which model sits behind it.
	let compat: NonNullable<Model<Format>['compat']> | undefined =
		config.compat === 'qwen' && config.format === 'openai-completions'
			? {
					supportsStore: false,
					supportsDeveloperRole: false,
					maxTokensField: 'max_tokens' as const,
				}
			: entry && entry.api === config.format
				? entry.compat
				: undefined
	if (config.format === 'openai-completions')
		compat = { ...compat, promptCacheKeyMode: 'enabled' }
	const normalizedUrl = url.href.replace(/\/$/, '')
	const model: Model<Format> = {
		id: config.model,
		name: entry?.name ?? config.model,
		api: config.format,
		provider,
		baseUrl:
			config.format === 'anthropic-messages'
				? normalizedUrl.replace(/\/v1$/, '')
				: normalizedUrl,
		input: config.vision === true ? ['text', 'image'] : ['text'],
		cost: entry?.cost ?? cost,
		reasoning: entry?.reasoning ?? false,
		// The thinking-level map is a model capability, not a wire-format
		// property: null entries mark levels the model cannot do at all (most
		// importantly `off` for always-reasoning models), and pi-ai needs them
		// on every API to avoid sending an unsupported effort. Relayed connections
		// would otherwise lose the map whenever the catalog entry is compiled
		// for a different wire format than the configured one.
		thinkingLevelMap: entry?.thinkingLevelMap,
		contextWindow,
		maxTokens: Math.min(
			contextWindow,
			config.maxOutputTokens ??
				entry?.maxTokens ??
				Math.floor(contextWindow / 2),
			entry?.maxTokens ?? contextWindow,
		),
		compat,
	}
	const slot = textUsageSlots.get(config)
	if (slot) textUsageSlots.set(model, slot)
	return model
}

const descriptions: Record<Code, string> = {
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

function errorFields(value: unknown): string {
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

function classify(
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

function failed(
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

export type StreamPolicy = {
	fetch?: typeof globalThis.fetch
	idleMs?: number
	streaming?: boolean
	/**
	 * Whole-turn resends after a stream interruption with no side effects
	 * (no events reached the caller). Default 2.
	 */
	turnRetries?: number
	/** End-to-end deadline across retries for this stream call. */
	deadlineMs?: number
	/** Which layer owns retries for this stream; defaults to `'transport'`. */
	retryOwner?: RetryOwner
	/** Shared execution controller coordinating deadline, abort, and retry budget. */
	execution?: RunExecution
}

export function supportsLongCacheRetention(model: Model<Api>): boolean {
	const compat = model.compat as
		| { supportsLongCacheRetention?: boolean }
		| undefined
	if (compat?.supportsLongCacheRetention !== undefined)
		return compat.supportsLongCacheRetention
	if (model.api === 'openai-completions') {
		const { provider, baseUrl } = model
		if (
			provider === 'together' ||
			baseUrl.includes('api.together.ai') ||
			baseUrl.includes('api.together.xyz') ||
			provider === 'cloudflare-workers-ai' ||
			baseUrl.includes('api.cloudflare.com') ||
			provider === 'cloudflare-ai-gateway' ||
			baseUrl.includes('gateway.ai.cloudflare.com') ||
			provider === 'nvidia' ||
			baseUrl.includes('integrate.api.nvidia.com') ||
			provider === 'ant-ling' ||
			baseUrl.includes('api.ant-ling.com')
		)
			return false
		return true
	}
	return (
		model.api === 'anthropic-messages' ||
		model.api === 'openai-responses' ||
		model.api === 'bedrock-converse-stream'
	)
}

export type TextStreamOptions = SimpleStreamOptions & {
	/** Additional output ceiling on top of the model and context clamp. */
	outputLimit?: number
	/** Shared execution controller overriding StreamPolicy.execution when provided. */
	execution?: RunExecution
}
const spendRefusals = new WeakMap<AssistantMessage, SpendBudgetError>()
const retryMetadata = new WeakMap<
	AssistantMessage,
	{ retriesUsed: number; retryOwner: RetryOwner }
>()

function sleep(ms: number, signal?: AbortSignal) {
	const { promise, resolve } = Promise.withResolvers<boolean>()
	const timer = setTimeout(() => {
		signal?.removeEventListener('abort', aborted)
		resolve(false)
	}, ms)
	function aborted() {
		clearTimeout(timer)
		resolve(true)
	}
	if (signal?.aborted) resolve(true)
	else signal?.addEventListener('abort', aborted, { once: true })
	return promise
}

export function createTextStream(
	policy: StreamPolicy = {},
): StreamFunction<Api, TextStreamOptions> {
	const fetch = policy.fetch ?? createReplayFetch()
	return (model, context, options) => {
		const output = createAssistantMessageEventStream()
		const trace = modelAttemptTrace.getStore()
		let httpAttempts = 0
		// streamSimple already clamps maxTokens into the context window with a
		// usage-anchored estimate plus safety margin. `outputLimit` is the
		// caller-side ceiling for the reasoning-retry raise: a reasoning-only
		// reply may be resent once at up to twice the request cap, bounded by
		// this ceiling. Callers derive it from the operator's configured output
		// cap — a request already capped at the configured ceiling cannot be
		// raised and fails reasoning_limit instead of multiplying spend.
		const outputLimit = options?.outputLimit ?? model.maxTokens
		let maxTokens = Math.min(outputLimit, options?.maxTokens ?? model.maxTokens)
		let usage: Usage | undefined
		let reasoningRetried = false
		let turnRetries = 0
		const execution = options?.execution ?? policy.execution
		const retryOwner: RetryOwner =
			policy.retryOwner ?? execution?.retryOwner ?? 'transport'
		const streamStarted = Date.now()
		const effectiveSignal = options?.signal ?? execution?.signal
		const remainingDeadlineMs = (): number | undefined => {
			const execRemaining = execution?.remainingMs()
			const localRemaining =
				policy.deadlineMs !== undefined
					? Math.max(0, policy.deadlineMs - (Date.now() - streamStarted))
					: undefined
			if (execRemaining !== undefined && localRemaining !== undefined)
				return Math.min(execRemaining, localRemaining)
			return execRemaining ?? localRemaining
		}
		const isDeadlineExceeded = () => {
			if (execution?.timedOut()) return true
			if (isDeadlineAbortReason(effectiveSignal?.reason)) return true
			const rem = remainingDeadlineMs()
			return rem !== undefined && rem <= 0
		}
		const canDebitTransportRetry = () =>
			execution
				? execution.canRetry('transport', true) ||
					(execution.retryOwner === 'scheduler' &&
						execution.remainingRetries() > 0 &&
						!execution.timedOut() &&
						!execution.cancelled())
				: true
		const debitTransportRetry = (reason: string, errorCode?: string) => {
			if (!execution) return true
			if (execution.retryOwner === 'transport') {
				return (
					execution.consumeRetry('transport', {
						...(errorCode ? { errorCode } : {}),
						reason,
					}) !== null
				)
			}
			if (
				execution.retryOwner === 'scheduler' &&
				execution.remainingRetries() > 0 &&
				!execution.timedOut() &&
				!execution.cancelled()
			) {
				execution.absorbRetries(1, 'transport', reason)
				return true
			}
			return false
		}
		const headerRetryAllowance = () => {
			if (retryOwner !== 'transport') return 0
			if (!execution) return 2
			if (
				execution.retryOwner !== 'transport' &&
				execution.retryOwner !== 'scheduler'
			) {
				return 0
			}
			return Math.min(2, execution.remainingRetries())
		}
		let headerRetries = 0
		const isCallerCancelled = () =>
			Boolean(effectiveSignal?.aborted && !isDeadlineExceeded())
		const fail = (
			code: Code,
			detail?: string,
			previous?: AssistantMessage,
			spendRefusal?: SpendBudgetError,
		) => {
			const error = failed(model, code, detail, previous)
			if (usage) error.usage = usage
			if (spendRefusal) spendRefusals.set(error, spendRefusal)
			retryMetadata.set(error, {
				retriesUsed: turnRetries + headerRetries,
				retryOwner,
			})
			// The terminal error event both resolves stream.result() and ends iteration.
			output.push({
				type: 'error',
				reason: code === 'cancelled' ? 'aborted' : 'error',
				error,
			})
		}
		async function attempt(
			retryReason: ModelAttemptTrace['retryReason'] = null,
		): Promise<void> {
			if (isDeadlineExceeded()) return fail('timed_out')
			if (isCallerCancelled()) return fail('cancelled')
			const remBeforeAttempt = remainingDeadlineMs()
			const baseHeaderDeadline =
				options?.timeoutMs ??
				Math.min(
					maxHeaderDeadlineMs,
					Math.max(minHeaderDeadlineMs, headerMsPerOutputToken * maxTokens),
				)
			const headerDeadline =
				remBeforeAttempt !== undefined
					? Math.max(1, Math.min(baseHeaderDeadline, remBeforeAttempt))
					: baseHeaderDeadline
			const idle = new AbortController()
			const signal = effectiveSignal
				? AbortSignal.any([effectiveSignal, idle.signal])
				: idle.signal
			let timer: ReturnType<typeof setTimeout> | undefined
			let status: number | undefined
			let fields = ''
			let spendError: SpendBudgetError | undefined
			let headersReceived = false
			const started = Date.now()
			const resetWatchdog = () => {
				clearTimeout(timer)
				const rem = remainingDeadlineMs()
				const baseIdle = policy.idleMs ?? watchdogMs
				const nextIdle =
					rem !== undefined ? Math.max(1, Math.min(baseIdle, rem)) : baseIdle
				timer = setTimeout(() => idle.abort(), nextIdle)
			}
			const buffered: AssistantMessageEvent[] = []
			let live = false
			let httpAttempt:
				| {
						number: number
						started: number
						transportFailedAt?: number
						firstTokenMs: number | null
				  }
				| undefined
			const finishAttempt = (outcome: string) => {
				if (!trace || !httpAttempt) return
				const { number, started, transportFailedAt, firstTokenMs } = httpAttempt
				httpAttempt = undefined
				trace({
					attempt: number,
					status: outcome,
					retryReason,
					httpStatus: status ?? null,
					durationMs: Math.round(
						(transportFailedAt ?? performance.now()) - started,
					),
					firstTokenMs,
					streamed: live,
				})
			}
			let result: AssistantMessage
			const cacheRetention =
				options?.cacheRetention === 'long' && !supportsLongCacheRetention(model)
					? 'short'
					: options?.cacheRetention
			const headerMaxRetries = headerRetryAllowance()
			let headerFetchCount = 0
			try {
				// Header-stage transport retry (connection errors, 408/429/5xx
				// rejections before the response starts) is delegated to pi-ai.
				const stream = streamSimple(model, context, {
					...options,
					...(cacheRetention !== undefined ? { cacheRetention } : {}),
					maxTokens,
					signal,
					timeoutMs: headerDeadline,
					maxRetries: headerMaxRetries,
					fetch: async (input, init) => {
						if (httpAttempt) {
							finishAttempt(status === undefined ? 'network' : 'http_error')
							retryReason = 'transport'
						}
						headerFetchCount += 1
						if (headerFetchCount > 1) {
							if (!debitTransportRetry('header retry')) {
								throw new Error('Retry budget exhausted')
							}
							headerRetries += 1
						}
						status = undefined
						fields = ''
						if (spendError) throw spendError
						if (trace)
							httpAttempt = {
								number: ++httpAttempts,
								started: performance.now(),
								firstTokenMs: null,
							}
						const response = await fetch(input, init).catch((error) => {
							if (httpAttempt) httpAttempt.transportFailedAt = performance.now()
							if (error instanceof SpendBudgetError) spendError = error
							throw error
						})
						status = response.status
						if (httpAttempt && !response.ok)
							httpAttempt.transportFailedAt = performance.now()
						if (
							!response.ok &&
							response.headers.get('content-type')?.includes('json')
						) {
							fields = await response
								.clone()
								.json()
								.then(errorFields, () => '')
						}
						return response
					},
					async onResponse(response, currentModel) {
						headersReceived = true
						resetWatchdog()
						await options?.onResponse?.(response, currentModel)
					},
					async onProviderStreamEvent(event, currentModel) {
						resetWatchdog()
						const codes = errorFields(event)
						if (codes) fields = codes
						await options?.onProviderStreamEvent?.(event, currentModel)
					},
				})
				for await (const event of stream) {
					if (event.type === 'done' || event.type === 'error') continue
					if (
						httpAttempt?.firstTokenMs === null &&
						((event.type === 'text_delta' && event.delta.trim()) ||
							event.type === 'toolcall_delta')
					)
						httpAttempt.firstTokenMs = Math.round(
							performance.now() - httpAttempt.started,
						)
					if (
						!live &&
						policy.streaming &&
						((event.type === 'text_delta' && event.delta.trim()) ||
							event.type === 'toolcall_start')
					) {
						live = true
						for (const pending of buffered) output.push(pending)
						buffered.length = 0
					}
					if (live) output.push(event)
					else buffered.push(event)
				}
				result = await stream.result()
			} catch (error) {
				finishAttempt(options?.signal?.aborted ? 'cancelled' : 'internal')
				throw error
			} finally {
				clearTimeout(timer)
			}
			if (spendError) {
				finishAttempt(spendError.code)
				return fail(spendError.code, spendError.message, undefined, spendError)
			}
			// Failed transports report zero usage; recording those rows would
			// write noise into the consumer-facing usage table, while a reply
			// that actually carried billable usage must be attributed even when
			// the stream then failed.
			if (
				result.usage.totalTokens +
					result.usage.cacheRead +
					result.usage.cacheWrite >
				0
			)
				recordTextUsage(model.id, result.usage, textUsageSlots.get(model))
			usage = usage ? sumUsage(usage, result.usage) : result.usage
			const empty =
				(result.stopReason === 'stop' || result.stopReason === 'length') &&
				!result.content.some(
					(part) =>
						(part.type === 'text' && part.text.trim()) ||
						(result.stopReason === 'length' && part.type === 'toolCall'),
				)
			const watchdog = idle.signal.aborted
			const reasoningOnly =
				!watchdog &&
				empty &&
				result.content.some(
					(part) => part.type === 'thinking' && part.thinking.trim(),
				)
			const code =
				watchdog || empty
					? 'network'
					: classify(result, status, fields, model.contextWindow)
			const failedResult =
				result.stopReason === 'error' ||
				result.stopReason === 'aborted' ||
				result.stopReason === 'pending'
			if (isDeadlineExceeded()) {
				finishAttempt('timed_out')
				return fail('timed_out', undefined, result)
			}
			const cancelled = isCallerCancelled()
			if (cancelled) {
				finishAttempt('cancelled')
				return fail('cancelled', undefined, result)
			}
			if (reasoningOnly) {
				finishAttempt('reasoning_limit')
				// The raise is only worthwhile when it actually admits more output
				// than the current cap. `streamSimple` clamps every request into
				// the remaining context window, so compare what the clamp would
				// admit for both caps — but measure the clamp against the caps
				// themselves, since pi-ai's floor for tiny windows inflates small
				// values and would make a real raise look impossible.
				const raised = Math.min(maxTokens * 2, outputLimit)
				// The clamp shrinks both caps by the same context reservation, so
				// the raw comparison decides whether a retry would actually send
				// a larger request; `model.maxTokens` is the configured default
				// ceiling, not a hard cap — `outputLimit` is the caller's
				// deliberate override and may exceed it.
				const canRaise = raised > maxTokens
				if (!reasoningRetried && !live && canRaise) {
					reasoningRetried = true
					maxTokens = raised
					return attempt('reasoning')
				}
				return fail('reasoning_limit', undefined, result)
			}
			if (
				!watchdog &&
				!empty &&
				(result.stopReason === 'stop' ||
					result.stopReason === 'length' ||
					result.stopReason === 'toolUse' ||
					result.stopReason === 'deferred')
			) {
				finishAttempt('completed')
				const message = { ...result, usage }
				for (const event of buffered) output.push(event)
				// The terminal done event both resolves stream.result() and ends iteration.
				output.push({
					type: 'done',
					reason: result.stopReason,
					message,
				})
				return
			}
			// so the turn had no side effects and restarting it is safe. pi-ai's
			// transport retries already cover connection failures and 408/409/429/5xx
			// rejections before the response starts, so a definitive HTTP error
			// status is final here — resending the turn would multiply requests
			// against a provider that already answered. Resends cover the
			// complementary set pi-ai cannot retry: watchdog aborts, mid-stream
			// interruptions, empty replies, and rejections whose provider error
			// is transient despite a definitive status (e.g. a 400 that carries
			// service_unavailable, which pi-ai's status-based policy skips).
			const interrupted =
				watchdog ||
				empty ||
				(headersReceived &&
					(failedResult || isRetryableAssistantError(result))) ||
				// Definitive-status rejections pi-ai's status-based retry policy
				// skips (4xx other than 408/409/429) can still carry a transient
				// provider error (e.g. a 400 service_unavailable); they are the
				// one header-stage failure class a whole-turn resend covers,
				// because pi-ai never retried them.
				(!headersReceived &&
					status !== undefined &&
					status >= 400 &&
					status < 500 &&
					status !== 408 &&
					status !== 409 &&
					status !== 429 &&
					isRetryableAssistantError(result))
			const transient = code === 'network' && interrupted
			finishAttempt(watchdog ? 'idle_timeout' : empty ? 'empty' : code)
			const canTransportRetry =
				!live &&
				transient &&
				retryOwner === 'transport' &&
				(execution
					? canDebitTransportRetry()
					: turnRetries < (policy.turnRetries ?? 2))
			if (canTransportRetry) {
				const retryReason = watchdog
					? 'stream idle timeout (watchdog)'
					: empty
						? 'empty model response'
						: (result.errorMessage ?? 'provider error')
				if (execution && !debitTransportRetry(retryReason, code)) {
					return fail(
						isDeadlineExceeded() ? 'timed_out' : code,
						retryReason,
						result,
					)
				}
				turnRetries++
				const delay = retryDelayMs({ baseDelayMs: 1000 }, turnRetries)
				const rem = remainingDeadlineMs()
				if (rem !== undefined && rem <= delay)
					return fail('timed_out', undefined, result)
				if (await sleep(delay, effectiveSignal)) {
					return fail(
						isDeadlineExceeded() ? 'timed_out' : 'cancelled',
						undefined,
						result,
					)
				}
				return attempt('stream')
			}
			if (transient)
				console.warn('Model request failed after retries', {
					model: model.id,
					status,
					errorClass: code,
					reason: watchdog
						? 'stream idle timeout (watchdog)'
						: empty
							? 'empty model response'
							: (result.errorMessage ?? 'provider error'),
					elapsedMs: Date.now() - started,
				})
			return fail(
				code,
				watchdog
					? 'Model stream idle timeout (watchdog)'
					: empty
						? 'Model returned an empty response'
						: // Keep the provider's own error text after the code prefix:
							// callers surface this message as the failure reason (import
							// findings, screening reports), and the generic description
							// alone would hide why the request actually failed.
							`${descriptions[code]}: ${result.errorMessage ?? 'provider error'}`,
				result,
			)
		}
		void attempt().catch((error: unknown) => {
			// Preserve the original error so real bugs surface with their message
			// instead of a bare generic failure.
			const detail = error instanceof Error ? error.message : String(error)
			fail(
				isDeadlineExceeded()
					? 'timed_out'
					: isCallerCancelled()
						? 'cancelled'
						: 'internal',
				detail,
			)
		})
		return output
	}
}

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

function forcedProbeToolChoice(api: Api, name: string): unknown {
	switch (api) {
		case 'anthropic-messages':
			return { type: 'tool', name }
		case 'openai-completions':
			return { type: 'function', function: { name } }
		case 'openai-responses':
			return { type: 'function', name }
		case 'google-generative-ai':
			return { mode: 'ANY', allowedFunctionNames: [name] }
		default:
			return undefined
	}
}

async function probeForcedToolAndSchema(
	config: TextConnection,
	model: Model<Api>,
	options: StreamPolicy & { signal?: AbortSignal },
): Promise<{ forcedTool: CapabilityCheck; strictSchema: CapabilityCheck }> {
	const toolName = 'probe_ok'
	const probeTool = {
		name: toolName,
		description: 'Confirm connectivity and structured tool invocation.',
		parameters: {
			type: 'object',
			properties: {
				ok: { type: 'boolean' },
			},
			required: ['ok'],
			additionalProperties: false,
		},
	}
	try {
		const stream = createTextStream({
			...options,
			retryOwner: 'none',
			turnRetries: 0,
		})(
			model,
			normalizeContext({
				messages: [
					{
						role: 'user',
						content: `Call the ${toolName} tool with {"ok": true}.`,
						timestamp: Date.now(),
					},
				],
				tools: [probeTool as unknown as NonNullable<Context['tools']>[number]],
			}),
			{
				apiKey: config.apiKey,
				signal: options.signal,
				maxTokens: 64,
				cacheRetention: 'none',
				toolChoice: forcedProbeToolChoice(model.api, toolName),
			} as TextStreamOptions,
		)
		const result = await stream.result()
		if (result.stopReason === 'error' || result.stopReason === 'aborted') {
			const detail =
				result.errorMessage ?? `Probe stopped with ${result.stopReason}`
			return {
				forcedTool: { supported: false, detail },
				strictSchema: { supported: false, detail },
			}
		}
		const call = result.content.find(
			(block): block is Extract<typeof block, { type: 'toolCall' }> =>
				block.type === 'toolCall' && block.name === toolName,
		)
		if (!call) {
			return {
				forcedTool: {
					supported: false,
					detail: 'Model did not invoke the forced tool',
				},
				strictSchema: {
					supported: false,
					detail: 'No tool call returned for schema validation',
				},
			}
		}
		const args = call.arguments
		const validSchema =
			typeof args === 'object' &&
			args !== null &&
			!Array.isArray(args) &&
			typeof (args as Record<string, unknown>).ok === 'boolean' &&
			Object.keys(args).every((key) => key === 'ok')
		return {
			forcedTool: { supported: true },
			strictSchema: validSchema
				? { supported: true }
				: {
						supported: false,
						detail: 'Tool arguments did not satisfy strict schema',
					},
		}
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error)
		return {
			forcedTool: { supported: false, detail },
			strictSchema: { supported: false, detail },
		}
	}
}

async function probeCancellation(
	config: TextConnection,
	model: Model<Api>,
	options: StreamPolicy,
): Promise<CapabilityCheck> {
	const controller = new AbortController()
	controller.abort(new Error('capability cancel probe'))
	try {
		const stream = createTextStream({
			...options,
			retryOwner: 'none',
			turnRetries: 0,
		})(
			model,
			normalizeContext({
				messages: [
					{
						role: 'user',
						content: 'Reply with OK.',
						timestamp: Date.now(),
					},
				],
			}),
			{
				apiKey: config.apiKey,
				signal: controller.signal,
				maxTokens: 16,
				cacheRetention: 'none',
			},
		)
		const result = await stream.result()
		return result.stopReason === 'aborted'
			? { supported: true }
			: {
					supported: false,
					detail: `Expected aborted stopReason, received ${result.stopReason}`,
				}
	} catch (error) {
		if (error instanceof TextModelError && error.code === 'cancelled') {
			return { supported: true }
		}
		return {
			supported: false,
			detail: error instanceof Error ? error.message : String(error),
		}
	}
}

export async function probeTextCapabilities(
	config: TextConnection,
	options: StreamPolicy & {
		signal?: AbortSignal
		capabilities?: readonly ModelCapability[]
		image?: ImageContent
	} = {},
): Promise<Partial<TextCapabilities>> {
	const requested = new Set<ModelCapability>(
		options.capabilities ?? [
			'forced_tool',
			'strict_schema',
			'cancel',
			...(options.image || config.vision ? (['vision'] as const) : []),
		],
	)
	const model = buildTextModel(config)
	const results: Partial<TextCapabilities> = {}
	if (requested.has('forced_tool') || requested.has('strict_schema')) {
		const probed = await probeForcedToolAndSchema(config, model, options)
		if (requested.has('forced_tool')) results.forced_tool = probed.forcedTool
		if (requested.has('strict_schema'))
			results.strict_schema = probed.strictSchema
	}
	if (requested.has('vision')) {
		const probeImage = options.image ?? textConnectionImage
		try {
			await testTextConnection(
				{ ...config, vision: true },
				{ ...options, image: probeImage, probeCapabilities: false },
			)
			results.vision = { supported: true }
		} catch (error) {
			results.vision = {
				supported: false,
				detail: error instanceof Error ? error.message : String(error),
			}
		}
	}
	if (requested.has('cancel')) {
		results.cancel = await probeCancellation(config, model, options)
	}
	return results
}

export async function testTextConnection(
	config: TextConnection,
	options: StreamPolicy & {
		signal?: AbortSignal
		image?: ImageContent
		probeCapabilities?: boolean | readonly ModelCapability[]
	} = {},
) {
	const model = buildTextModel(config)
	const stream = createTextStream(options)(
		model,
		normalizeContext({
			messages: [
				{
					role: 'user',
					content: [
						{
							type: 'text',
							text: options.image
								? 'Briefly describe the attached image in one short sentence.'
								: 'Reply with just OK.',
						},
						...(options.image ? [options.image] : []),
					],
					timestamp: Date.now(),
				},
			],
		}),
		{
			apiKey: config.apiKey,
			signal: options.signal,
			maxTokens: 32,
			// A 32-token connectivity probe has no reusable prefix, so caching
			// would only write noise into the provider's cache.
			cacheRetention: 'none',
		},
	)
	const result = await stream.result()
	if (result.stopReason === 'error' || result.stopReason === 'aborted') {
		throw textResultError(result, 'Model connection test failed')
	}
	if (!options.probeCapabilities) {
		return { usage: result.usage }
	}
	const requested: readonly ModelCapability[] =
		Array.isArray(options.probeCapabilities) &&
		options.probeCapabilities.length > 0
			? options.probeCapabilities
			: [
					'forced_tool',
					'strict_schema',
					'cancel',
					...(options.image ? (['vision'] as const) : []),
				]
	const capabilities = await probeTextCapabilities(config, {
		...options,
		capabilities: requested.filter(
			(cap) => !(cap === 'vision' && options.image !== undefined),
		),
	})
	if (requested.includes('vision') && options.image !== undefined) {
		capabilities.vision = { supported: true }
	}
	return { usage: result.usage, capabilities }
}
