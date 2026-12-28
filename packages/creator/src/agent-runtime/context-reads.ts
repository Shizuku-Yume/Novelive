import { isDeepStrictEqual } from 'node:util'
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { ToolCall, ToolResultMessage } from '@earendil-works/pi-ai'

// Only observations can replace observations. Two identical write receipts still
// mean two actions, even if a provider reused the call ID.
const reads = [
	'script_read_chapter',
	'script_read_context',
	'script_search',
	'source_read',
	'source_read_notes',
	'source_search',
	'bible_read',
	'bible_search',
	'assets_read',
	'rules_list',
	'writer_config_read',
	'workflow_read_plan',
]

export function readLocation(result: ToolResultMessage) {
	if (!reads.includes(result.toolName)) return ''
	const details = result.details as
		| { chapterId?: string; revision?: number }
		| undefined
	return [
		details?.chapterId,
		details?.revision !== undefined ? `v${details.revision}` : '',
	]
		.filter(Boolean)
		.join(' ')
}

// Pipeline runs can deliver on a tool, without a closing assistant message.
// Only persisted delivery is a boundary: another tool round or a resumed
// execution must not detach the earlier part of an unfinished assignment.
export const deliveredPipelineResults = new WeakSet<AgentMessage>()
// finishTurn can steer a director back to missing scenes after a text reply.
export const openPipelineReplies = new WeakSet<AgentMessage>()

export function liveStart(messages: readonly AgentMessage[]) {
	return (
		messages.findLastIndex(
			(message) =>
				deliveredPipelineResults.has(message) ||
				(message.role === 'assistant' &&
					message.stopReason === 'stop' &&
					!openPipelineReplies.has(message)),
		) + 1
	)
}

export function isReceipt(result: ToolResultMessage) {
	const details = result.details as Record<string, unknown> | undefined
	return !!(
		details?.proposalId ||
		details?.persistedEntryId ||
		details?.versionId ||
		details?.candidateId ||
		details?.candidateIds ||
		details?.localDeliveryPending ||
		details?.requestUncertain ||
		result.toolName === 'art_direct' ||
		result.toolName === 'art_paint' ||
		result.toolName === 'assets_adopt' ||
		result.toolName === 'edit_scene'
	)
}

// A follow-up may refer to the delivery just made, even after a final reply.
// Retain that batch and any unresolved decisions, not every historical write.
export function previousReceipts(
	messages: readonly AgentMessage[],
	end: number,
	pending: (id: string) => boolean,
) {
	const keep = new Set<number>()
	let delivered = false
	for (let i = end - 1; i >= 0; i--) {
		const result = messages[i]
		if (result.role !== 'toolResult' || !isReceipt(result)) continue
		const proposal = (result.details as { proposalId?: string } | undefined)
			?.proposalId
		if (
			proposal
				? !pending(proposal)
				: delivered || deliveredPipelineResults.has(result)
		)
			continue
		if (!proposal) delivered = true
		let start = i
		while (start > 0 && messages[start].role === 'toolResult') start--
		keep.add(start)
		for (let index = start + 1; messages[index]?.role === 'toolResult'; index++)
			keep.add(index)
		i = start
	}
	return keep
}

export function trimRepeatedReads(messages: AgentMessage[], threshold: number) {
	const seen = new Map<
		string,
		{ call: ToolCall; result: ToolResultMessage; index: number }
	>()
	let trimmed: AgentMessage[] | undefined
	let assistant: Extract<AgentMessage, { role: 'assistant' }> | undefined
	for (const [index, result] of messages.entries()) {
		if (result.role === 'assistant') assistant = result
		if (
			!assistant ||
			result.role !== 'toolResult' ||
			!reads.includes(result.toolName) ||
			result.isError ||
			isReceipt(result)
		)
			continue
		const details = result.details as
			| { ok?: boolean; revision?: number; errorMessage?: string }
			| undefined
		if (
			details?.ok === false ||
			details?.errorMessage ||
			(result.toolName === 'script_read_chapter' &&
				details?.revision === undefined)
		)
			continue
		let length = 0
		for (const block of result.content) {
			if (block.type !== 'text') {
				length = 0
				break
			}
			length += block.text.length
		}
		if (length <= threshold) continue
		const call = assistant.content.find(
			(block): block is ToolCall =>
				block.type === 'toolCall' &&
				block.id === result.toolCallId &&
				block.name === result.toolName,
		)
		if (!call) continue
		const key = `${call.name}:${JSON.stringify(Object.entries(call.arguments).sort(([a], [b]) => a.localeCompare(b)))}`
		const prior = seen.get(key)
		if (
			prior &&
			isDeepStrictEqual(prior.call.arguments, call.arguments) &&
			isDeepStrictEqual(prior.result.content, result.content) &&
			isDeepStrictEqual(prior.result.details, result.details)
		) {
			trimmed ??= messages.slice()
			trimmed[prior.index] = {
				...prior.result,
				details: undefined,
				content: [
					{
						type: 'text',
						text: `[重复查阅 ${readLocation(result)}，完整结果见后一次相同调用]`,
					},
				],
			}
			if (deliveredPipelineResults.has(prior.result))
				deliveredPipelineResults.add(trimmed[prior.index])
		}
		seen.set(key, { call, result, index })
	}
	return trimmed ?? messages
}
