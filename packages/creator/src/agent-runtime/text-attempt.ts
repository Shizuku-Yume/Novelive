import { randomUUID } from 'node:crypto'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import type {
	AssistantMessage,
	AssistantMessageEvent,
	TranscriptContext,
	Usage,
} from '@earendil-works/pi-ai'
import type { ActiveModelRequest } from '../domain/execution'
import { retryAfterMs } from '../infra/retry-after'
import { TextReceipt, textCounters } from '../infra/usage'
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
	beginUsage?(requestKey: string): UsageReceipt
	recordUsage(usage: Usage): void
}

// SDK 的错误字符串可能包含整个响应，也可能只是合成的状态描述。
// 400 只从服务端明确给出的错误字段取诊断，不转发其他字段或请求正文。
async function badRequest(response: Response, apiKey?: string) {
	const type = response.headers.get('content-type')?.toLowerCase() ?? ''
	let body: unknown
	if (type.includes('json')) {
		try {
			body = await response.clone().json()
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw error
		}
	} else if (type.includes('text/plain')) {
		body = await response.clone().text()
	}
	const cause =
		body && typeof body === 'object' && 'error' in body ? body.error : body
	const fields =
		cause && typeof cause === 'object' ? (cause as Record<string, unknown>) : {}
	const message = typeof cause === 'string' ? cause : fields.message
	return new AgentRuntimeError(
		classifyRuntimeError({
			status: response.status,
			message:
				typeof message === 'string' && apiKey
					? message.split(apiKey, 1)[0]
					: message,
			code: fields.code,
			type: fields.type,
			param: fields.param,
		}),
	)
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

export async function sendAttempt(
	hooks: TextAttemptHooks,
	model: Parameters<StreamFn>[0],
	context: TranscriptContext,
	options: Parameters<StreamFn>[2],
	onEvent: (event: AssistantMessageEvent) => void,
) {
	const request = hooks.start?.()
	const requestKey = request?.requestKey ?? randomUUID()
	const dispatch = () =>
		request ? hooks.dispatch?.(request) : hooks.beginUsage?.(requestKey)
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
	const evidence = new TextReceipt()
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
				retryDelay = retryAfterMs(response.headers)
				if (status >= 400 && status < 500 && status !== 408) request?.reject()
				if (status === 400)
					rejection = await badRequest(response, options?.apiKey)
			}
			if (
				response.ok &&
				response.headers.get('content-type')?.includes('application/json')
			) {
				try {
					const payload: unknown = await response.clone().json()
					evidence.observe(payload)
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
			evidence.observe(event)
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
	const usage = evidence.reported(message.usage)
	if ((!request || receipt) && usage) {
		hooks.recordUsage(usage)
		if (receipt) receipt(textCounters(usage))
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
