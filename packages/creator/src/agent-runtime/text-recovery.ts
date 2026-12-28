import { setTimeout as wait } from 'node:timers/promises'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import {
	type AssistantMessage,
	type AssistantMessageEvent,
	createAssistantMessageEventStream,
} from '@earendil-works/pi-ai'
import type { SessionDeltaEvent } from '../contract/sessions'
import { recoveryTime } from '../infra/retry-after'
import { usageConnections } from '../usage'
import {
	patientDelays,
	reconnectDelays,
	waitForNetwork,
	waitUntil,
} from './connectivity'
import {
	AgentRuntimeError,
	classifyRuntimeError,
	type RuntimeErrorCode,
} from './errors'
import { sanitizeUserFacingError } from './presentation'
import { emptyUsage } from './stall-guard'
import { sendAttempt, type TextAttemptHooks } from './text-attempt'
import { planRecovery } from './text-recovery-plan'

const textRetryLimit = 2
const outages = new Set<RuntimeErrorCode>([
	'network_error',
	'service_unavailable',
])
// Once a model is rate limited, release retries one at a time. Quotas are per
// model: switching to another one on the same connection must not wait.
const throttled = new Map<
	string,
	{
		until: number
		sending?: Promise<void>
	}
>()

function throttleTextProvider(key: string, delay: number) {
	const throttle = throttled.get(key)
	const until = Date.now() + delay
	if (throttle) throttle.until = Math.max(throttle.until, until)
	else throttled.set(key, { until })
}

async function takeTextProviderSlot(key: string, signal?: AbortSignal) {
	while (true) {
		signal?.throwIfAborted()
		const throttle = throttled.get(key)
		if (!throttle) return undefined
		const delay = throttle.until - Date.now()
		if (delay > 0) await wait(delay, undefined, { signal })
		else if (throttle.sending) {
			await waitUntil(throttle.sending, signal)
		} else {
			const { promise, resolve } = Promise.withResolvers<void>()
			throttle.sending = promise
			return () => {
				throttle.sending = undefined
				if (throttle.until <= Date.now()) throttled.delete(key)
				resolve()
			}
		}
	}
}

function safeTextDiagnostic(value: string | undefined) {
	return value &&
		/^[a-z0-9][a-z0-9._:-]{0,126}$/i.test(value) &&
		!/^(?:sk[-_]|bearer|key[-_]|token[-_])/i.test(value)
		? value
		: undefined
}

function safeReplyDraft(message: AssistantMessage) {
	const text = message.content
		.flatMap((block) => (block.type === 'text' ? [block.text] : []))
		.join('\n')
	if (
		!text ||
		/(?:^|\s)(?:[a-z]:[\\/]|\.{0,2}\/|~\/)|\b(?:bearer|authorization|sk[-_]|token|secret|password)\b/i.test(
			text,
		)
	)
		return undefined
	return (
		text
			.split(/\r?\n/)
			.map((line) => sanitizeUserFacingError(line, ''))
			.filter(Boolean)
			.join('\n')
			.slice(0, 3000) || undefined
	)
}

type Recovery = NonNullable<SessionDeltaEvent['payload']['recovery']>

type TextRecoveryHooks = TextAttemptHooks & {
	recovery?(progress: Recovery): void
	failure(error: AgentRuntimeError): void
	/** 没人盯着的后台制作：服务中断时多等一阵。 */
	background?: boolean
}

function appendCompletion(message: AssistantMessage, prefix: string) {
	if (!prefix) return message
	const [first, ...remaining] = message.content
	const content =
		first?.type === 'text'
			? [
					{
						...first,
						text: first.text.startsWith(prefix)
							? first.text
							: prefix + first.text,
					},
					...remaining,
				]
			: [{ type: 'text' as const, text: prefix }, ...message.content]
	return { ...message, content }
}

export function recoverTextStream(hooks: TextRecoveryHooks): StreamFn {
	return (model, originalContext, callOptions) => {
		const output = createAssistantMessageEventStream()
		const signal = callOptions?.signal
		const connection = usageConnections.get(model)
		const provider =
			connection?.providerId ?? `${model.provider}:${model.baseUrl}`
		const quota = `${provider}\n${model.id}`
		const started = Date.now()
		let began = false
		const forward = (event: AssistantMessageEvent) => {
			if (event.type === 'start') {
				if (began) return
				began = true
			}
			output.push(event)
		}
		const fail = (
			message: AssistantMessage,
			reason: 'error' | 'aborted',
			error?: AgentRuntimeError,
		) => {
			if (error) {
				hooks.failure(error)
				console.warn('Text request failed', {
					model: model.id,
					code: error.code,
					status: error.structured.statusCode,
					message: error.message,
				})
			}
			output.push({
				type: 'error',
				reason,
				error: {
					...message,
					content: [],
					stopReason: reason,
					errorMessage: error?.message,
				},
			})
		}

		void (async () => {
			let context = originalContext
			let maxTokens = callOptions?.maxTokens
			let previousCode: RuntimeErrorCode | undefined
			let prefix = ''
			let limit = textRetryLimit
			for (let attempt = 0; attempt <= limit; attempt++) {
				if (attempt > 0) await waitForNetwork(model.baseUrl, signal)
				let release = await takeTextProviderSlot(quota, signal)
				try {
					if (attempt > 0) await waitForNetwork(model.baseUrl, signal)
					signal?.throwIfAborted()
					const result = await sendAttempt(
						hooks,
						model,
						context,
						{ ...callOptions, maxTokens },
						forward,
					)
					const { message, error } = result
					if (result.aborted) return fail(message, 'aborted')
					if (!error) {
						if (attempt > 0 && previousCode)
							hooks.recovery?.({
								state: 'recovered',
								attempt,
								limit,
								code: previousCode,
							})
						output.push({
							type: 'done',
							reason: message.stopReason as 'stop' | 'toolUse' | 'deferred',
							message: appendCompletion(message, prefix),
						})
						return
					}

					const plan = planRecovery(error, context, message, result.empty)
					// Explicit HTTP refusals are settled at the transport. This
					// operation only marks the remaining ambiguous text receipts.
					if (plan.replayable) result.request?.allowTextReplay()
					const outage = outages.has(error.code) && result.phase === 'first'
					// 没有可用渠道时久等没有用，早点告诉创作者换模型。
					const delays =
						hooks.background && !error.structured.details?.noChannel
							? patientDelays
							: reconnectDelays
					limit = outage ? delays.length : textRetryLimit
					const delay = Math.max(
						result.retryDelay,
						outage ? (delays[attempt] ?? 0) : 250 * 2 ** attempt,
					)
					const recovery = recoveryTime(result.retryDelay)
					if (error.code === 'rate_limited' && !recovery)
						throttleTextProvider(quota, delay)
					if (attempt >= limit || !plan.context || recovery) {
						return fail(
							message,
							'error',
							new AgentRuntimeError({
								...error.structured,
								...(plan.replayable
									? {
											retryable: true,
											actions: ['retry', 'switch_model'],
											suggestion: error.structured.details?.noChannel
												? `已保留此前的成果。${error.structured.suggestion}`
												: '已保留此前的成果。',
										}
									: {}),
								...(recovery
									? {
											title:
												error.code === 'rate_limited'
													? '这个模型的额度用完了'
													: error.structured.title,
											message: `供应商要求等到 ${recovery} 再用这个模型，换一个模型就能接着做。`,
											suggestion: '已保留此前的成果。',
										}
									: {}),
								diagnostic: {
									provider:
										connection?.providerName ??
										safeTextDiagnostic(model.provider),
									providerId: connection?.providerId,
									model:
										safeTextDiagnostic(model.id) ??
										(sanitizeUserFacingError(model.id, '') || undefined),
									phase:
										typeof error.structured.details?.phase === 'string'
											? error.structured.details.phase
											: result.phase,
									attempts: attempt + 1,
									elapsedMs: Date.now() - started,
									requestId: safeTextDiagnostic(
										message.responseId ?? result.requestId,
									),
									draft: result.refused
										? undefined
										: safeReplyDraft(appendCompletion(result.draft, prefix)),
								},
							}),
						)
					}
					context = plan.context
					prefix += plan.prefix ?? ''
					if (plan.increaseOutput && (maxTokens ?? 0) < model.maxTokens)
						maxTokens = model.maxTokens
					previousCode = error.code
					hooks.recovery?.({
						state: 'retrying',
						attempt: attempt + 1,
						limit,
						code: error.code,
					})
					release?.()
					release = undefined
					await wait(delay, undefined, { signal })
				} finally {
					release?.()
				}
			}
		})().catch((cause: unknown) => {
			const reason = signal?.aborted ? 'aborted' : 'error'
			fail(
				{
					role: 'assistant',
					content: [],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: emptyUsage(),
					stopReason: reason,
					timestamp: Date.now(),
				},
				reason,
				reason === 'error'
					? new AgentRuntimeError(classifyRuntimeError(cause), cause)
					: undefined,
			)
		})
		return output
	}
}
