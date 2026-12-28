import {
	type AssistantMessage,
	normalizeContext,
	type TranscriptContext,
} from '@earendil-works/pi-ai'
import { liveStart, previousReceipts } from './context-reads'
import type { AgentRuntimeError, RuntimeErrorCode } from './errors'
import { anchorUsage, stubOldToolResults } from './hooks'
import { looksLikeScriptText } from './presentation'
import { historySummaries } from './session-store'

const transient = new Set<RuntimeErrorCode>([
	'model_stream_idle',
	'network_error',
	'request_timeout',
	'service_unavailable',
	'rate_limited',
	// 认不出的错误多半是一时的，先自己重来，不急着停下。
	'unknown',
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
		// An ID may belong to an earlier completed reply too. Keep the entire
		// open turn (including the original restrictions before any steers).
		const start = liveStart(context.messages)
		const request = context.messages.findIndex(
			(entry, index) =>
				index >= start && entry.role === 'user' && !historySummaries.has(entry),
		)
		if (request < 0) return { replayable: false }
		const receipts = previousReceipts(context.messages, start, () => true)
		const messages = context.messages.filter(
			(entry, index) =>
				entry.role === 'system' ||
				receipts.has(index) ||
				(index >= start && !historySummaries.has(entry)),
		)
		if (messages.length < context.messages.length)
			return {
				replayable: true,
				context: normalizeContext({ messages: anchorUsage(messages) }),
			}
		// 展示摘要不包含完整派单要求。整轮都要留时，只归档已经读过的大段工具结果。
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
