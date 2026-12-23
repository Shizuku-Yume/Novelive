import {
	Agent,
	type AgentEvent,
	type AgentMessage,
	type AgentOptions,
	type AgentTool,
	type AgentToolResult,
	type AgentToolUpdateCallback,
	type StreamFn,
	type ThinkingLevel,
} from '@earendil-works/pi-agent-core'
import {
	type Api,
	type AssistantMessage,
	type CacheRetention,
	calculateCost,
	type ImageContent,
	type Model,
	normalizeContext,
	type SimpleStreamOptions,
	type TranscriptContext,
	type Usage,
} from '@earendil-works/pi-ai'
import { streamSimple } from '@earendil-works/pi-ai/compat'
import type { BoundTextModel } from '../models'
import { AgentRuntimeError, classifyRuntimeError } from './errors.js'
import {
	getStreamStallError,
	type StallGuardOptions,
	watchToolLoops,
	wrapStreamWithStallGuard,
} from './stall-guard.js'
import { recoverTextStream } from './text-recovery.js'

export interface CoreStreamOptions {
	fetch?: typeof globalThis.fetch
	streamFn?: StreamFn
	apiKey?: string
	cacheRetention?: CacheRetention
	headers?: Record<string, string | null>
	samplingParams?: Record<string, unknown>
	stallGuard?: StallGuardOptions | false
}

/** 多数接口的工具回执不带出错标记，只看文字，模型会把报错当成做完了。 */
function markFailures(context: TranscriptContext): TranscriptContext {
	if (!context.messages.some((m) => m.role === 'toolResult' && m.isError))
		return context
	return normalizeContext({
		...context,
		messages: context.messages.map((m) =>
			m.role === 'toolResult' && m.isError
				? {
						...m,
						content: [{ type: 'text', text: '【没有成功】' }, ...m.content],
					}
				: m,
		),
	})
}

export function createCoreStreamFn(options?: CoreStreamOptions): StreamFn {
	const rawBase: StreamFn = options?.streamFn ?? streamSimple
	const baseStreamFn: StreamFn = (model, context, callOptions) => {
		const mergedHeaders =
			options?.headers || callOptions?.headers
				? { ...options?.headers, ...callOptions?.headers }
				: undefined
		const mergedSamplingParams =
			options?.samplingParams || callOptions?.samplingParams
				? { ...options?.samplingParams, ...callOptions?.samplingParams }
				: undefined
		const cacheRetention =
			callOptions?.cacheRetention ?? options?.cacheRetention
		const fetchFn = callOptions?.fetch ?? options?.fetch
		const apiKey = callOptions?.apiKey ?? options?.apiKey

		const mergedOptions: SimpleStreamOptions = {
			...callOptions,
			...(fetchFn !== undefined ? { fetch: fetchFn } : {}),
			...(apiKey !== undefined ? { apiKey } : {}),
			...(cacheRetention !== undefined ? { cacheRetention } : {}),
			...(mergedHeaders !== undefined ? { headers: mergedHeaders } : {}),
			...(mergedSamplingParams !== undefined
				? { samplingParams: mergedSamplingParams }
				: {}),
		}
		return rawBase(model, markFailures(context), mergedOptions)
	}

	if (options?.stallGuard === false) {
		return baseStreamFn
	}
	return wrapStreamWithStallGuard(baseStreamFn, options?.stallGuard)
}

export function sumUsage(usages: readonly Usage[], model?: Model<Api>): Usage {
	let input = 0
	let output = 0
	let cacheRead = 0
	let cacheWrite = 0
	let cacheWrite1h: number | undefined
	let reasoning: number | undefined
	let totalTokens = 0
	let costInput = 0
	let costOutput = 0
	let costCacheRead = 0
	let costCacheWrite = 0
	let costTotal = 0
	let allFromProvider = usages.length > 0

	for (const usage of usages) {
		input += usage.input
		output += usage.output
		cacheRead += usage.cacheRead
		cacheWrite += usage.cacheWrite
		if (usage.cacheWrite1h !== undefined) {
			cacheWrite1h = (cacheWrite1h ?? 0) + usage.cacheWrite1h
		}
		if (usage.reasoning !== undefined) {
			reasoning = (reasoning ?? 0) + usage.reasoning
		}
		totalTokens += usage.totalTokens
		costInput += usage.cost.input
		costOutput += usage.cost.output
		costCacheRead += usage.cost.cacheRead
		costCacheWrite += usage.cost.cacheWrite
		costTotal += usage.cost.total
		if (usage.cost.totalFromProvider !== true) {
			allFromProvider = false
		}
	}

	const total: Usage = {
		input,
		output,
		cacheRead,
		cacheWrite,
		...(cacheWrite1h !== undefined ? { cacheWrite1h } : {}),
		...(reasoning !== undefined ? { reasoning } : {}),
		totalTokens,
		cost: {
			input: costInput,
			output: costOutput,
			cacheRead: costCacheRead,
			cacheWrite: costCacheWrite,
			total: costTotal,
			totalFromProvider: allFromProvider,
		},
	}

	if (model && !allFromProvider) {
		calculateCost(model, total)
	}

	return total
}

/**
 * 已擦除参数与详情类型的工具形态：字段继承 `AgentTool<object, unknown>`
 * （保留 `prepareArguments`、`constrainedSampling` 等可选 SDK 字段），
 * `execute` 以方法签名接收 `unknown` 参数，因此任意
 * `AgentTool<TSchema, TDetails>`（含测试里手写的字面量工具）都可以直接
 * 赋给这里；运行时行为与类型参数被完全擦除时一致。
 */
export interface AgentToolDefinition
	extends Omit<AgentTool<object, unknown>, 'execute'> {
	execute(
		toolCallId: string,
		params: unknown,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<unknown>,
	): Promise<AgentToolResult<unknown>>
}

export interface CoreAgentRunOptions {
	model: BoundTextModel
	systemPrompt: string
	messages?: AgentMessage[]
	prompt?: string | AgentMessage | AgentMessage[]
	images?: ImageContent[]
	tools?: AgentToolDefinition[]
	streamFn?: StreamFn
	fetch?: typeof globalThis.fetch
	apiKey?: string
	thinkingLevel?: ThinkingLevel
	cacheRetention?: CacheRetention
	headers?: Record<string, string | null>
	samplingParams?: Record<string, unknown>
	signal?: AbortSignal
	stallGuard?: StallGuardOptions | false
	transformContext?: AgentOptions['transformContext']
	convertToLlm?: AgentOptions['convertToLlm']
	beforeToolCall?: AgentOptions['beforeToolCall']
	afterToolCall?: AgentOptions['afterToolCall']
	finishTurn?: AgentOptions['finishTurn']
	prepareNextTurn?: AgentOptions['prepareNextTurn']
	prepareNextTurnWithContext?: AgentOptions['prepareNextTurnWithContext']
	onEvent?: (event: AgentEvent) => void | Promise<void>
	onStallNudge?: (reason: string) => void
	onRequestUsage?: (usage: Usage) => void
}

export interface CoreAgentRunResult {
	messages: AgentMessage[]
	lastAssistantMessage?: AssistantMessage
	usage: Usage
	stallNudges: number
}

export function extractTextFromToolContent(
	content: readonly { type: string; text?: string }[] | undefined,
): string {
	if (!content) return ''
	const parts: string[] = []
	for (const block of content) {
		if (block.type === 'text' && typeof block.text === 'string') {
			parts.push(block.text)
		}
	}
	return parts.join('\n')
}

function createAbortedError(cause?: unknown): AgentRuntimeError {
	return new AgentRuntimeError(
		{
			code: 'aborted',
			title: '操作已取消',
			message: '本次模型请求或任务执行已被取消。',
			suggestion: '如需继续处理，可重新发起当前任务。',
			actions: ['retry'],
			retryable: true,
		},
		cause,
	)
}

export async function runCoreAgent(
	options: CoreAgentRunOptions,
): Promise<CoreAgentRunResult> {
	if (options.signal?.aborted) {
		throw createAbortedError(options.signal.reason)
	}

	const send = createCoreStreamFn({
		fetch: options.fetch,
		streamFn: options.streamFn,
		apiKey: options.apiKey,
		cacheRetention: options.cacheRetention,
		headers: options.headers,
		samplingParams: options.samplingParams,
		stallGuard: options.stallGuard,
	})

	const stallGuardConfig =
		options.stallGuard === false ? undefined : options.stallGuard
	const loops =
		options.stallGuard === false
			? undefined
			: watchToolLoops(
					{
						...stallGuardConfig,
						onNudge(reason, message) {
							stallNudges += 1
							options.onStallNudge?.(reason)
							stallGuardConfig?.onNudge?.(reason, message)
						},
					},
					{
						nudge: (text) =>
							agent.steer({
								role: 'user',
								content: [{ type: 'text', text }],
								timestamp: Date.now(),
							}),
						abort(error) {
							stallAbortError = error
							agent.abort()
						},
					},
				)

	let stallNudges = 0
	let stallAbortError: AgentRuntimeError | undefined
	let lastAssistantMessage: AssistantMessage | undefined
	const usages: Usage[] = []
	const completedToolCalls = new Set<string>()
	const onRequestUsage = options.onRequestUsage
	let streamFailure: AgentRuntimeError | undefined
	const streamFn = onRequestUsage
		? recoverTextStream({
				send,
				fetch: options.fetch,
				custom: !!options.streamFn,
				keepSystemDepth: false,
				contextWindow: () => options.model.contextWindow,
				keepToolResult: (id) => completedToolCalls.has(id),
				recordUsage: (usage) => {
					usages.push(usage)
					onRequestUsage(usage)
				},
				failure: (error) => {
					streamFailure = error
				},
			})
		: send

	const agent = new Agent({
		initialState: {
			systemPrompt: options.systemPrompt,
			model: options.model,
			thinkingLevel:
				options.thinkingLevel ?? options.model.thinkingLevel ?? 'off',
			tools: options.tools ?? [],
			messages: options.messages ?? [],
		},
		streamFn,
		getApiKey: options.apiKey !== undefined ? () => options.apiKey : undefined,
		transformContext: options.transformContext,
		convertToLlm: options.convertToLlm,
		beforeToolCall: options.beforeToolCall,
		afterToolCall:
			loops || options.afterToolCall
				? async (context, signal) => {
						const callerResult = await options.afterToolCall?.(context, signal)
						const aborted = loops?.record(
							context.assistantMessage,
							context.args,
							{
								toolCallId: context.toolCall.id,
								toolName: context.toolCall.name,
								content: callerResult?.content ?? context.result.content,
								isError: callerResult?.isError ?? context.isError,
							},
						)
						return aborted ? { ...callerResult, terminate: true } : callerResult
					}
				: undefined,
		finishTurn: (turn, signal) =>
			loops?.finishTurn(turn)
				? { action: 'end' }
				: options.finishTurn?.(turn, signal),
		prepareNextTurn: options.prepareNextTurn,
		prepareNextTurnWithContext: options.prepareNextTurnWithContext,
	})

	const unsubscribe = agent.subscribe(async (event) => {
		if (onRequestUsage && event.type === 'tool_execution_end') {
			completedToolCalls.add(event.toolCallId)
		}
		if (event.type === 'message_end' && event.message.role === 'assistant') {
			lastAssistantMessage = event.message
			if (!onRequestUsage && event.message.usage) {
				usages.push(event.message.usage)
			}
		}
		if (options.onEvent) {
			await options.onEvent(event)
		}
	})

	const onAbort = () => {
		agent.abort()
	}
	options.signal?.addEventListener('abort', onAbort, { once: true })

	try {
		if (options.prompt !== undefined) {
			if (typeof options.prompt === 'string') {
				await agent.prompt(options.prompt, options.images)
			} else {
				await agent.prompt(options.prompt)
			}
		} else {
			await agent.continue()
		}
	} catch (error) {
		if (stallAbortError) throw stallAbortError
		const streamStall = getStreamStallError(lastAssistantMessage)
		if (streamStall) throw streamStall
		if (options.signal?.aborted) {
			throw createAbortedError(options.signal.reason)
		}
		if (streamFailure) throw streamFailure
		if (error instanceof AgentRuntimeError) throw error
		throw new AgentRuntimeError(classifyRuntimeError(error), error)
	} finally {
		options.signal?.removeEventListener('abort', onAbort)
		unsubscribe()
	}

	if (stallAbortError) {
		throw stallAbortError
	}

	const streamStallError = getStreamStallError(lastAssistantMessage)
	if (streamStallError) {
		throw streamStallError
	}

	if (
		options.signal?.aborted ||
		lastAssistantMessage?.stopReason === 'aborted'
	) {
		throw createAbortedError(options.signal?.reason)
	}

	if (streamFailure) throw streamFailure
	if (lastAssistantMessage?.stopReason === 'error') {
		throw new AgentRuntimeError(
			classifyRuntimeError(
				new Error(lastAssistantMessage.errorMessage || 'Model request failed'),
			),
		)
	}

	return {
		messages: agent.state.messages,
		lastAssistantMessage,
		usage: sumUsage(usages, options.model),
		stallNudges,
	}
}

export interface ConcurrencyPool {
	setLimit(limit: number): void
	run<T>(
		task: () => Promise<T>,
		options?: { signal?: AbortSignal; priority?: number },
	): Promise<T>
	readonly active: number
	readonly pending: number
	idle(): Promise<void>
}

function checkLimit(limit: number) {
	if (!Number.isSafeInteger(limit) || limit < 1) {
		throw new Error(
			`ConcurrencyPool limit must be a positive integer, got ${limit}`,
		)
	}
}

export function createConcurrencyPool(limit: number): ConcurrencyPool {
	checkLimit(limit)

	let active = 0
	let seq = 0
	type QueueEntry = {
		priority: number
		seq: number
		start: () => void
	}
	const queue: QueueEntry[] = []
	const idleWaiters: (() => void)[] = []

	const notifyIdleIfEmpty = () => {
		if (active === 0 && queue.length === 0) {
			const waiters = idleWaiters.splice(0, idleWaiters.length)
			for (const waiter of waiters) {
				waiter()
			}
		}
	}

	const nextEntry = (): QueueEntry | undefined => {
		if (queue.length === 0) return undefined
		let bestIndex = 0
		for (let i = 1; i < queue.length; i++) {
			const candidate = queue[i]
			const best = queue[bestIndex]
			if (
				candidate.priority > best.priority ||
				(candidate.priority === best.priority && candidate.seq < best.seq)
			) {
				bestIndex = i
			}
		}
		return queue.splice(bestIndex, 1)[0]
	}

	const drain = () => {
		while (active < limit && queue.length > 0) {
			const entry = nextEntry()
			if (!entry) break
			active += 1
			entry.start()
		}
	}

	const settle = () => {
		active -= 1
		notifyIdleIfEmpty()
		drain()
	}

	return {
		run<T>(
			task: () => Promise<T>,
			options?: { signal?: AbortSignal; priority?: number },
		): Promise<T> {
			const signal = options?.signal
			if (signal?.aborted) {
				return Promise.reject(createAbortedError(signal.reason))
			}

			const priority = options?.priority ?? 0
			return new Promise<T>((resolve, reject) => {
				let started = false
				const onAbort = () => {
					if (started || !signal) return
					const index = queue.indexOf(entry)
					if (index !== -1) queue.splice(index, 1)
					notifyIdleIfEmpty()
					reject(createAbortedError(signal.reason))
				}

				const entry: QueueEntry = {
					priority,
					seq: ++seq,
					start: () => {
						started = true
						signal?.removeEventListener('abort', onAbort)
						let promise: Promise<T>
						try {
							promise = task()
						} catch (error) {
							settle()
							reject(error instanceof Error ? error : new Error(String(error)))
							return
						}
						promise.then(
							(value) => {
								settle()
								resolve(value)
							},
							(error: unknown) => {
								settle()
								reject(
									error instanceof Error ? error : new Error(String(error)),
								)
							},
						)
					},
				}

				signal?.addEventListener('abort', onAbort, { once: true })
				queue.push(entry)
				drain()
			})
		},
		setLimit(value) {
			checkLimit(value)
			limit = value
			drain()
		},
		get active() {
			return active
		},
		get pending() {
			return queue.length
		},
		idle(): Promise<void> {
			if (active === 0 && queue.length === 0) {
				return Promise.resolve()
			}
			const { promise, resolve } = Promise.withResolvers<void>()
			idleWaiters.push(resolve)
			return promise
		},
	}
}
