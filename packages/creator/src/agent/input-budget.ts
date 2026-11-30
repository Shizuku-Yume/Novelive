import type {
	ImageContent,
	Message,
	TextContent,
	TranscriptContext,
} from '@earendil-works/pi-ai'
import { getSystemMessageText } from '@earendil-works/pi-ai/utils/text'
import { estimateTokens } from '../usage/index.js'

/**
 * Input-side token accounting, measured with the repository's one tokenizer
 * (`usage/reservation.ts`). Byte quotas are pagination bounds enforced by the
 * tools themselves, never a proxy for tokens.
 *
 * Cost control: js-tiktoken's BPE is quadratic in the length of one
 * pre-tokenized piece, so text is measured in the same 128-unit slices the
 * estimator itself uses, and each slice's estimate is memoized in one
 * bounded map. Slices are position-aligned, so a transcript is tokenized
 * once per run — fitting's prefix measurements reuse the slices they share
 * with the full text instead of re-encoding per request or per search step.
 */
const sliceCache = new Map<string, number>()
const sliceCacheLimit = 4096
const sliceLength = 128

function sliceTokens(slice: string): number {
	const cached = sliceCache.get(slice)
	if (cached !== undefined) return cached
	const tokens = estimateTokens(slice)
	if (sliceCache.size >= sliceCacheLimit) sliceCache.clear()
	sliceCache.set(slice, tokens)
	return tokens
}

export function estimatedInputTokens(text: string): number {
	let sum = 0
	for (let i = 0; i < text.length; i += sliceLength)
		sum += sliceTokens(text.slice(i, Math.min(i + sliceLength, text.length)))
	return sum
}

/**
 * Longest prefix of `text` (from `start`) whose slice-summed estimate is
 * within `tokens`. The end may land mid-slice; the partial final slice is
 * measured exactly. `end` stops before a split surrogate pair.
 */
function tokenBoundedEnd(text: string, start: number, tokens: number): number {
	let sum = 0
	let end = start
	for (let i = start; i < text.length && sum < tokens; i += sliceLength) {
		const sliceEnd = Math.min(i + sliceLength, text.length)
		const cost = sliceTokens(text.slice(i, sliceEnd))
		if (sum + cost <= tokens) {
			sum += cost
			end = sliceEnd
			continue
		}
		// Binary-search inside the exceeding slice for the longest fitting prefix.
		let low = i
		let high = sliceEnd
		while (low < high) {
			const mid = Math.ceil((low + high) / 2)
			if (sum + estimateTokens(text.slice(i, mid)) <= tokens) low = mid
			else high = mid - 1
		}
		end = low
		break
	}
	const split = text.charCodeAt(end)
	return end > start && split >= 0xdc00 && split <= 0xdfff ? end - 1 : end
}

type Content = (TextContent | ImageContent)[]

/** Index after the longest prefix within both limits, without splitting UTF-16 pairs. */
export function boundedTextEnd(
	text: string,
	start: number,
	bytes: number,
	tokens: number,
): number {
	const end = tokenBoundedEnd(text, start, tokens)
	// The byte cap is a pagination bound, not a token proxy: apply it directly.
	if (Buffer.byteLength(text.slice(start, end), 'utf8') <= bytes) return end
	let low = start
	let high = end
	while (low < high) {
		const mid = Math.ceil((low + high) / 2)
		if (Buffer.byteLength(text.slice(start, mid), 'utf8') <= bytes) low = mid
		else high = mid - 1
	}
	const next = text.charCodeAt(low)
	return low > start && next >= 0xdc00 && next <= 0xdfff ? low - 1 : low
}

// Image input cost is not text the tokenizer can measure; it is a documented
// per-provider constant of the endpoints agents talk to. pi-ai's own context
// estimate charges an image as 4800 characters (~1371 tokens at its ratio);
// the supported endpoints document lower flat rates (OpenAI detail:low 85,
// Gemini 1120), so pi-ai's value is the conservative common charge.
const imageInputTokens = Math.ceil(4800 / 3.5)

function blockTokens(block: Content[number]) {
	return block.type === 'text'
		? estimatedInputTokens(block.text)
		: imageInputTokens
}

function contentTokens(content: string | Content): number {
	return typeof content === 'string'
		? estimatedInputTokens(content)
		: content.reduce((total, block) => total + blockTokens(block), 0)
}

const messageTokenCache = new WeakMap<Message, number>()

function inputTokens(message: Message): number {
	const cached = messageTokenCache.get(message)
	if (cached !== undefined) return cached
	const framing = 8
	let tokens: number
	switch (message.role) {
		case 'assistant':
			tokens = framing + estimatedInputTokens(JSON.stringify(message.content))
			break
		case 'system':
			tokens =
				framing +
				estimatedInputTokens(getSystemMessageText(message)) +
				estimatedInputTokens(JSON.stringify(message.toolsAdded ?? []))
			break
		default:
			tokens = framing + contentTokens(message.content)
	}
	messageTokenCache.set(message, tokens)
	return tokens
}

/**
 * Reply room derived from the model's own window: the smaller of the
 * requested output cap and one eighth of the window, so even a full context
 * leaves room for a meaningful finish-tool submission.
 */
export function reservedReplyTokens(window: number, requestedOutput: number) {
	return Math.min(requestedOutput, Math.max(1, Math.floor(window / 8)))
}

function inputAllowance(window: number, requestedOutput: number) {
	if (window <= 0)
		throw new Error(
			'fitAgentInput requires the positive context window of the target model.',
		)
	// The window/16 term is estimator-error slack proportional to the window:
	// inputTokens is an estimate, and where it undershoots the provider's real
	// count the difference must not come out of the reply reserve.
	return (
		window -
		reservedReplyTokens(window, requestedOutput) -
		Math.ceil(window / 16)
	)
}

export function remainingInputTokens(
	messages: readonly Message[],
	window: number,
	requestedOutput: number,
): number {
	return (
		inputAllowance(window, requestedOutput) -
		messages.reduce((sum, message) => sum + inputTokens(message), 0)
	)
}

const omitted = '\n[context limited; some data was omitted]'
const marker: TextContent = { type: 'text', text: omitted }
const markerTokens = blockTokens(marker)

function fitContent(
	content: Content,
	maxTokens: number,
	pageRetry?: string,
): Content {
	if (
		content.reduce((total, block) => total + blockTokens(block), 0) <= maxTokens
	)
		return content
	if (pageRetry) {
		const retry = { type: 'text', text: pageRetry } as const
		if (blockTokens(retry) <= maxTokens) return [retry]
		// Omission must stay visible to the model even when the remaining
		// budget is below the marker: the shrink pass compensates across the
		// other tool results, so never erase a result into a silent empty page.
		return [marker]
	}

	let tokens = maxTokens - markerTokens
	const fitted: Content = []
	for (const block of content) {
		const size = blockTokens(block)
		if (size <= tokens) {
			fitted.push(block)
			tokens -= size
		} else if (block.type === 'text' && tokens > 0) {
			// A page's handle and cursor describe its entire body, not a prefix.
			if (block.text.startsWith('Evidence: ev:')) break
			const end = tokenBoundedEnd(block.text, 0, tokens)
			if (end > 0) fitted.push({ type: 'text', text: block.text.slice(0, end) })
			break
		}
	}
	fitted.push(marker)
	return fitted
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
): { context: TranscriptContext; output: number } | null {
	const limit = inputAllowance(window, requestedOutput)
	const messages = [...context.messages]
	// The only quota is the window-derived allowance: nothing is truncated
	// while the conversation fits. When it does not, tool results shrink
	// oldest-first — evidence pages whole, other text at a token boundary —
	// and a tool call is never split from its result.

	let used = messages.reduce((sum, message) => sum + inputTokens(message), 0)
	for (let index = 0; used > limit && index < messages.length; index++) {
		const message = messages[index]
		if (message.role !== 'toolResult') continue
		const before = contentTokens(message.content)
		const content = fitContent(
			message.content,
			Math.max(0, before - (used - limit)),
			biblePageRetry(message.toolName),
		)
		messages[index] = { ...message, content }
		used += contentTokens(content) - before
	}
	if (used > limit) return null
	// The reply room the window actually leaves after the measured
	// conversation: when even the window-derived reserve does not fit, the
	// model could not produce a meaningful finish submission, so the run
	// fails as context_limit instead of silently clamping the output budget
	// toward zero. The allowance already holds back the reserve plus a
	// window-proportional estimator margin, so room is below the reserve
	// only where measurement and shrink granularity diverge — this guard is
	// what turns that residual squeeze into the explicit error.
	const room = window - used
	if (room < reservedReplyTokens(window, requestedOutput)) return null
	return {
		context: messages.every(
			(message, index) => message === context.messages[index],
		)
			? context
			: { ...context, messages },
		output: Math.min(requestedOutput, room),
	}
}
