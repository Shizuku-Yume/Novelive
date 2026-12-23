import type { StreamFn } from '@earendil-works/pi-agent-core'
import {
	type AssistantMessage,
	type AssistantMessageEvent,
	createAssistantMessageEventStream,
	type Usage,
} from '@earendil-works/pi-ai'
import { AgentRuntimeError } from './errors.js'
import { crewToolDisplayLabel } from './presentation.js'

export interface StallGuardOptions {
	repeatToolThreshold?: number
	repeatErrorThreshold?: number
	streamIdleTimeoutMs?: number
	repetitionWindowChars?: number
	repetitionMinUnitChars?: number
	repetitionMinRepeats?: number
	onNudge?: (reason: string, message: string) => void
	onStall?: (error: AgentRuntimeError) => void
	/** 每次请求发出时交出「不等了，重发」的开关；请求结束后调用无效。 */
	onRequest?: (resend: () => void) => void
}

export interface ToolLoopGuard {
	recordToolCall(input: {
		toolName: string
		args: unknown
		resultText: string
		isError: boolean
		turnKey?: unknown
	}):
		| { action: 'ok' }
		| { action: 'nudge'; message: string; reason: string }
		| { action: 'abort'; error: AgentRuntimeError }
	reset(): void
}

const DEFAULT_REPEAT_TOOL_THRESHOLD = 3
const DEFAULT_REPEAT_ERROR_THRESHOLD = 3
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000
const DEFAULT_REPETITION_WINDOW_CHARS = 600
const DEFAULT_REPETITION_MIN_UNIT_CHARS = 12
const DEFAULT_REPETITION_MIN_REPEATS = 5

const streamStallErrors = new WeakMap<AssistantMessage, AgentRuntimeError>()

export function getStreamStallError(
	message: AssistantMessage | undefined,
): AgentRuntimeError | undefined {
	return message ? streamStallErrors.get(message) : undefined
}

function serializeCanonical(value: unknown, seen: WeakSet<object>): string {
	if (value === null) return 'null'
	if (value === undefined) return 'undefined'
	if (typeof value === 'string') return JSON.stringify(value)
	if (typeof value === 'number') {
		if (Number.isNaN(value)) return 'NaN'
		if (!Number.isFinite(value)) return value > 0 ? 'Infinity' : '-Infinity'
		return String(value)
	}
	if (typeof value === 'boolean' || typeof value === 'bigint') {
		return String(value)
	}
	if (typeof value !== 'object') {
		return JSON.stringify(String(value))
	}

	if (seen.has(value)) return '"[Circular]"'
	seen.add(value)
	try {
		if (value instanceof Date) {
			return JSON.stringify(value.toISOString())
		}
		if (Array.isArray(value)) {
			return `[${value.map((item) => serializeCanonical(item, seen)).join(',')}]`
		}
		const record = value as Record<string, unknown>
		const keys = Object.keys(record).sort()
		const entries: string[] = []
		for (const key of keys) {
			const prop = record[key]
			if (prop === undefined) continue
			entries.push(`${JSON.stringify(key)}:${serializeCanonical(prop, seen)}`)
		}
		return `{${entries.join(',')}}`
	} finally {
		seen.delete(value)
	}
}

export function canonicalArgsKey(value: unknown): string {
	return serializeCanonical(value, new WeakSet())
}

function normalizeOutcomeText(text: string): string {
	return text.trim().replace(/\s+/g, ' ')
}

function buildToolLoopStallError(
	toolName: string,
	reason: string,
): AgentRuntimeError {
	// 面向创作者的错误卡只允许透出中文展示名；原始工具名仅留在 details 供排障。
	const toolLabel = crewToolDisplayLabel(toolName)
	return new AgentRuntimeError({
		code: 'tool_loop_stall',
		title: '工具调用陷入循环',
		message:
			toolLabel !== undefined
				? `模型在多次提示调整后仍持续重复调用「${toolLabel}」工具，已自动中止以防死循环。`
				: '模型在多次提示调整后仍持续重复调用同一工具，已自动中止以防死循环。',
		suggestion: '请重试当前任务，或切换其他模型后重新执行。',
		actions: ['retry', 'switch_model'],
		retryable: true,
		details: { toolName, reason },
	})
}

export function createToolLoopGuard(
	options?: StallGuardOptions,
): ToolLoopGuard {
	const repeatToolThreshold = Math.max(
		1,
		options?.repeatToolThreshold ?? DEFAULT_REPEAT_TOOL_THRESHOLD,
	)
	const repeatErrorThreshold = Math.max(
		1,
		options?.repeatErrorThreshold ?? DEFAULT_REPEAT_ERROR_THRESHOLD,
	)

	let lastCallSignature: string | undefined
	let lastCallResult: string | undefined
	let callStreak = 0

	let lastErrorSignature: string | undefined
	let errorStreak = 0

	let nudged = false
	let nudgedTurnKey: unknown
	let stalledCallSignature: string | undefined
	let stalledCallResult: string | undefined
	let stalledErrorSignature: string | undefined

	const reset = () => {
		lastCallSignature = undefined
		lastCallResult = undefined
		callStreak = 0
		lastErrorSignature = undefined
		errorStreak = 0
		nudged = false
		nudgedTurnKey = undefined
		stalledCallSignature = undefined
		stalledCallResult = undefined
		stalledErrorSignature = undefined
	}

	const recordToolCall: ToolLoopGuard['recordToolCall'] = ({
		toolName,
		args,
		resultText,
		isError,
		turnKey,
	}) => {
		const callSignature = `${toolName}:${canonicalArgsKey(args)}`
		const normalizedText = normalizeOutcomeText(resultText)
		const errorSignature = `${toolName}:${normalizedText}`
		const callResult = `${isError}:${normalizedText}`

		const sameCallWithNoProgress =
			callSignature === lastCallSignature && callResult === lastCallResult

		if (sameCallWithNoProgress) {
			callStreak += 1
		} else {
			callStreak = 1
		}

		if (isError) {
			if (errorSignature === lastErrorSignature) {
				errorStreak += 1
			} else {
				errorStreak = 1
			}
			lastErrorSignature = errorSignature
		} else {
			errorStreak = 0
			lastErrorSignature = undefined
		}

		const madeGenuineProgress =
			!isError &&
			callSignature !== lastCallSignature &&
			callSignature !== stalledCallSignature

		const changedOutcomeProgress =
			(callSignature === lastCallSignature && callResult !== lastCallResult) ||
			(callSignature === stalledCallSignature &&
				callResult !== stalledCallResult)

		lastCallSignature = callSignature
		lastCallResult = callResult

		if (madeGenuineProgress || changedOutcomeProgress) {
			nudged = false
			stalledCallSignature = undefined
			stalledCallResult = undefined
			stalledErrorSignature = undefined
		}

		if (nudgedTurnKey !== undefined && turnKey === nudgedTurnKey) {
			return { action: 'ok' }
		}
		if (nudged) {
			if (
				(stalledCallSignature !== undefined &&
					callSignature === stalledCallSignature &&
					callResult === stalledCallResult) ||
				(isError &&
					stalledErrorSignature !== undefined &&
					errorSignature === stalledErrorSignature) ||
				callStreak >= repeatToolThreshold ||
				errorStreak >= repeatErrorThreshold
			) {
				const reason = isError ? 'repeated_tool_error' : 'repeated_tool_call'
				return {
					action: 'abort',
					error: buildToolLoopStallError(toolName, reason),
				}
			}
			return { action: 'ok' }
		}

		if (isError && errorStreak >= repeatErrorThreshold) {
			nudged = true
			nudgedTurnKey = turnKey
			stalledErrorSignature = errorSignature
			stalledCallSignature = callSignature
			stalledCallResult = callResult
			const reason = 'repeated_tool_error'
			const message = `工具 ${toolName} 已连续 ${errorStreak} 次返回相同错误。请停止重复相同调用，检查参数或更换其他工具与思路推进任务。`
			return { action: 'nudge', reason, message }
		}

		if (callStreak >= repeatToolThreshold) {
			nudged = true
			nudgedTurnKey = turnKey
			stalledCallSignature = callSignature
			stalledCallResult = callResult
			const reason = 'repeated_tool_call'
			const message = `你已连续 ${callStreak} 次重复调用工具 ${toolName} 且结果未产生新进展。请不要再重复相同调用，直接基于已有信息继续，或更换其他方法推进任务。`
			return { action: 'nudge', reason, message }
		}

		return { action: 'ok' }
	}

	return { recordToolCall, reset }
}

export function detectTextRepetition(
	text: string,
	options?: {
		minUnitChars?: number
		minRepeats?: number
		windowChars?: number
	},
): { repeated: boolean; unitLength?: number; repeats?: number } {
	const windowChars = Math.max(
		1,
		options?.windowChars ?? DEFAULT_REPETITION_WINDOW_CHARS,
	)
	const minUnitChars = Math.max(
		1,
		options?.minUnitChars ?? DEFAULT_REPETITION_MIN_UNIT_CHARS,
	)
	const minRepeats = Math.max(
		2,
		options?.minRepeats ?? DEFAULT_REPETITION_MIN_REPEATS,
	)

	const tail = text.length > windowChars ? text.slice(-windowChars) : text
	const maxUnitLen = Math.floor(tail.length / minRepeats)
	if (maxUnitLen < minUnitChars) {
		return { repeated: false }
	}

	const minNonWhitespace = Math.min(minUnitChars, 4)
	for (let unitLen = minUnitChars; unitLen <= maxUnitLen; unitLen++) {
		const unit = tail.slice(tail.length - unitLen)
		if (unit.trim().length < minNonWhitespace) {
			continue
		}

		let repeats = 1
		let pos = tail.length - unitLen
		while (pos >= unitLen && tail.slice(pos - unitLen, pos) === unit) {
			repeats += 1
			pos -= unitLen
		}

		if (repeats >= minRepeats) {
			return { repeated: true, unitLength: unitLen, repeats }
		}
	}

	return { repeated: false }
}

const idleProgress = {
	first: '首个有效输出',
	thinking: '新的思考进展',
	text: '新的正文',
	tool: '新的工具参数',
} as const

export function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0,
		},
	}
}

export function wrapStreamWithStallGuard(
	streamFn: StreamFn,
	options?: StallGuardOptions,
): StreamFn {
	const idleTimeoutMs =
		options?.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS
	const repetitionWindowChars =
		options?.repetitionWindowChars ?? DEFAULT_REPETITION_WINDOW_CHARS
	const repetitionMinUnitChars =
		options?.repetitionMinUnitChars ?? DEFAULT_REPETITION_MIN_UNIT_CHARS
	const repetitionMinRepeats =
		options?.repetitionMinRepeats ?? DEFAULT_REPETITION_MIN_REPEATS
	const bufferCap = Math.max(repetitionWindowChars * 2, repetitionWindowChars)

	return (model, context, callOptions) => {
		const output = createAssistantMessageEventStream()
		const guardController = new AbortController()
		const callerSignal = callOptions?.signal
		const { promise: stopWaiting, resolve: stop } =
			Promise.withResolvers<void>()

		const onCallerAbort = () => {
			if (!guardController.signal.aborted) {
				guardController.abort(callerSignal?.reason)
			}
			stop()
		}

		if (callerSignal?.aborted) {
			onCallerAbort()
		} else if (callerSignal) {
			callerSignal.addEventListener('abort', onCallerAbort, { once: true })
		}

		let settled = false
		let idleTimer: ReturnType<typeof setTimeout> | undefined
		let lastPartial: AssistantMessage | undefined
		let repetitionBuffer = ''
		let phase: keyof typeof idleProgress = 'first'
		const clearIdleTimer = () => {
			if (idleTimer !== undefined) {
				clearTimeout(idleTimer)
				idleTimer = undefined
			}
		}

		const triggerStall = (stallError: AgentRuntimeError) => {
			if (settled) return
			settled = true
			clearIdleTimer()
			if (!guardController.signal.aborted) {
				guardController.abort(stallError)
			}

			const failedMessage: AssistantMessage = {
				role: 'assistant',
				content:
					stallError.code === 'model_stream_idle'
						? []
						: (lastPartial?.content ?? []),
				responseId: lastPartial?.responseId,
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: lastPartial?.usage ?? emptyUsage(),
				stopReason: 'error',
				errorMessage: stallError.message,
				timestamp: lastPartial?.timestamp ?? Date.now(),
			}
			streamStallErrors.set(failedMessage, stallError)
			options?.onStall?.(stallError)
			output.push({
				type: 'error',
				reason: 'error',
				error: failedMessage,
			})
			stop()
		}

		options?.onRequest?.(() =>
			triggerStall(
				new AgentRuntimeError({
					code: 'model_stream_idle',
					title: '已重新发送',
					message: '你没有继续等，已放弃这次请求。',
					suggestion: '可以直接继续；重新生成会多用一次额度。',
					actions: ['retry', 'switch_model'],
					retryable: true,
					details: { phase },
				}),
			),
		)

		const resetIdleTimer = () => {
			clearIdleTimer()
			if (
				settled ||
				callerSignal?.aborted ||
				idleTimeoutMs <= 0 ||
				!Number.isFinite(idleTimeoutMs)
			) {
				return
			}
			idleTimer = setTimeout(() => {
				if (callerSignal?.aborted) return
				const duration =
					idleTimeoutMs % 60_000 === 0
						? `${idleTimeoutMs / 60_000}分钟`
						: `${idleTimeoutMs / 1000}秒`
				triggerStall(
					new AgentRuntimeError({
						code: 'model_stream_idle',
						title: '模型响应超时',
						message: `连续${duration}未收到${idleProgress[phase]}，已中止本次请求。`,
						suggestion: '可以直接继续；重新生成会多用一次额度。',
						actions: ['retry', 'switch_model'],
						retryable: true,
						details: { idleTimeoutMs, phase },
					}),
				)
			}, idleTimeoutMs)
		}

		const trackProgress = (event: AssistantMessageEvent) => {
			if (!('contentIndex' in event) || ('delta' in event && !event.delta))
				return
			phase = event.type.startsWith('thinking_')
				? 'thinking'
				: event.type.startsWith('text_')
					? 'text'
					: 'tool'
			resetIdleTimer()
		}

		const updateLastPartial = (event: AssistantMessageEvent) => {
			if ('partial' in event) {
				lastPartial = event.partial
			} else if (event.type === 'done') {
				lastPartial = event.message
			} else if (event.type === 'error') {
				lastPartial = event.error
			}
		}

		void (async () => {
			let iterator: AsyncIterator<AssistantMessageEvent> | undefined
			try {
				callerSignal?.throwIfAborted()
				resetIdleTimer()
				const innerStreamOrPromise = Promise.resolve(
					streamFn(model, context, {
						...callOptions,
						signal: guardController.signal,
					}),
				)
				const innerResult = await Promise.race([
					innerStreamOrPromise,
					stopWaiting,
				])
				callerSignal?.throwIfAborted()
				if (!innerResult || settled) return

				iterator = innerResult[Symbol.asyncIterator]()
				while (!settled) {
					const nextOrStall = await Promise.race([iterator.next(), stopWaiting])
					if (!nextOrStall || settled) {
						void iterator.return?.()
						callerSignal?.throwIfAborted()
						break
					}
					if (nextOrStall.done) {
						break
					}

					const event = nextOrStall.value
					trackProgress(event)
					updateLastPartial(event)

					if (event.type === 'text_delta' || event.type === 'thinking_delta') {
						if (event.delta.length > 0) {
							repetitionBuffer += event.delta
							if (repetitionBuffer.length > bufferCap) {
								repetitionBuffer = repetitionBuffer.slice(-bufferCap)
							}
							const repetition = detectTextRepetition(repetitionBuffer, {
								windowChars: repetitionWindowChars,
								minUnitChars: repetitionMinUnitChars,
								minRepeats: repetitionMinRepeats,
							})
							if (repetition.repeated) {
								void iterator.return?.()
								triggerStall(
									new AgentRuntimeError({
										code: 'model_repetition_stall',
										title: '模型输出陷入重复循环',
										message:
											'模型在生成过程中连续输出了大量重复文本，已自动中止本次生成。',
										suggestion:
											'请重试当前步骤；如果仍出现重复，可切换其他模型或调整提示词。',
										actions: ['retry', 'switch_model'],
										retryable: true,
										details: {
											unitLength: repetition.unitLength ?? 0,
											repeats: repetition.repeats ?? 0,
										},
									}),
								)
								break
							}
						}
					}

					if (event.type === 'done' || event.type === 'error') {
						settled = true
						clearIdleTimer()
						output.push(event)
						break
					}

					output.push(event)
				}
			} catch (error) {
				if (!settled) {
					settled = true
					clearIdleTimer()
					const isCallerAborted = callerSignal?.aborted === true
					const errorMessage =
						error instanceof Error ? error.message : String(error)
					const failedMessage: AssistantMessage = {
						role: 'assistant',
						content: lastPartial?.content ?? [],
						api: model.api,
						provider: model.provider,
						model: model.id,
						usage: lastPartial?.usage ?? emptyUsage(),
						stopReason: isCallerAborted ? 'aborted' : 'error',
						errorMessage: isCallerAborted ? '请求已取消' : errorMessage,
						timestamp: lastPartial?.timestamp ?? Date.now(),
					}
					output.push({
						type: 'error',
						reason: isCallerAborted ? 'aborted' : 'error',
						error: failedMessage,
					})
				}
			} finally {
				clearIdleTimer()
				callerSignal?.removeEventListener('abort', onCallerAbort)
				if (!settled) {
					settled = true
					output.end(lastPartial)
				}
			}
		})()

		return output
	}
}

type LoopToolResult = {
	toolCallId: string
	toolName: string
	content: readonly { type: string; text?: string }[]
	isError: boolean
}

/** 盯住一次运行里的重复调用；到第几次提醒、第几次中止由 guard 决定。 */
export function watchToolLoops(
	options: StallGuardOptions | undefined,
	act: { nudge(message: string): void; abort(error: AgentRuntimeError): void },
) {
	const guard = createToolLoopGuard(options)
	const recorded = new Set<string>()
	/** 返回 true 表示已中止。 */
	const record = (
		turn: AssistantMessage,
		args: unknown,
		result: LoopToolResult,
	): boolean => {
		recorded.add(result.toolCallId)
		const decision = guard.recordToolCall({
			toolName: result.toolName,
			args,
			resultText: result.content.map(({ text }) => text ?? '').join('\n'),
			isError: result.isError,
			turnKey: turn,
		})
		if (decision.action === 'nudge') {
			options?.onNudge?.(decision.reason, decision.message)
			act.nudge(decision.message)
		}
		if (decision.action !== 'abort') return false
		options?.onStall?.(decision.error)
		act.abort(decision.error)
		return true
	}
	return {
		record,
		/** 工具名不存在或参数不合格式时工具没有执行，afterToolCall 收不到，一轮结束时补记。 */
		finishTurn(turn: {
			message: AssistantMessage
			toolResults: readonly LoopToolResult[]
		}) {
			const missed = turn.toolResults.filter(
				({ toolCallId }) => !recorded.has(toolCallId),
			)
			const aborted = missed.some((result) => {
				const call = turn.message.content.find(
					(part) => part.type === 'toolCall' && part.id === result.toolCallId,
				)
				return record(
					turn.message,
					call?.type === 'toolCall' ? call.arguments : undefined,
					result,
				)
			})
			// 有些中转每轮都从同一个调用编号数起。
			recorded.clear()
			return aborted
		},
	}
}
