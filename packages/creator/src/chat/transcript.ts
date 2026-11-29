import type { AssistantMessage, Message } from '@earendil-works/pi-ai'
import type { Proposal } from '../contract'
import type { ChatAttachments } from './attachments'
import { parseStoredSummary, type StoredSummary } from './compaction'
import { toolResult } from './model'
import { type ChatStore, lineage, type Part, type Turn } from './store'

export function assistantParts(message: AssistantMessage): Part[] {
	return message.content.map((part): Part => {
		switch (part.type) {
			case 'text':
				return { type: 'text', text: part.text }
			case 'thinking':
				return { type: 'reasoning', text: part.thinking }
			case 'toolCall':
				return {
					type: 'tool',
					id: part.id,
					name: part.name,
					input: JSON.stringify(part.arguments ?? {}),
				}
		}
		throw new Error('未知的助手消息类型')
	})
}

export async function userMessage(
	attachments: ChatAttachments,
	parts: Part[],
	timestamp: number,
): Promise<Extract<Message, { role: 'user' }>> {
	const content = await Promise.all(
		parts.map(async (part) => {
			if (part.type === 'image') return attachments.image(part.attachment)
			if (part.type === 'text') return part
			throw new Error('无效的用户消息')
		}),
	)
	return { role: 'user', content, timestamp }
}

export type ConversationGroup = {
	id: string
	role: 'user' | 'assistant'
	messages: Message[]
	pendingProposalIds: string[]
	turnOffset?: number
}

export type CompactedSummary = {
	stored: StoredSummary
	pendingProposalIds: string[]
}

export type Conversation = {
	/** Latest compaction summary on this branch, if any. */
	summary: CompactedSummary | undefined
	groups: ConversationGroup[]
}

export async function conversation(
	store: ChatStore,
	attachments: ChatAttachments,
	sessionId: string,
	headId: string | null,
): Promise<Conversation> {
	const rows = store.entries(sessionId)
	const path = lineage(rows, headId)
	const anchors = new Map(path.map(({ id }, index) => [id, index]))
	const summaries = rows.filter((row) => row.kind === 'compaction')
	const summary = summaries
		.reverse()
		.reduce<(typeof summaries)[number] | undefined>((best, row) => {
			const index = anchors.get(row.parentId ?? '')
			return index !== undefined &&
				(!best || index > (anchors.get(best.parentId ?? '') ?? -1))
				? row
				: best
		}, undefined)
	const anchor = summary ? (anchors.get(summary.parentId ?? '') ?? -1) : -1
	const offset = summary?.data.turnOffset
	const start =
		offset === undefined
			? anchor + 1
			: path[anchor - 1]?.data.role === 'user'
				? anchor - 1
				: anchor
	const groups = await Promise.all(
		path.slice(start).map(async (row) => {
			const turn: { messages: Message[]; pendingProposalIds: string[] } =
				row.data.role === 'user'
					? {
							messages: [
								await userMessage(attachments, row.data.parts, row.at),
							],
							pendingProposalIds: [],
						}
					: resolvedTurn(store, row.data.turn ?? [], row.data.parts)
			const turnOffset = row.id === summary?.parentId ? offset : undefined
			return {
				id: row.id,
				role: row.data.role,
				...turn,
				messages: turn.messages.slice(turnOffset),
				turnOffset,
			}
		}),
	)
	return {
		summary: summary
			? {
					stored: parseStoredSummary(summary.data.summary),
					pendingProposalIds: summary.data.pendingProposalIds ?? [],
				}
			: undefined,
		groups,
	}
}

function proposalOutcome(proposal: Proposal) {
	if (proposal.status === 'pending')
		return 'Still awaiting the creator’s decision. No change has been applied.'
	if (proposal.status === 'rejected')
		return `The creator rejected the proposal. No change was applied.${proposal.feedback ? ` Reason: ${proposal.feedback}` : ''}`
	return proposal.payload.kind === 'rewriteScene'
		? 'The creator approved generating a rewrite for review. No changes have been applied to the scene.'
		: 'The creator approved the proposal and the requested action was initiated.'
}

/** Outcome lines for every resolved or pending proposal the summary still tracks. */
export function proposalUpdates(store: ChatStore, ids: string[]): string[] {
	const cards = ids.map((id) => store.proposal(id).proposal)
	return cards
		.filter(({ status }) => status !== 'pending')
		.map(
			(card) => `Updated proposal (${card.prompt}): ${proposalOutcome(card)}`,
		)
}

export function livePendingProposals(
	store: ChatStore,
	ids: string[],
): string[] {
	return ids
		.map((id) => store.proposal(id).proposal)
		.filter(({ status }) => status === 'pending')
		.map(({ id }) => id)
}

function resolvedTurn(store: ChatStore, turn: Turn, parts: Part[]) {
	const pendingProposalIds: string[] = []
	const outcomes = new Map(
		parts.flatMap((part) => {
			if (part.type !== 'proposal') return []
			const { proposal, toolCallId } = store.proposal(part.proposal.id)
			if (proposal.status === 'pending') pendingProposalIds.push(proposal.id)
			if (!toolCallId) return []
			return [[toolCallId, proposalOutcome(proposal)] as const]
		}),
	)
	const messages = turn.map((message) => {
		if (
			message.role === 'assistant' &&
			(message.stopReason === 'error' || message.stopReason === 'aborted')
		) {
			const { errorMessage: _, ...partial } = message
			return {
				...partial,
				stopReason: 'stop' as const,
				content: [
					{ type: 'text' as const, text: '[Interrupted response]\n' },
					...partial.content,
				],
			}
		}
		if (message.role !== 'toolResult') return message
		const outcome = outcomes.get(message.toolCallId)
		return outcome ? { ...message, content: toolResult(outcome) } : message
	})
	return { messages, pendingProposalIds }
}

export type CompactionCut = {
	older: ConversationGroup[]
	anchorId: string
	turnOffset?: number
	retainedGroupIndex: number
	retainedMessage?: Message
}

/**
 * Prefer keeping the latest stored exchange whole; on a single exchange, keep
 * the latest complete assistant/tool batch and summarize older batches.
 */
export function compactionCut(
	groups: ConversationGroup[],
	storedGroupCount = groups.length,
): CompactionCut | undefined {
	const lastUser = groups
		.slice(0, storedGroupCount)
		.findLastIndex((group) => group.role === 'user')
	if (lastUser > 0) {
		return {
			older: groups.slice(0, lastUser),
			anchorId: groups[lastUser - 1].id,
			retainedGroupIndex: lastUser,
		}
	}

	for (let index = groups.length - 1; index >= 0; index--) {
		const group = groups[index]
		if (group.role !== 'assistant') continue
		let previousBatch = false
		let retained = -1
		for (let start = 0; start < group.messages.length; start++) {
			const message = group.messages[start]
			if (message.role !== 'assistant') continue
			const calls = new Set(
				message.content.flatMap((part) =>
					part.type === 'toolCall' ? [part.id] : [],
				),
			)
			if (calls.size === 0) continue
			let end = start + 1
			while (end < group.messages.length) {
				const result = group.messages[end]
				if (result.role !== 'toolResult' || !calls.delete(result.toolCallId))
					break
				end++
			}
			if (calls.size > 0 || group.messages[end]?.role === 'toolResult') continue
			if (previousBatch) retained = start
			previousBatch = true
			start = end - 1
		}
		if (retained < 0) continue
		return {
			older: [
				...groups.slice(0, index),
				{ ...group, messages: group.messages.slice(0, retained) },
			],
			anchorId: group.id,
			turnOffset: (group.turnOffset ?? 0) + retained,
			retainedGroupIndex: index,
			retainedMessage: group.messages[retained],
		}
	}
	return undefined
}
