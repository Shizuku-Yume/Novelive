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
 * Tool arguments and tool definitions are `JsonObject`/`Tool` typed — already
 * JSON-compatible — so `JSON.stringify` on them cannot throw.
 */
export const imageMessageTokens = Math.ceil(4800 / 3.5)

/** Estimated token cost of a sequence of transcript messages. */
export function estimateMessagesTokens(messages: readonly Message[]): number {
	let tokens = 0
	for (const message of messages) {
		switch (message.role) {
			case 'system':
				tokens +=
					estimateTokens(getSystemMessageText(message)) +
					estimateTokens(JSON.stringify(message.toolsAdded ?? [])) +
					estimateTokens(JSON.stringify(message.toolsRemoved ?? []))
				break
			case 'user':
			case 'toolResult':
				if (typeof message.content === 'string') {
					tokens += estimateTokens(message.content)
					break
				}
				for (const block of message.content) {
					tokens +=
						block.type === 'text'
							? estimateTokens(block.text)
							: imageMessageTokens
				}
				break
			case 'assistant':
				for (const block of message.content) {
					if (block.type === 'text') tokens += estimateTokens(block.text)
					else if (block.type === 'thinking')
						tokens += estimateTokens(block.thinking)
					else
						tokens +=
							estimateTokens(block.name) +
							estimateTokens(JSON.stringify(block.arguments))
				}
				break
		}
	}
	return tokens
}
