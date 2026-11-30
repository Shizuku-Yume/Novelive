import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { Api, Message, Model } from '@earendil-works/pi-ai'
import {
	type AgentRunRecorder,
	estimateMessagesTokens,
	stubOldToolResults,
} from '../agent/index.js'
import type { TextConnection } from '../models/text'
import { type CompactionSummary, renderSummarySection } from './compaction'
import type { Active } from './service-deps'
import { mainBudget } from './service-deps'
import type { ChatServiceState } from './service-state'
import type { Position } from './store'
import {
	type CompactionCut,
	type Conversation,
	type ConversationGroup,
	compactionCut,
	livePendingProposals,
	proposalUpdates,
} from './transcript'

/**
 * Dynamic `<work-state>` rendered at the tail of the context on every request
 * (spec §4.7): creator position, pending proposals with their prompts, and the
 * remaining turn budget. Positioned last so the stable prefix never breaks.
 */
function workStateBlock(
	position: Position,
	pending: { id: string; prompt: string }[],
	remaining: number,
	budget: number,
): string {
	const lines: string[] = []
	if (position) lines.push(`Creator position: ${JSON.stringify(position)}`)
	if (pending.length)
		lines.push(
			'Pending proposals awaiting the creator:',
			...pending.map((card) => `- ${card.id}: ${card.prompt}`),
		)
	else lines.push('No pending proposals.')
	lines.push(
		`Turn budget: ${remaining} of ${budget} requests remain in this reply.`,
	)
	return `<work-state>\n${lines.join('\n')}\n</work-state>`
}

function workStateMessage(body: string): AgentMessage {
	return {
		role: 'system',
		content: '',
		sections: { 'work-state': body },
		timestamp: Date.now(),
	}
}

/** Compaction summary pinned as a system section (spec §4.8) — never a user message. */
function summarySectionMessage(body: string, at: number): AgentMessage {
	return {
		role: 'system',
		content: '',
		sections: { 'conversation-summary': body },
		timestamp: at,
	}
}

/** All proposal ids the current context still depends on: summary-tracked plus this run's. */
function trackedProposalIds(history: Conversation, run: Active): string[] {
	const ids = new Set<string>(history.summary?.pendingProposalIds ?? [])
	for (const group of history.groups)
		for (const id of group.pendingProposalIds) ids.add(id)
	for (const part of run.message.parts)
		if (part.type === 'proposal' && part.proposal.status === 'pending')
			ids.add(part.proposal.id)
	return [...ids]
}

export interface ContextTransformDeps {
	state: ChatServiceState
	sessionId: string
	run: Active
	history: Conversation
	historyHead: string | null
	position: Position
	connection: TextConnection
	model: Pick<Model<Api>, 'contextWindow' | 'maxTokens'>
	prompt: Message | undefined
	readOnlyTools: Set<string>
	recallToolName: string
	recorder: AgentRunRecorder | undefined
	signal: AbortSignal
	runFetch: typeof globalThis.fetch
	/** Live count of provider requests so far this run (turn budget display). */
	getRequests: () => number
}

/**
 * Per-request context transform (spec §4.8): first level stubs ancient tool
 * results, second level folds compacted groups into a pinned summary section,
 * and the dynamic work-state tail rides last on every request. Owns the
 * per-run compaction bookkeeping in its closure — same capture semantics as
 * the original class method.
 */
export function createContextTransform(deps: ContextTransformDeps) {
	const {
		state,
		sessionId,
		run,
		history,
		position,
		connection,
		model,
		prompt,
		readOnlyTools,
		recallToolName,
		recorder,
		signal,
		runFetch,
		getRequests,
	} = deps

	// --- compaction state (spec §4.8) ---
	// The token reserve leaves room for the model's own reply: the model's
	// output ceiling plus headroom for the system sections — derived from
	// the model itself, not a magic fraction of the window (spec §2.4).
	const reserve = model.maxTokens + 1024
	const threshold = Math.max(model.contextWindow - reserve, 1024)

	// baseMessages layout is static for the whole run: an optional summary
	// section message, then every stored group's messages in order. The
	// live context array is [leading system, ...baseMessages, ...in-flight]
	// and the loop never mutates the prefix, so group boundaries map onto
	// live indexes by counting.
	const summaryOffset = history.summary ? 1 : 0
	const baseMessages: Message[] = [
		...(history.summary
			? [
					summarySectionMessage(
						[
							renderSummarySection(history.summary.stored),
							...proposalUpdates(
								state.store,
								history.summary.pendingProposalIds,
							),
						]
							.filter(Boolean)
							.join('\n\n'),
						Date.now(),
					) as Message,
				]
			: []),
		...history.groups.flatMap((group) => group.messages),
	]
	// Start index of each group inside the live array (after the leading
	// system message). Used once, when the compaction cut is fixed.
	const groupStarts: number[] = []
	{
		let offset = 1 + summaryOffset
		for (const group of history.groups) {
			groupStarts.push(offset)
			offset += group.messages.length
		}
	}

	let compaction:
		| {
				cut: CompactionCut
				summary: CompactionSummary
				pendingCards: string[]
				body: string
				tailStart: number
				userIndex: number
		  }
		| undefined
	// A failed or empty compaction attempt must never wedge the run:
	// a later request can retry after the context grows. A
	// transient provider failure rarely heals within milliseconds, and the
	// context only outgrows the stubbed baseline as new turns accumulate,
	// so a retry is allowed once the estimate has grown by at least 1024
	// tokens since the last failed attempt — the run neither storms the
	// summarizer on the back-to-back requests of a tool loop nor gives up
	// for the rest of the reply after one flaky-network blip.
	let compactionRetryAbove = 0
	let recordedStubs = 0

	const initialTurnLength = run.turn.length
	const planCompaction = (messages: AgentMessage[]) => {
		const groups: ConversationGroup[] = [...history.groups]
		if (prompt && run.message.parentId) {
			groups.push({
				id: run.message.parentId,
				role: 'user',
				messages: [prompt],
				pendingProposalIds: [],
			})
		}
		const newMessages = run.turn.slice(initialTurnLength)
		if (newMessages.length) {
			const stored = groups.at(-1)
			const prior = stored?.id === run.message.id ? groups.pop() : undefined
			groups.push({
				id: run.message.id,
				role: 'assistant',
				messages: [...(prior?.messages ?? []), ...newMessages],
				turnOffset: prior?.turnOffset,
				pendingProposalIds: trackedProposalIds(history, run),
			})
		}
		const cut = compactionCut(groups, compaction ? 0 : history.groups.length)
		if (!cut) return undefined
		const tailStart = cut.retainedMessage
			? messages.indexOf(cut.retainedMessage)
			: groupStarts[cut.retainedGroupIndex]
		if (tailStart === undefined || tailStart <= (compaction?.tailStart ?? 0))
			return undefined
		const precedingGroup = cut.retainedGroupIndex - 1
		const userIndex =
			cut.retainedMessage && groups[precedingGroup]?.role === 'user'
				? (groupStarts[precedingGroup] ??
					messages.findIndex(
						(message, index) =>
							index > baseMessages.length && message.role === 'user',
					))
				: -1
		const older = cut.older.slice(compaction?.cut.retainedGroupIndex ?? 0)
		const previousOffset = compaction?.cut.turnOffset
		if (previousOffset !== undefined && older.length > 0) {
			const first = older[0]
			older[0] = {
				...first,
				messages: first.messages.slice(
					previousOffset - (first.turnOffset ?? 0),
				),
			}
		}
		return {
			cut,
			older,
			tailStart,
			userIndex,
		}
	}

	const runCompaction = async ({
		cut,
		older,
		tailStart,
		userIndex,
	}: NonNullable<ReturnType<typeof planCompaction>>) => {
		const previous = compaction?.summary ?? history.summary?.stored
		const priorSummary = previous ? renderSummarySection(previous) : ''
		const compressed: Message[] = [
			...(priorSummary
				? [
						{
							role: 'system' as const,
							content: priorSummary,
							timestamp: Date.now(),
						},
					]
				: []),
			...older.flatMap((group) => group.messages),
		]
		const summary = await state.models.summarize(
			(await state.options.summaryModel?.()) ?? connection,
			compressed,
			signal,
			state.options.workId,
			sessionId,
			state.options.database,
			recorder?.runId,
			runFetch,
		)
		if (!summary) return
		// Persist first: the stored compaction anchors reconstruction of
		// later sessions at the same entry boundary this run compresses at.
		const pendingCards = [
			...new Set([
				...(compaction?.pendingCards ??
					history.summary?.pendingProposalIds ??
					[]),
				...older.flatMap((group) => group.pendingProposalIds),
			]),
		]
		state.store.compact(
			sessionId,
			cut.anchorId,
			summary,
			pendingCards,
			cut.turnOffset,
		)
		// The summary section carries the structured record plus the outcome
		// of every tracked proposal decided so far, so a late decision is
		// never lost across compaction (spec §4.8).
		const body = [
			renderSummarySection(summary),
			...proposalUpdates(state.store, pendingCards),
		]
			.filter(Boolean)
			.join('\n\n')
		compaction = {
			cut,
			summary,
			pendingCards,
			body,
			tailStart,
			userIndex,
		}
		recorder?.recordCompact('summary')
	}

	const transformContext = async (messages: AgentMessage[]) => {
		let next = stubOldToolResults(messages, model, {
			readOnlyTools,
			recallTool: recallToolName,
		})
		if (next !== messages) {
			const stubbed = next.filter(
				(msg) =>
					msg.role === 'toolResult' &&
					msg.content.length === 1 &&
					msg.content[0]?.type === 'text' &&
					msg.content[0].text.startsWith('[cleared:'),
			).length
			if (stubbed > recordedStubs) {
				recordedStubs = stubbed
				recorder?.recordCompact('stub_tool_results')
			}
		}
		// Second level: structured compaction, pinned as a system section.
		// pi-agent-core requires this hook never to throw: a compaction
		// failure is reported through the service's error channel and the
		// request goes out with stubbing only — the run the creator is
		// watching matters more than the context diet.
		const withSummary = () => {
			if (!compaction) return next
			const { body, tailStart, userIndex } = compaction
			const toolChanges = next
				.slice(1, tailStart)
				.filter(
					(message) =>
						message.role === 'system' &&
						((message.toolsAdded?.length ?? 0) > 0 ||
							(message.toolsRemoved?.length ?? 0) > 0),
				)
			return [
				next[0],
				...toolChanges,
				summarySectionMessage(body, Date.now()),
				...(userIndex < 0 ? [] : [next[userIndex]]),
				...next.slice(tailStart),
			]
		}
		// The estimate mirrors the outgoing payload — the full context the
		// provider would bill, exactly as the old usage figures measured it:
		// leading system prompt and tool schemas, the pinned summary section,
		// and the retained tail the cut keeps whole. Folding replaces the
		// compacted span with the small summary, so a successful fold drops
		// the estimate below the threshold; a tail that keeps growing walks
		// the cut forward, folding again. When nothing further can be cut the
		// plan is undefined and no summarizer is stormed.
		const estimate = estimateMessagesTokens(
			compaction ? (withSummary() as Message[]) : (next as Message[]),
		)
		if (estimate > threshold && estimate > compactionRetryAbove) {
			const plan = planCompaction(messages)
			if (plan) {
				const previous = compaction
				try {
					await runCompaction(plan)
				} catch (error) {
					if (!signal.aborted) state.options.onError(error)
				}
				compactionRetryAbove = compaction === previous ? estimate + 1024 : 0
			}
		}
		next = withSummary()
		// Dynamic work-state rides last on every request; it never enters
		// the stored transcript, so the stable prefix is unaffected.
		const remaining = Math.max(mainBudget.turns - getRequests(), 0)
		const pending = livePendingProposals(
			state.store,
			trackedProposalIds(history, run),
		).map((id) => {
			const card = state.store.proposal(id).proposal
			return { id, prompt: card.prompt }
		})
		const stateMessage = workStateMessage(
			workStateBlock(position, pending, remaining, mainBudget.turns),
		)
		return [...next, stateMessage]
	}

	return { transformContext, baseMessages }
}
