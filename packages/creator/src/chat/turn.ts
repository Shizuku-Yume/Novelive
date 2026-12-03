import { randomUUID } from 'node:crypto'
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import {
	type AgentRunRecorder,
	classifyRunError,
	pool,
	startAgentRun,
} from '../agent/index.js'
import { withAgentWorkflow } from '../agent/trace-context.js'
import type { Proposal } from '../contract'
import { catalogBilling } from '../models/catalog/billing'
import { buildTextModel } from '../models/text'
import { createTaskBudget } from '../usage'
import { injectJobResult } from './background'
import { createContextTransform } from './context-transform'
import { delegateToSubagent } from './delegation'
import { generateSessionTitle } from './organizer'
import { recallHistoryTool, resumePendingTurn } from './recovery'
import {
	type Active,
	mainBudget,
	mainPromptAsset,
	type Status,
} from './service-deps'
import {
	type ChatServiceState,
	emit,
	type LaunchTurn,
	publishActiveRuns,
} from './service-state'
import type { ChatMessage, Part, Position, Turn } from './store'
import { defaultSubagentLimits, spawnTool, subagentRoles } from './subagent'
import { checkProposal, proposalTools } from './tools'
import { conversation, userMessage } from './transcript'
import { createRunEventProjector } from './turn-events'

function reminder(text: string): AgentMessage {
	return {
		role: 'user',
		content: `<system-reminder>${text}</system-reminder>`,
		timestamp: Date.now(),
	}
}

/**
 * Launch one assistant turn: register the active run and start generation
 * inside the agent-workflow trace context.
 */
export function launchTurn(
	state: ChatServiceState,
	sessionId: string,
	message: ChatMessage,
	turn: Turn,
	historyHead: string | null,
	position: Position,
	user?: { parts: Part[]; at: number },
) {
	const run: Active = {
		message,
		turn,
		preview: [],
		controller: new AbortController(),
	}
	// Turns started by a fresh user message project the parent row onto every
	// emit — but only for background-injected turns (job results), whose user
	// row no open panel can otherwise learn: regular sends optimistic-echo
	// theirs, and a second copy would confuse the panel's rekey logic.
	if (user && message.parentId) {
		run.user = {
			id: message.parentId,
			parentId: historyHead,
			at: new Date(user.at).toISOString(),
			kind: 'message',
			role: 'user',
			parts: state.store.hydrate(user.parts, false),
		}
	}
	state.active.set(sessionId, run)
	publishActiveRuns(state)
	const launch: LaunchTurn = (
		nextSessionId,
		nextMessage,
		nextTurn,
		nextHead,
		nextPosition,
		nextUser,
	) =>
		launchTurn(
			state,
			nextSessionId,
			nextMessage,
			nextTurn,
			nextHead,
			nextPosition,
			nextUser,
		)
	run.task = withAgentWorkflow(
		() => generate(state, launch, sessionId, run, historyHead, position, user),
		message.id,
	)
}

async function generate(
	state: ChatServiceState,
	launch: LaunchTurn,
	sessionId: string,
	run: Active,
	historyHead: string | null,
	position: Position,
	user?: { parts: Part[]; at: number },
) {
	const signal = run.controller.signal
	let status: Status = 'done'
	let failure: { code: string; message: string; detail?: string } | undefined
	let parked = false
	let retitled: string | undefined
	let requests = 0
	let recorder: AgentRunRecorder | undefined
	try {
		const connection = await state.options.mainModel()
		const prompt =
			user && (await userMessage(state.attachments, user.parts, user.at))
		const history = await conversation(
			state.store,
			state.attachments,
			sessionId,
			historyHead,
		)
		const model = buildTextModel(connection)
		const entries = state.store.entries(sessionId)
		const assistantEntries = entries.filter(
			(row) => row.kind === 'message' && row.data.role === 'assistant',
		)
		const assistantIndex = assistantEntries.findIndex(
			(row) => row.id === run.message.id,
		)
		const turnOrdinal =
			assistantIndex >= 0 ? assistantIndex + 1 : assistantEntries.length + 1
		const scopeKey = user
			? `chat-main:${sessionId}:${turnOrdinal}`
			: `chat-main:${sessionId}:${turnOrdinal}:resume:${resumeCount(state, sessionId, turnOrdinal) + 1}`
		recorder = startAgentRun({
			prompt: mainPromptAsset.ref,
			role: 'main',
			scope: {
				workId: state.options.workId,
				stage: 'chat',
				...(position?.kind === 'editor'
					? { chapterId: position.chapterId, sceneId: position.sceneId }
					: {}),
				key: scopeKey,
			},
			model,
			input: {
				sessionId,
				messageId: run.message.id,
				turnOrdinal,
				resumed: user === undefined,
			},
			db: state.options.database,
		})
		const children = state.options.children ?? {}
		const spawnRoles = subagentRoles.filter((role) => children[role])
		const taskBudget = createTaskBudget(state.options.taskBudget)
		// Billing declarations come from the catalog as explicit data (never a
		// model-id branch in usage/spend); the whole table travels with the
		// wrapper and each request is quoted by the exact model id in its body,
		// so the controller and every sub-agent resolve their own model's
		// declaration, and a model without an entry reserves by the generic rules.
		const billing = { modelBilling: catalogBilling }
		const budgetedFetch = taskBudget.wrapFetch(state.models.transportFetch, {
			billing,
		})
		const subagentBudgetedFetch = taskBudget.wrapFetch(
			state.models.transportFetch,
			{ reserveRequests: 1, billing },
		)
		const runFetch = state.options.limiter
			? state.options.limiter.wrapFetch(budgetedFetch, {
					priority: 'interactive',
				})
			: budgetedFetch
		const subagentFetch = state.options.limiter
			? state.options.limiter.wrapFetch(subagentBudgetedFetch, {
					priority: 'interactive',
				})
			: subagentBudgetedFetch
		const subagentLimits = state.options.subagentLimits ?? {}
		const subagentQueue = pool(
			Math.max(
				1,
				Math.floor(
					subagentLimits.maxConcurrency ?? defaultSubagentLimits.maxConcurrency,
				),
			),
		)
		const subagentRunCounter = { started: 0 }
		// Proposals made in the current run, keyed by tool call; the batch is
		// aggregated after the whole tool batch finishes (spec §4.7).
		const batchProposals = new Map<string, Proposal>()
		const organizerTools =
			typeof state.options.organizerTools === 'function'
				? state.options.organizerTools({ fetch: runFetch })
				: (state.options.organizerTools ?? [])
		const recallTool = recallHistoryTool(state.store, sessionId)
		const readOnlyTools = new Set(
			[...state.reads, recallTool].map(({ name }) => name),
		)
		const tools = [
			...state.reads,
			...organizerTools,
			recallTool,
			...(state.options.proposals
				? proposalTools(async (toolCallId, intent) => {
						const prepared = await state.options.proposals?.prepare(
							intent,
							signal,
						)
						signal.throwIfAborted()
						if (!prepared) throw new Error('未生成提议')
						// Only persist the card; no model-facing tool can execute a change.
						const proposal: Proposal = {
							...prepared,
							workId: state.options.workId,
							sessionId,
							id: randomUUID(),
							status: 'pending',
						}
						checkProposal(proposal, intent.kind)
						const message: ChatMessage = {
							...run.message,
							parts: [...run.message.parts, { type: 'proposal', proposal }],
						}
						state.store.recordProposal(proposal, toolCallId, message, run.turn)
						run.message = message
						batchProposals.set(toolCallId, proposal)
						emit(state, sessionId, run, 'streaming')
						return proposal
					})
				: []),
			...spawnTool(
				spawnRoles,
				(toolCallId, dispatch, index, taskSignal) =>
					delegateToSubagent(
						state,
						sessionId,
						run,
						toolCallId,
						dispatch,
						index,
						recorder?.runId,
						taskSignal,
						subagentFetch,
					),
				{
					limits: subagentLimits,
					signal,
					budget: taskBudget,
					queue: subagentQueue,
					runCounter: subagentRunCounter,
				},
			),
		]

		const { transformContext, baseMessages } = createContextTransform({
			state,
			sessionId,
			run,
			history,
			historyHead,
			position,
			connection,
			model,
			prompt,
			readOnlyTools,
			recallToolName: recallTool.name,
			recorder,
			signal,
			runFetch,
			getRequests: () => requests,
		})

		// --- turn budget state machine (spec §4.7) ---
		// Requests count provider replies. At softAt a one-time reminder is
		// injected before the next request; at the cap the tools are stripped
		// and one final tool-less wrap-up reply is forced, then the run ends.
		let reminded = false
		let forcedWrapUp = false

		emit(state, sessionId, run, 'streaming')
		await state.models.run(
			connection,
			signal,
			{
				sessionId,
				initialState: {
					messages: [
						{
							role: 'system',
							content: mainPromptAsset.render({}),
							timestamp: Date.now(),
						},
						...baseMessages,
					],
					tools,
				},
				transformContext,
				prepareNextTurnWithContext: (turn) => {
					if (requests >= mainBudget.turns && !forcedWrapUp) {
						forcedWrapUp = true
						recorder?.recordBudget(0, mainBudget.softAt)
						return {
							context: {
								messages: turn.context.messages.slice(),
								tools: [],
							},
							messages: [
								reminder(
									'请求预算已用完。不要使用任何工具：立即用一条回复总结目前的进展、未完成的事项和待决的提议，直接回复创作者。',
								),
							],
						}
					}
					if (
						!reminded &&
						requests >= mainBudget.softAt &&
						requests < mainBudget.turns
					) {
						reminded = true
						const remaining = mainBudget.turns - requests
						recorder?.recordBudget(remaining, mainBudget.softAt)
						return {
							messages: [
								reminder(
									`剩余 ${remaining} 轮请求预算，开始收尾：汇总目前的进展，尽快直接回复创作者。`,
								),
							],
						}
					}
					return undefined
				},
				finishTurn: ({ message: turned, toolResults }) => {
					if (turned.role !== 'assistant') return undefined
					if (turned.stopReason === 'error' || turned.stopReason === 'aborted')
						return undefined
					requests++
					// Aggregate proposals after the whole tool batch finished: the
					// run parks only now, so sibling tool calls in the same batch
					// (further proposals or reads) all complete first (spec §4.7).
					if (batchProposals.size > 0 && toolResults.length > 0) {
						parked = true
						return { action: 'end' }
					}
					// The forced wrap-up reply is the last turn of the run.
					if (forcedWrapUp) return { action: 'end' }
					return undefined
				},
			},
			prompt,
			createRunEventProjector(state, sessionId, run, recorder),
			recorder,
			runFetch,
			state.options.runPolicy,
		)
		if (forcedWrapUp)
			recorder.finalize('escalated', { reason: 'turn budget exhausted' })
		else if (parked)
			recorder.finalize('partial', {
				reason: 'awaiting proposal resolution',
			})
		else recorder.finalize('ok')
		if (
			status === 'done' &&
			user &&
			historyHead === null &&
			state.options.titleModel
		)
			retitled = await retitle(
				state,
				sessionId,
				user,
				run.message,
				signal,
				runFetch,
			)
	} catch (error) {
		const classified = classifyRunError(error, {
			timedOut: () => false,
			cancelled: () => signal.aborted,
		})
		status = classified.cancelled ? 'cancelled' : 'failed'
		// The classified failure travels with the message so the panel can
		// humanize the reason (auth/model-missing/moderation/context-limit/
		// network…) instead of the dead-end word 失败; `detail` keeps the raw
		// provider/config text for the collapsed details disclosure. The code
		// is deliberately loose (the model-error taxonomy plus config reasons
		// like unassigned_role): the UI falls back to its generic copy.
		if (!classified.cancelled) {
			// 后端配置错误是对象字面量（throw { code, message }），
			// String(error) 会得到 "[object Object]"：detail 优先取 error.message，
			// 没有 message 时序列化对象本身，绝不把垃圾字符串写进持久化的
			// 「详细信息」。
			const record =
				error && typeof error === 'object'
					? (error as { message?: unknown; localized?: unknown })
					: undefined
			const raw =
				error instanceof Error
					? error.message
					: typeof record?.message === 'string'
						? record.message
						: error && typeof error === 'object'
							? JSON.stringify(error)
							: String(error)
			// §7.4：message 是面向创作者的本地化句子——后端按场景写好的中文文案
			// （或显式 localized 标记）直接采用；英文 provider 原文只属于 detail。
			const localized =
				record &&
				typeof record.message === 'string' &&
				(record.localized !== undefined || /[㐀-鿿]/.test(record.message))
					? record.message
					: undefined
			failure = {
				code: classified.code,
				message: localized ?? '回复失败',
				...(raw && raw !== localized ? { detail: raw } : {}),
			}
		}
		const reason = classified.cancelled
			? 'cancelled'
			: classified.timedOut
				? 'timed_out'
				: classified.message
		if (!classified.cancelled) {
			state.options.onError(error)
			recorder?.recordError(reason)
		}
		recorder?.finalize('interrupted', { reason })
	} finally {
		// Teardown path (§1 form 3): the run outcome — success, failure, or
		// cancellation — is already decided and surfaced through `onError` and
		// the terminal emit, so a failure inside one cleanup step must not
		// replace it as an unobserved rejection on `run.task` (which
		// closeService awaits via allSettled). Each step is independent: one
		// failure is routed to the required error channel and the rest still
		// run, so the run is always unregistered and its terminal state
		// emitted.
		const teardown = (step: () => void) => {
			try {
				step()
			} catch (error) {
				state.options.onError(error)
			}
		}
		teardown(() =>
			recorder?.finalize('interrupted', {
				reason: status === 'cancelled' ? 'cancelled' : 'interrupted',
			}),
		)
		if (run.preview.length) run.message.parts.push(...run.preview)
		run.preview = []
		if (status === 'cancelled' || status === 'failed') {
			run.message.status = status
			if (status === 'failed' && failure) run.message.error = failure
		} else delete run.message.status
		teardown(() => state.store.save(sessionId, run.message, run.turn))
		state.active.delete(sessionId)
		publishActiveRuns(state)
		teardown(() => emit(state, sessionId, run, status, retitled))
		// A creator can resolve the card while the provider's last tool turn settles.
		if (parked && status === 'done') {
			const card = run.message.parts.findLast(
				(part) => part.type === 'proposal',
			)
			if (card?.type === 'proposal')
				teardown(() =>
					resumePendingTurn(state, launch, sessionId, card.proposal.id),
				)
		}
		teardown(() => injectJobResult(state, launch, sessionId))
	}
}

function resumeCount(
	state: ChatServiceState,
	sessionId: string,
	turnOrdinal: number,
): number {
	const row = state.options.database
		.prepare(
			`SELECT COUNT(*) AS count FROM agent_run
			 WHERE work_id = ? AND scope_key LIKE ?`,
		)
		.get(
			state.options.workId,
			`chat-main:${sessionId}:${turnOrdinal}:resume:%`,
		) as { count: number } | undefined
	return typeof row?.count === 'number' ? row.count : 0
}

/**
 * Name an untitled session after its first exchange. The fast-model run is
 * one-shot and side-effect free except for the rename; failures only mean the
 * session keeps its placeholder title, so they are logged, never thrown.
 */
async function retitle(
	state: ChatServiceState,
	sessionId: string,
	user: { parts: Part[]; at: number },
	assistant: ChatMessage,
	signal: AbortSignal,
	fetchOverride?: typeof globalThis.fetch,
): Promise<string | undefined> {
	try {
		if (state.store.session(sessionId).title !== '新会话') return undefined
		const userText = user.parts
			.flatMap((part) => (part.type === 'text' ? [part.text] : []))
			.join('\n')
			.trim()
		if (!userText) return undefined
		const assistantText = assistant.parts
			.flatMap((part) => (part.type === 'text' ? [part.text] : []))
			.join('\n')
			.trim()
		if (!state.options.titleModel) return undefined
		const titleFetch =
			fetchOverride ??
			(state.options.limiter
				? state.options.limiter.wrapFetch(state.models.transportFetch, {
						priority: 'background',
					})
				: state.models.transportFetch)
		const title = await generateSessionTitle(
			await state.options.titleModel(),
			{
				language: state.options.language ?? 'zh-CN',
				exchange: `creator: ${userText}\nassistant: ${assistantText || '(no reply yet)'}`,
			},
			{
				workId: state.options.workId,
				sessionId,
				signal,
				db: state.options.database,
				// Titles ride the shared chat budget, provider limiter, and replay transport.
				fetch: titleFetch,
			},
		)
		if (!title) return undefined
		signal.throwIfAborted()
		// The creator may have renamed the session by hand while the run
		// streamed; a manual rename always wins over the generated title.
		if (state.store.session(sessionId).title !== '新会话') return undefined
		state.store.rename(sessionId, title)
		return title
	} catch (error) {
		if (!signal.aborted) state.options.onError(error)
		return undefined
	}
}
