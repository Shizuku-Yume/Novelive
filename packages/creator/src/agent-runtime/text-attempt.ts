import { randomUUID } from 'node:crypto'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import type {
	AssistantMessage,
	AssistantMessageEvent,
	TranscriptContext,
	Usage,
} from '@earendil-works/pi-ai'
import type { ActiveModelRequest } from '../domain/execution'
import { isResponsesTerminal, object, validTokenCount } from '../infra/usage'
import type { UsageReceipt } from '../usage'
import {
	AgentRuntimeError,
	classifyLengthLimit,
	classifyRuntimeError,
} from './errors'
import { getStreamStallError } from './stall-guard'

export type TextAttemptHooks = {
	send: StreamFn
	fetch?: typeof globalThis.fetch
	custom: boolean
	keepSystemDepth: boolean
	contextWindow(): number
	start?(): ActiveModelRequest
	dispatch?(request: ActiveModelRequest): UsageReceipt
	recordUsage(usage: Usage): void
}

function isExplicitRefusal(code: AgentRuntimeError['code']) {
	return (
		code === 'content_policy' ||
		code === 'model_unsupported' ||
		code === 'insufficient_balance' ||
		code === 'auth_failed'
	)
}

function providerRejection(payload: unknown, status?: number) {
	if (!payload || typeof payload !== 'object') return undefined
	const frame = payload as {
		error?: unknown
		response?: { error?: unknown }
		type?: string
		choices?: { delta?: { refusal?: unknown } }[]
	}
	const refusal =
		frame.type === 'response.refusal.delta' ||
		frame.type === 'response.refusal.done' ||
		(Array.isArray(frame.choices) &&
			frame.choices.some(
				(choice) =>
					typeof choice?.delta?.refusal === 'string' &&
					choice.delta.refusal.length > 0,
			))
	const cause = refusal ? 'refusal' : (frame.error ?? frame.response?.error)
	if (!cause) return undefined
	const error = classifyRuntimeError({ status, error: cause })
	return isExplicitRefusal(error.code)
		? new AgentRuntimeError(error)
		: undefined
}

// The OpenAI SDK consumes SSE error envelopes before Pi's event hook and may
// discard their machine code when the HTTP response itself succeeded.
function observeSseErrors(
	response: Response,
	observe: (payload: unknown) => void,
) {
	if (!response.body) return response
	const decoder = new TextDecoder()
	let pending = ''
	const body = response.body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(bytes, controller) {
				pending += decoder.decode(bytes, { stream: true })
				const frames = pending.split(/\r?\n\r?\n/)
				pending = frames.pop() ?? ''
				for (const frame of frames) {
					if (!/["']error["']\s*:|^event:\s*error\s*$/m.test(frame)) continue
					const data = frame
						.split(/\r?\n/)
						.filter((line) => line.startsWith('data:'))
						.map((line) => line.slice(5).replace(/^ /, ''))
						.join('\n')
					try {
						const payload: unknown = JSON.parse(data)
						observe(
							/^event:\s*error\s*$/m.test(frame) ? { error: payload } : payload,
						)
					} catch (error) {
						if (!(error instanceof SyntaxError)) throw error
						// The SDK still receives the bytes and reports malformed frames.
					}
				}
				controller.enqueue(bytes)
			},
		}),
	)
	return new Response(body, {
		status: response.status,
		headers: response.headers,
	})
}

function retryAfterMs(response: Response) {
	const value = response.headers.get('retry-after')
	if (!value) return 0
	const seconds = Number(value)
	const delay = Number.isFinite(seconds)
		? seconds * 1000
		: Date.parse(value) - Date.now()
	return Number.isFinite(delay) ? Math.max(0, delay) : 0
}

function completeTextReply(message: AssistantMessage) {
	return message.content.some(
		(block) =>
			(block.type === 'text' && block.text.trim() !== '') ||
			block.type === 'toolCall',
	)
}

function emptyTextReply() {
	return new AgentRuntimeError({
		code: 'invalid_output',
		title: '模型没有给出回复',
		message: '没有收到正文或可执行的工具调用。',
		suggestion: '可保留现有成果并继续当前步骤。',
		actions: ['retry', 'switch_model'],
		retryable: true,
	})
}

function reportsZeroTokens(usage: unknown) {
	if (!usage) return false
	const fields = object(usage)
	return (
		fields.total_tokens === 0 ||
		((fields.prompt_tokens ?? fields.input_tokens) === 0 &&
			(fields.completion_tokens ?? fields.output_tokens) === 0)
	)
}

export async function sendAttempt(
	hooks: TextAttemptHooks,
	model: Parameters<StreamFn>[0],
	context: TranscriptContext,
	options: Parameters<StreamFn>[2],
	onEvent: (event: AssistantMessageEvent) => void,
) {
	const request = hooks.start?.()
	const requestKey = request?.requestKey ?? randomUUID()
	const dispatch = () => (request ? hooks.dispatch?.(request) : undefined)
	let receipt = hooks.custom ? dispatch() : undefined
	let transportCause: unknown
	let rejection: AgentRuntimeError | undefined
	let status: number | undefined
	let requestId: string | undefined
	let retryDelay = 0
	let phase = 'first'
	let partial: AssistantMessage | undefined
	let toolProgress = false
	let terminated = false
	const transport = options?.fetch ?? hooks.fetch ?? globalThis.fetch
	const target =
		hooks.keepSystemDepth &&
		model.api === 'openai-completions' &&
		model.provider === 'openai'
			? {
					...model,
					compat: { supportsMidConvoSystemMessages: true, ...model.compat },
				}
			: model
	let failedUsage: Record<string, unknown> | undefined
	let reportedZero = false
	let zeroAnthropicInput = false
	// Pi normalizes missing usage to zeros. Only raw provider fields can prove zero.
	const observeUsage = (payload: unknown) => {
		const frame = object(payload)
		if (model.api === 'anthropic-messages') {
			if (frame.type === 'message_start')
				zeroAnthropicInput =
					object(object(frame.message).usage).input_tokens === 0
			else if (frame.type === 'message_delta') {
				const usage = object(frame.usage)
				reportedZero ||=
					usage.output_tokens === 0 &&
					(usage.input_tokens === 0 ||
						(usage.input_tokens == null && zeroAnthropicInput))
			} else if (frame.type === 'message')
				reportedZero ||= reportsZeroTokens(frame.usage)
		} else if (model.api === 'openai-responses') {
			if (isResponsesTerminal(frame.type)) {
				const usage = object(frame.response).usage
				reportedZero ||= reportsZeroTokens(usage)
				// Pi throws on response.failed before copying the provider's counters.
				if (frame.type === 'response.failed' && usage)
					failedUsage = object(usage)
			} else if (frame.object === 'response')
				reportedZero ||= reportsZeroTokens(frame.usage)
		} else if (model.api === 'openai-completions') {
			reportedZero ||= reportsZeroTokens(
				frame.usage ??
					(Array.isArray(frame.choices) && frame.choices[0]?.usage),
			)
		}
	}
	const stream = await hooks.send(target, context, {
		...options,
		maxRetries: 0,
		headers: { ...options?.headers, 'Idempotency-Key': requestKey },
		fetch: async (input, init) => {
			receipt ??= dispatch()
			const response = await transport(input, init).catch((cause: unknown) => {
				transportCause = cause
				throw cause
			})
			if (!response.ok) {
				status = response.status
				retryDelay = retryAfterMs(response)
				if (status >= 400 && status < 500 && status !== 408) request?.reject()
			}
			if (
				response.ok &&
				response.headers.get('content-type')?.includes('application/json')
			) {
				try {
					const payload: unknown = await response.clone().json()
					observeUsage(payload)
					rejection = providerRejection(payload, status)
				} catch (error) {
					if (!(error instanceof SyntaxError)) throw error
					// The SDK handles malformed JSON on the original response.
				}
			}
			if (
				response.ok &&
				(model.api === 'openai-completions' ||
					model.api === 'openai-responses') &&
				response.headers.get('content-type')?.includes('text/event-stream')
			) {
				return observeSseErrors(response, (payload) => {
					rejection ??= providerRejection(payload)
				})
			}
			return response
		},
		onProviderStreamEvent: async (event, target) => {
			observeUsage(event)
			rejection ??= providerRejection(event, status)
			await options?.onProviderStreamEvent?.(event, target)
		},
		onResponse: async (response, target) => {
			requestId =
				response.headers['x-request-id'] ?? response.headers['request-id']
			if (requestId && response.status >= 200 && response.status < 300)
				request?.accept(requestId)
			await options?.onResponse?.(response, target)
		},
	})
	for await (const event of stream) {
		if (event.type === 'done' || event.type === 'error') {
			terminated = true
			break
		}
		partial = event.partial
		if (event.type.startsWith('thinking_')) phase = 'thinking'
		else if (event.type.startsWith('text_')) phase = 'text'
		else if (event.type.startsWith('toolcall_')) phase = 'tool'
		if (event.type === 'toolcall_delta' && event.delta.length)
			toolProgress = true
		onEvent(event)
	}
	const message = await stream.result()
	if (message.responseId) request?.accept(message.responseId)
	const aborted = message.stopReason === 'aborted' || !!options?.signal?.aborted
	const draft = partial ?? message
	const hasOutput =
		toolProgress ||
		draft.content.some(
			(block) => block.type === 'text' && block.text.trim() !== '',
		)
	const empty =
		!rejection && message.stopReason === 'stop' && !completeTextReply(message)
	const error =
		rejection ??
		(message.stopReason === 'length'
			? new AgentRuntimeError(
					classifyLengthLimit(message.usage, hooks.contextWindow()),
				)
			: empty
				? emptyTextReply()
				: message.stopReason === 'error' || !terminated
					? (getStreamStallError(message) ??
						new AgentRuntimeError(
							classifyRuntimeError(
								{
									status,
									errorMessage: message.errorMessage,
									rawStopReason: message.rawStopReason,
									cause: transportCause,
								},
								// 已经在思考或作答时断开，错误文字认不出来也是回复没收完。
								hasOutput || phase !== 'first',
								aborted,
							),
						))
					: undefined)
	const refused = !!error && isExplicitRefusal(error.code)
	if (refused) request?.rejectText()
	let usage = message.usage
	if (failedUsage) {
		const { input_tokens: input, output_tokens: output } = failedUsage
		const details = object(failedUsage.input_tokens_details)
		const cacheRead = details.cached_tokens ?? 0
		const cacheWrite = details.cache_write_tokens ?? 0
		if (
			validTokenCount(input) &&
			validTokenCount(output) &&
			validTokenCount(cacheRead) &&
			validTokenCount(cacheWrite)
		) {
			usage = {
				...usage,
				input: Math.max(0, input - cacheRead - cacheWrite),
				output,
				cacheRead,
				cacheWrite,
				totalTokens: input + output,
			}
		}
	}
	if (
		(!request || receipt) &&
		(reportedZero ||
			usage.totalTokens > 0 ||
			usage.input > 0 ||
			usage.output > 0 ||
			usage.cacheRead > 0 ||
			usage.cacheWrite > 0)
	) {
		hooks.recordUsage(usage)
		receipt?.({
			inputTokens: usage.input,
			outputTokens: usage.output,
			cacheReadTokens: usage.cacheRead,
		})
	}
	return {
		request,
		message,
		draft,
		refused,
		error,
		empty,
		aborted,
		retryDelay,
		phase,
		requestId,
	}
}
