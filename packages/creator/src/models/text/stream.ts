import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEvent,
	createAssistantMessageEventStream,
	type SimpleStreamOptions,
	type StreamFunction,
	type Usage,
} from '@earendil-works/pi-ai'
import { streamSimple } from '@earendil-works/pi-ai/compat'
import {
	isRetryableAssistantError,
	retryDelayMs,
} from '@earendil-works/pi-ai/utils/retry'
import {
	beginContextUsage,
	SpendBudgetError,
	TextReceipt,
	textCounters,
	type UsageReceipt,
} from '../../infra/usage'
import { createReplayFetch } from '../../replay/index.js'
import {
	classify,
	descriptions,
	errorFields,
	failed,
	type RetryOwner,
	retryMetadata,
	spendRefusals,
	type TextModelErrorCode,
} from './errors.js'
import { type BoundTextModel, supportsLongCacheRetention } from './model.js'
import type { RunExecution } from './policy.js'
import { createStreamBudget } from './stream-budget.js'
import { type ModelAttemptTrace, modelAttemptTrace } from './trace-context.js'
import { sumUsage } from './usage.js'
import { compactContextImages } from './vision-image.js'

type Code = TextModelErrorCode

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

export type TextStreamOptions = SimpleStreamOptions & {
	/** Additional output ceiling on top of the model and context clamp. */
	outputLimit?: number
	/** Shared execution controller overriding StreamPolicy.execution when provided. */
	execution?: RunExecution
}

const watchdogMs = 90_000
const minHeaderDeadlineMs = 90_000
const maxHeaderDeadlineMs = 600_000
const headerMsPerOutputToken = 25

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
	return (model: BoundTextModel, context, options) => {
		const output = createAssistantMessageEventStream()
		const trace = modelAttemptTrace.getStore()
		let httpAttempts = 0
		// streamSimple already clamps maxTokens into the context window with a
		// usage-anchored estimate plus safety margin. `outputLimit` is the
		// caller-side ceiling for the reasoning-retry raise, and may only
		// lower the configured model ceiling.
		const outputLimit = Math.min(
			options?.outputLimit ?? model.maxTokens,
			model.maxTokens,
		)
		let maxTokens = Math.min(outputLimit, options?.maxTokens ?? model.maxTokens)
		let usage: Usage | undefined
		let reasoningRetried = false
		let turnRetries = 0
		const execution = options?.execution ?? policy.execution
		const retryOwner: RetryOwner =
			policy.retryOwner ?? execution?.retryOwner ?? 'transport'
		const streamStarted = Date.now()
		const effectiveSignal = options?.signal ?? execution?.signal
		const {
			remainingDeadlineMs,
			isDeadlineExceeded,
			isCallerCancelled,
			canDebitTransportRetry,
			debitTransportRetry,
			headerRetryAllowance,
		} = createStreamBudget({
			policy,
			execution,
			effectiveSignal,
			retryOwner,
			streamStarted,
		})
		let headerRetries = 0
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
		let preparedContextPromise: Promise<typeof context> | undefined
		async function attempt(
			retryReason: ModelAttemptTrace['retryReason'] = null,
		): Promise<void> {
			if (isDeadlineExceeded()) return fail('timed_out')
			if (isCallerCancelled()) return fail('cancelled')
			if (!preparedContextPromise) {
				preparedContextPromise = compactContextImages(context)
			}
			const effectiveContext = await preparedContextPromise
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
			let receipt: UsageReceipt | undefined
			let evidence: TextReceipt | undefined
			const cacheRetention =
				options?.cacheRetention === 'long' && !supportsLongCacheRetention(model)
					? 'short'
					: options?.cacheRetention
			const headerMaxRetries = headerRetryAllowance()
			let headerFetchCount = 0
			try {
				// Header-stage transport retry (connection errors, 408/429/5xx
				// rejections before the response starts) is delegated to pi-ai.
				const stream = streamSimple(model, effectiveContext, {
					...options,
					reasoning:
						options?.reasoning ??
						(model.thinkingLevel === 'off' ? undefined : model.thinkingLevel),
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
						receipt = beginContextUsage(model.id, 'text', model)
						if (receipt) evidence = new TextReceipt()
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
								.then(errorFields, (error: unknown) => {
									// A non-JSON error body is an expected branch — the provider
									// answered with an empty or non-JSON payload — and yields no
									// classifier fields; anything besides the JSON SyntaxError
									// is a real bug and propagates.
									if (!(error instanceof SyntaxError)) throw error
									return ''
								})
						}
						return response
					},
					async onResponse(response, currentModel) {
						headersReceived = true
						resetWatchdog()
						await options?.onResponse?.(response, currentModel)
					},
					async onProviderStreamEvent(event, currentModel) {
						evidence?.observe(event)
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
			const reported = evidence?.reported(result.usage)
			if (reported) receipt?.(textCounters(reported))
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
