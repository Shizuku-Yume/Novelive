import type {
	ImageContent,
	Message,
	TextContent,
	TranscriptContext,
} from '@earendil-works/pi-ai'
import {
	estimateTextAndImageContentTokens,
	estimateTextTokens,
} from '@earendil-works/pi-ai/utils/estimate'
import { getSystemMessageText } from '@earendil-works/pi-ai/utils/text'

export function estimatedInputTokens(text: string): number {
	return Math.max(
		estimateTextTokens(text),
		Math.ceil(Buffer.byteLength(text, 'utf8') / 3),
	)
}

/** Index after the longest prefix within both limits, without splitting UTF-16 pairs. */
export function boundedTextEnd(
	text: string,
	start: number,
	bytes: number,
	tokens: number,
): number {
	let low = start
	let high = Math.min(text.length, start + bytes)
	while (low < high) {
		const mid = Math.ceil((low + high) / 2)
		const prefix = text.slice(start, mid)
		if (
			Buffer.byteLength(prefix, 'utf8') <= bytes &&
			estimatedInputTokens(prefix) <= tokens
		)
			low = mid
		else high = mid - 1
	}
	const next = text.charCodeAt(low)
	return low > start && next >= 0xdc00 && next <= 0xdfff ? low - 1 : low
}

type Content = (TextContent | ImageContent)[]

function blockSize(block: Content[number]) {
	return block.type === 'text'
		? {
				bytes: Buffer.byteLength(block.text, 'utf8'),
				tokens: estimatedInputTokens(block.text),
			}
		: {
				bytes: Buffer.byteLength(block.data, 'base64'),
				tokens: estimateTextAndImageContentTokens([block]),
			}
}

function contentTokens(content: string | Content): number {
	return typeof content === 'string'
		? estimatedInputTokens(content)
		: content.reduce((total, block) => total + blockSize(block).tokens, 0)
}

function inputTokens(message: Message): number {
	const framing = 8
	switch (message.role) {
		case 'assistant':
			return framing + estimatedInputTokens(JSON.stringify(message.content))
		case 'system':
			return (
				framing +
				estimatedInputTokens(getSystemMessageText(message)) +
				estimatedInputTokens(JSON.stringify(message.toolsAdded ?? []))
			)
		default:
			return framing + contentTokens(message.content)
	}
}

export function reservedReplyTokens(window: number, requestedOutput: number) {
	return Math.min(requestedOutput, 4096, Math.max(1, Math.floor(window / 8)))
}

function inputAllowance(window: number, requestedOutput: number) {
	const reply = reservedReplyTokens(window, requestedOutput)
	const safety = Math.max(32, Math.ceil(window * 0.05))
	return { limit: window - reply - safety, safety }
}

export function remainingInputTokens(
	messages: readonly Message[],
	window: number,
	requestedOutput: number,
): number {
	return (
		inputAllowance(window, requestedOutput).limit -
		messages.reduce((sum, message) => sum + inputTokens(message), 0)
	)
}

const omitted = '\n[context limited; some data was omitted]'
const marker: TextContent = { type: 'text', text: omitted }
const markerSize = blockSize(marker)

function fitContent(
	content: Content,
	maxBytes: number,
	maxTokens: number,
	pageRetry?: string,
): Content {
	const sizes = content.map(blockSize)
	const total = sizes.reduce(
		(sum, size) => ({
			bytes: sum.bytes + size.bytes,
			tokens: sum.tokens + size.tokens,
		}),
		{ bytes: 0, tokens: 0 },
	)
	if (total.bytes <= maxBytes && total.tokens <= maxTokens) return content
	if (pageRetry) {
		const retry = { type: 'text', text: pageRetry } as const
		const size = blockSize(retry)
		if (size.bytes <= maxBytes && size.tokens <= maxTokens) return [retry]
		return maxBytes >= markerSize.bytes && maxTokens >= markerSize.tokens
			? [marker]
			: [{ type: 'text', text: '' }]
	}

	let bytes = maxBytes - markerSize.bytes
	let tokens = maxTokens - markerSize.tokens
	const fitted: Content = []
	for (const [index, block] of content.entries()) {
		const size = sizes[index]
		if (size.bytes <= bytes && size.tokens <= tokens) {
			fitted.push(block)
			bytes -= size.bytes
			tokens -= size.tokens
		} else if (block.type === 'text' && bytes > 0 && tokens > 0) {
			// A page's handle and cursor describe its entire body, not a prefix.
			if (block.text.startsWith('Evidence: ev:')) break
			const end = boundedTextEnd(block.text, 0, bytes, tokens)
			if (end > 0) fitted.push({ type: 'text', text: block.text.slice(0, end) })
			break
		}
	}
	if (maxTokens >= markerSize.tokens && maxBytes >= markerSize.bytes)
		fitted.push(marker)
	// Preserve the tool-result envelope even when the batch has no data quota left.
	return fitted.length ? fitted : [{ type: 'text', text: '' }]
}

function biblePageRetry(toolName: string): string | undefined {
	if (toolName === 'search_bible')
		return '[Bible search page omitted. Retry separately with the same cursor and a lower limit.]'
}

/**
 * Keep system/tool declarations, the task, and tool-call/result pairs intact.
 * Measure the outgoing snapshot rather than provider usage from an older prefix.
 */
export function fitAgentInput(
	context: TranscriptContext,
	window: number,
	requestedOutput: number,
	initialContextFallback: boolean | (() => Content) = false,
): { context: TranscriptContext; output: number } | null {
	if (window <= 0) return { context, output: requestedOutput }
	const { limit, safety } = inputAllowance(window, requestedOutput)
	const toolBatchTokens = Math.max(0, Math.min(4096, Math.floor(limit * 0.35)))
	const messages = [...context.messages]
	let batchTokens = toolBatchTokens
	let batchBytes = 16_384
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]
		if (message.role === 'assistant') {
			batchTokens = toolBatchTokens
			batchBytes = 16_384
			continue
		}
		if (message.role !== 'toolResult') continue
		const content = fitContent(
			message.content,
			Math.min(batchBytes, 8192),
			Math.min(batchTokens, 2048),
			biblePageRetry(message.toolName),
		)
		for (const block of content) {
			const size = blockSize(block)
			batchBytes -= size.bytes
			batchTokens -= size.tokens
		}
		if (content !== message.content) messages[index] = { ...message, content }
	}

	let used = messages.reduce((sum, message) => sum + inputTokens(message), 0)
	const firstUser = messages.findIndex(({ role }) => role === 'user')
	const initial = messages[firstUser]
	if (
		used > limit &&
		initialContextFallback &&
		initial?.role === 'user' &&
		Array.isArray(initial.content)
	) {
		const task = initial.content.at(-1)
		const evidence = initial.content.slice(0, -1)
		if (task && evidence.length > 0) {
			const before = contentTokens(evidence)
			const fitted =
				typeof initialContextFallback === 'function'
					? initialContextFallback()
					: fitContent(
							evidence,
							Number.POSITIVE_INFINITY,
							Math.max(0, before - (used - limit)),
						)
			messages[firstUser] = { ...initial, content: [...fitted, task] }
			used += contentTokens(fitted) - before
		}
	}
	for (let index = 0; used > limit && index < messages.length; index++) {
		const message = messages[index]
		if (message.role !== 'toolResult') continue
		const before = contentTokens(message.content)
		const content = fitContent(
			message.content,
			Number.POSITIVE_INFINITY,
			Math.max(0, before - (used - limit)),
			biblePageRetry(message.toolName),
		)
		messages[index] = { ...message, content }
		used += contentTokens(content) - before
	}
	if (used > limit) return null
	return {
		context: messages.every(
			(message, index) => message === context.messages[index],
		)
			? context
			: { ...context, messages },
		output: Math.min(requestedOutput, window - safety - used),
	}
}
