import type { Message } from '@earendil-works/pi-ai'
import { getSystemMessageText } from '@earendil-works/pi-ai/utils/text'
import { estimateTokens } from '../usage/index.js'

/**
 * Message-level token estimation over the repository's one tokenizer
 * (`usage/reservation.ts`). A transcript message is flattened into its text
 * segments — system prompt text and tool declarations, user/tool-result text,
 * assistant text and thinking, tool-call names plus their arguments JSON —
 * and each segment is measured with `estimateTokens`. Image blocks are not
 * text the tokenizer can measure; they are charged the documented
 * per-provider constant below (pi-ai's own estimate charged an image as 4800
 * characters at its ratio; the supported endpoints document lower flat
 * rates — OpenAI detail:low 85, Gemini 1120 — so this stays the conservative
 * common charge).
 *
 * Cost control: one tokenizer pass over a long history costs hundreds of
 * milliseconds of CPU, and every model request scans the transcript. Messages
 * are treated as immutable by every layer that hands them here — the agent
 * loop replaces streaming partials with new objects instead of mutating them,
 * and tool hooks copy before rewriting — so per-message results are memoized
 * on the message object itself, and entries die with the transcript. The
 * bounded string-keyed cache covers the one case a new message object still
 * carries already-measured text: stubbing replaces a tool result with a small
 * copy every request, and the fold writes fresh summary/system messages whose
 * serialization repeats.
 *
 * Tool arguments and tool definitions are `JsonObject`/`Tool` typed — already
 * JSON-compatible — so `JSON.stringify` on them cannot throw.
 */
export const imageMessageTokens = Math.ceil(4800 / 3.5)

const textCacheLimit = 4096
const textCache = new Map<string, number>()

/** Memoized `estimateTokens`: identical output, encoded once per distinct text. */
function measuredTokens(text: string): number {
	const cached = textCache.get(text)
	if (cached !== undefined) return cached
	const tokens = estimateTokens(text)
	if (textCache.size >= textCacheLimit) textCache.clear()
	textCache.set(text, tokens)
	return tokens
}

const messageCache = new WeakMap<Message, number>()

/** Per-message estimate, memoized on the immutable message object. */
function messageTokens(message: Message): number {
	const cached = messageCache.get(message)
	if (cached !== undefined) return cached
	let tokens = 0
	switch (message.role) {
		case 'system':
			tokens +=
				measuredTokens(getSystemMessageText(message)) +
				measuredTokens(JSON.stringify(message.toolsAdded ?? [])) +
				measuredTokens(JSON.stringify(message.toolsRemoved ?? []))
			break
		case 'user':
		case 'toolResult':
			if (typeof message.content === 'string') {
				tokens += measuredTokens(message.content)
				break
			}
			for (const block of message.content)
				tokens +=
					block.type === 'text'
						? measuredTokens(block.text)
						: imageMessageTokens
			break
		case 'assistant':
			for (const block of message.content) {
				if (block.type === 'text') tokens += measuredTokens(block.text)
				else if (block.type === 'thinking')
					tokens += measuredTokens(block.thinking)
				else
					tokens +=
						measuredTokens(block.name) +
						measuredTokens(JSON.stringify(block.arguments))
			}
			break
	}
	messageCache.set(message, tokens)
	return tokens
}

/** Estimated token cost of a sequence of transcript messages. */
export function estimateMessagesTokens(messages: readonly Message[]): number {
	let tokens = 0
	for (const message of messages) tokens += messageTokens(message)
	return tokens
}
