import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type {
	Api,
	Message,
	Model,
	ToolResultMessage,
} from '@earendil-works/pi-ai'
import { estimateContextTokens } from '@earendil-works/pi-ai/utils/estimate'
import { summarizeArguments } from './kernel-types.js'

/**
 * Shorten older tool results once the estimated context crosses the threshold.
 * Only explicitly read-only tools may be suggested for another call.
 */
export function stubOldToolResults(
	messages: AgentMessage[],
	model: Pick<Model<Api>, 'contextWindow'>,
	{
		keep = 2,
		threshold = 0.85,
		readOnlyTools,
		recallTool,
	}: {
		keep?: number
		threshold?: number
		readOnlyTools?: ReadonlySet<string>
		recallTool?: string
	} = {},
): AgentMessage[] {
	const limit = Math.floor(model.contextWindow * threshold)
	if (estimateContextTokens(messages as Message[]).tokens <= limit)
		return messages
	const resultIndexes: number[] = []
	for (let index = 0; index < messages.length; index++) {
		if (messages[index]?.role === 'toolResult') resultIndexes.push(index)
	}
	const stubbable = new Set(
		resultIndexes.slice(0, Math.max(0, resultIndexes.length - keep)),
	)
	let changed = false
	const next = messages.map((message, index) => {
		if (!stubbable.has(index) || message.role !== 'toolResult') return message
		const original = message as ToolResultMessage
		const first = original.content[0]
		if (
			original.content.length === 1 &&
			first?.type === 'text' &&
			first.text.startsWith('[cleared:')
		)
			return message
		const readOnly = readOnlyTools?.has(original.toolName)
		const excerpt = original.content.find((part) => part.type === 'text')?.text
		if (
			!readOnly &&
			original.content.length === 1 &&
			excerpt !== undefined &&
			excerpt.length <= 256
		)
			return message
		const hint = readOnly
			? 'call again to re-read'
			: recallTool
				? `use ${recallTool} to look up the earlier result; do not repeat this call to recover it`
				: 'do not repeat this call to recover the result'
		const preview =
			!readOnly && excerpt
				? `; result excerpt: ${excerpt.length > 128 ? `${excerpt.slice(0, 128)}…` : excerpt}`
				: ''
		changed = true
		const details = original.details as Record<string, unknown> | undefined
		const evidenceId =
			typeof details?.evidenceId === 'string' ? details.evidenceId : undefined
		const argsSummary = summarizeArguments(details?.args, 64)
		return {
			...original,
			content: [
				{
					type: 'text' as const,
					text: `[cleared: ${original.toolName}${argsSummary !== '{}' ? ` ${argsSummary}` : ''}${evidenceId ? `; evidence: ${evidenceId}` : ''}${preview}; ${hint}]`,
				},
			],
			details: undefined,
		}
	})
	return changed ? next : messages
}
