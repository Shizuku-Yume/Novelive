import {
	type AssistantMessage,
	normalizeContext,
	type TranscriptContext,
} from '@earendil-works/pi-ai'
import type { AgentRuntimeError, RuntimeErrorCode } from './errors'
import { anchorUsage, stubOldToolResults } from './hooks'
import { looksLikeScriptText } from './presentation'

const transient = new Set<RuntimeErrorCode>([
	'model_stream_idle',
	'network_error',
	'request_timeout',
	'service_unavailable',
	'rate_limited',
])

function correction(context: TranscriptContext, content: string) {
	const last = context.messages.at(-1)
	if (last?.role === 'system' && last.content === content) return undefined
	return normalizeContext({
		messages: [
			...context.messages,
			{ role: 'system', content, timestamp: Date.now() },
		],
	})
}

function completeUnits(message: AssistantMessage) {
	const text = message.content
		.flatMap((block) => (block.type === 'text' ? [block.text] : []))
		.join('')
	const boundaries = looksLikeScriptText(text)
		? [...text.matchAll(/^scene[ \t]+/gm)].slice(1).map((match) => match.index)
		: [...text.matchAll(/\n[ \t]*\n|[。！？.!?](?=\s|$)|[。！？]/g)].map(
				(match) => match.index + match[0].length,
			)
	return text.slice(0, boundaries.at(-1) ?? 0)
}

export function planRecovery(
	error: AgentRuntimeError,
	context: TranscriptContext,
	message: AssistantMessage,
	incomplete: boolean,
	keepToolResult: (id: string) => boolean,
): {
	replayable: boolean
	context?: TranscriptContext
	increaseOutput?: boolean
	prefix?: string
} {
	const details = error.structured.details
	if (transient.has(error.code) || incomplete || details?.incomplete === true) {
		return {
			replayable: true,
			context,
			increaseOutput:
				incomplete && message.content.some((b) => b.type === 'thinking'),
		}
	}
	if (error.code === 'context_overflow') {
		// Steering may appear after completed tools. Preserve the whole turn
		// that owns the earliest completed tool in this in-flight execution.
		const earliestTool = context.messages.findIndex(
			(entry) =>
				entry.role === 'toolResult' && keepToolResult(entry.toolCallId),
		)
		const boundary = earliestTool < 0 ? context.messages.length : earliestTool
		const lastUser = context.messages.findLastIndex(
			(entry, index) => entry.role === 'user' && index < boundary,
		)
		if (earliestTool >= 0 && lastUser < 0) return { replayable: false }
		const messages = context.messages.filter(
			(entry, index) =>
				entry.role === 'system' || (lastUser >= 0 && index >= lastUser),
		)
		if (lastUser >= 0 && messages.length < context.messages.length)
			return { replayable: true, context: normalizeContext({ messages }) }
		// 整轮都要留时，只归档模型已经读过的大段工具结果。
		const answered = messages.findLastIndex((m) => m.role === 'assistant')
		const archived = stubOldToolResults(messages, messages.length - answered)
		return archived.some((message, i) => message !== messages[i])
			? {
					replayable: true,
					context: normalizeContext({ messages: anchorUsage(archived) }),
				}
			: { replayable: false }
	}
	if (
		error.code === 'model_repetition_stall' ||
		details?.format === true ||
		(error.code === 'invalid_output' && message.stopReason === 'length')
	) {
		const tool = message.content.some((block) => block.type === 'toolCall')
		const prefix =
			message.stopReason === 'length' && !tool ? completeUnits(message) : ''
		if (prefix) {
			const withPrefix = normalizeContext({
				messages: [
					...context.messages,
					{
						...message,
						stopReason: 'stop',
						responseId: undefined,
						diagnostics: undefined,
						content: [{ type: 'text', text: prefix }],
					},
				],
			})
			return {
				replayable: true,
				prefix,
				context: correction(
					withPrefix,
					'上一条只保留了已经完整交付的段落或场次。接着补交其后的内容，不要重述已保留的部分，也不要重复调用已完成的工具。',
				),
			}
		}
		const instruction =
			tool || details?.format === true
				? '上次输出未通过格式校验或参数不完整，未执行。按工具定义重新提交一个完整调用，保留已完成操作，不要把多个大对象合并。'
				: '上次回复未完成。保留已执行工具的结论，从当前工作继续，改用简短、完整的输出；不要重复已完成的操作。'
		return {
			replayable: true,
			context: correction(context, instruction),
			increaseOutput:
				message.stopReason === 'length' &&
				!tool &&
				!message.content.some(
					(block) => block.type === 'text' && block.text.trim(),
				),
		}
	}
	return { replayable: false }
}
