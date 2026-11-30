import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { AgentMessage, AgentTool } from '@earendil-works/pi-agent-core'
import { contentText, type Message } from '@earendil-works/pi-ai'
import {
	estimateContextTokens,
	estimateMessageTokens,
} from '@earendil-works/pi-ai/utils/estimate'
import {
	AgentRunError,
	AgentRunJournal,
	type AgentRunRecorder,
	classifyRunError,
	liveAgentRunIds,
	loadPrompt,
	type ProviderLimiter,
	pool,
	type RunPolicy,
	startAgentRun,
	stubOldToolResults,
} from '../agent/index.js'
import { withAgentWorkflow } from '../agent/trace-context.js'
import type { CommandInput, CommandOutput, Proposal } from '../contract'
import { buildTextModel, type TextConnection } from '../models/text'
import type { ReplayOptions } from '../replay'
import { createTaskBudget, type TaskBudgetLimits } from '../usage'
import { ChatAttachments } from './attachments'
import { type CompactionSummary, renderSummarySection } from './compaction'
import { ChatModels } from './model'
import { generateSessionTitle } from './organizer'
import {
	approvePending,
	type ChatMessage,
	ChatStore,
	chatError,
	lineage,
	type Part,
	type Position,
	type Snapshot,
	type Turn,
} from './store'
import {
	defaultSubagentLimits,
	runSubagent,
	type SubagentDispatch,
	type SubagentLimits,
	type SubagentModels,
	spawnTool,
	subagentRoles,
} from './subagent'
import {
	checkProposal,
	type JobOutcome,
	type ProposalActions,
	proposalTools,
} from './tools'
import {
	assistantParts,
	type CompactionCut,
	type Conversation,
	type ConversationGroup,
	compactionCut,
	conversation,
	livePendingProposals,
	proposalUpdates,
	userMessage,
} from './transcript'

export { registerChat } from './register'
export type {
	SubagentDispatch,
	SubagentLimits,
	SubagentModels,
	SubagentRole,
} from './subagent'
export type {
	PreparedProposal,
	ProposalActions,
	ProposalIntent,
} from './tools'

type Status = 'streaming' | 'done' | 'cancelled' | 'failed'
export type ChatEvent = {
	type: 'chat.message'
	payload: {
		workId: string
		sessionId: string
		headId: string
		message: ChatMessage
		status: Status
		/**
		 * Session title after an organizer retitle (spec §4.7): present only on
		 * the terminal emit of the run that renamed the session, so the panel
		 * can refresh its session list without a reload.
		 */
		title?: string
	}
}
export interface ChatOptions {
	database: DatabaseSync
	workId: string
	cacheDir: string
	mainModel(): TextConnection | Promise<TextConnection>
	summaryModel?(): TextConnection | Promise<TextConnection>
	/** Fast-model connection for the one-shot session-title run (organizer ability). */
	titleModel?(): TextConnection | Promise<TextConnection>
	/** Creator-facing language for organizer side outputs (session titles). */
	language?: string
	readTools?: AgentTool[]
	/**
	 * Organizer abilities exposed to the controller as tools (draft_rules).
	 * Unlike `readTools` entries these are not shared with sub-agents: drafting
	 * spends the fast model and belongs to the main loop only.
	 */
	organizerTools?:
		| AgentTool[]
		| ((context: { fetch: typeof globalThis.fetch }) => AgentTool[])
	proposals?: ProposalActions
	/**
	 * Specialist sub-agent models resolved from the configured roles
	 * (spec §4.7): investigator, continuity checker, bible auditor. Roles
	 * absent here are excluded from `spawn_agent`.
	 */
	children?: SubagentModels
	/** Per-batch/per-run fan-out, concurrency, and timeout limits for sub-agents. */
	subagentLimits?: SubagentLimits
	/** Shared task-level resource budget across the controller and all sub-agents. */
	taskBudget?: TaskBudgetLimits
	/** Optional cross-entry provider concurrency limiter shared with production. */
	limiter?: ProviderLimiter
	/** Optional reliability policy overrides for main chat runs. */
	runPolicy?: Omit<RunPolicy, 'signal'>
	/** Optional reliability policy overrides for specialist sub-agents. */
	subagentPolicy?: Omit<RunPolicy, 'signal'>
	replay?: ReplayOptions
	emit(event: ChatEvent): void
	onError?(error: unknown): void
}
type Active = {
	controller: AbortController
	message: ChatMessage
	preview: Part[]
	turn: Turn
	task?: Promise<void>
}
type Resolution = CommandOutput<'proposal.resolve'>

/** Main controller turn budget (spec §4.7): soft reminder, then a forced tool-less wrap-up. */
const mainBudget = { turns: 40, softAt: 30 }

const mainPromptAsset = loadPrompt('chat.main')

function headOf(rows: ReturnType<ChatStore['entries']>) {
	return rows.findLast((row) => row.kind === 'message')?.id ?? null
}

function recallExcerpt(text: string, terms: RegExp[]): string | undefined {
	const hits = terms.map((term) => term.exec(text))
	if (hits.some((hit) => !hit)) return undefined
	const limit = 1200
	if (text.length <= limit) return text
	const ranges = hits.flatMap((hit) =>
		hit ? [{ start: hit.index, end: hit.index + hit[0].length }] : [],
	)
	const first = Math.min(...ranges.map(({ start }) => start))
	const last = Math.max(...ranges.map(({ end }) => end))
	if (last <= limit) return `${text.slice(0, limit)}…`
	const around = (start: number, end: number, width: number) => {
		const from = Math.min(
			text.length - width,
			Math.max(0, start - Math.max(0, Math.floor((width - (end - start)) / 2))),
		)
		const to = from + width
		return { from, to }
	}
	const windows =
		last - first <= limit
			? [around(first, last, limit)]
			: ranges
					.slice(0, Math.floor(limit / 2))
					.map(({ start, end }, _, selected) =>
						around(start, end, Math.floor(limit / selected.length) - 1),
					)
					.sort((a, b) => a.from - b.from)
	const merged: typeof windows = []
	for (const window of windows) {
		const previous = merged.at(-1)
		if (previous && window.from <= previous.to)
			previous.to = Math.max(previous.to, window.to)
		else merged.push(window)
	}
	return [
		merged[0].from > 0 ? '…' : '',
		merged.map(({ from, to }) => text.slice(from, to)).join('…'),
		merged.at(-1)?.to === text.length ? '' : '…',
	].join('')
}

function reminder(text: string): AgentMessage {
	return {
		role: 'user',
		content: `<system-reminder>${text}</system-reminder>`,
		timestamp: Date.now(),
	}
}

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

export class ChatService {
	private readonly store: ChatStore
	private readonly attachments: ChatAttachments
	private readonly models: ChatModels
	private readonly active = new Map<string, Active>()
	private readonly resolving = new Map<
		string,
		{ sessionId: string | null; task: Promise<Resolution> }
	>()
	private readonly jobs = new Map<Promise<void>, AbortController>()
	private readonly readyJobs = new Set<string>()
	private closing = false
	private readonly reads: AgentTool[]

	constructor(private readonly options: ChatOptions) {
		this.store = new ChatStore(options.database, options.workId)
		this.attachments = new ChatAttachments(options.cacheDir)
		this.models = new ChatModels(options.replay)
		this.reads = options.readTools ?? []
		new AgentRunJournal(options.database).interruptRunning(
			options.workId,
			'chat',
			mainPromptAsset.ref.id,
			{ excludeRunIds: liveAgentRunIds() },
		)
		for (const { sessionId } of this.store.list()) this.resume(sessionId)
		this.restoreJobs()
	}

	list() {
		return { sessions: this.store.list() }
	}

	create(title = '新会话') {
		return this.get(this.store.create(title).sessionId)
	}

	get(sessionId: string, selection?: string): Snapshot {
		const session = this.store.session(sessionId)
		const rows = this.store.entries(sessionId)
		const headId = selection ?? headOf(rows)
		const parents = new Set(
			rows.filter((row) => row.kind === 'message').map((row) => row.parentId),
		)
		if (selection) lineage(rows, selection)
		const run = this.active.get(sessionId)
		return {
			session,
			headId,
			headIds: rows
				.filter((row) => row.kind === 'message' && !parents.has(row.id))
				.map((row) => row.id),
			entries: rows.map((row) =>
				row.id === run?.message.id
					? this.display(run)
					: this.store.project(row),
			),
			status: run?.message.id === headId ? 'streaming' : 'idle',
		}
	}

	rename(sessionId: string, title: string) {
		return this.store.rename(sessionId, title)
	}

	async delete(sessionId: string) {
		this.store.session(sessionId)
		this.requireIdle(sessionId)
		const attachments = this.store.attachments(sessionId)
		this.store.delete(sessionId)
		this.readyJobs.delete(sessionId)
		await Promise.allSettled(
			attachments.map((attachment) => this.attachments.remove(attachment)),
		)
		return { deleted: true }
	}

	async attach(input: CommandInput<'chat.attach'>, signal: AbortSignal) {
		this.store.session(input.sessionId)
		const attachment = await this.attachments.create(input)
		try {
			signal.throwIfAborted()
			this.store.session(input.sessionId)
			this.store.attach(input.sessionId, attachment)
			return attachment
		} catch (error) {
			await this.attachments.remove(attachment)
			throw error
		}
	}

	send(input: CommandInput<'chat.send'>, signal: AbortSignal) {
		signal.throwIfAborted()
		const { sessionId, expectedHeadId, parentId, position, content } = input
		this.store.session(sessionId)
		this.requireIdle(sessionId)
		const rows = this.store.entries(sessionId)
		const path = lineage(rows, parentId)
		if (path.at(-1)?.data.role === 'user')
			throw chatError('invalid_config', '新消息须接在助手消息或会话起点之后')
		const attachments = new Map(
			this.store
				.attachments(sessionId)
				.map((attachment) => [attachment.id, attachment]),
		)
		const parts: Part[] = content.text
			? [{ type: 'text', text: content.text }]
			: []
		for (const id of content.attachmentIds) {
			const attachment = attachments.get(id)
			if (!attachment) throw chatError('not_found', '会话附件不存在')
			parts.push({ type: 'image', attachment })
		}
		const at = Date.now()
		const userId = randomUUID()
		const message: ChatMessage = {
			id: randomUUID(),
			parentId: userId,
			at: new Date(at).toISOString(),
			kind: 'message',
			role: 'assistant',
			parts: [],
		}
		this.store.start(
			sessionId,
			{
				id: userId,
				parentId,
				at,
				kind: 'message',
				data: { role: 'user', parts, position },
			},
			message,
			expectedHeadId,
		)
		this.launch(sessionId, message, [], parentId, position, { parts, at })
		return { headId: message.id }
	}

	private busy(sessionId: string) {
		return (
			this.closing ||
			this.active.has(sessionId) ||
			[...this.resolving.values()].some((run) => run.sessionId === sessionId)
		)
	}

	private requireIdle(sessionId: string) {
		if (this.busy(sessionId))
			throw chatError('stale_revision', '会话正在处理，请等待当前请求结束')
	}

	stop(sessionId: string, headId: string) {
		this.store.session(sessionId)
		const run = this.active.get(sessionId)
		if (!run || run.message.id !== headId || run.controller.signal.aborted)
			return { stopped: false }
		run.controller.abort()
		return { stopped: true }
	}

	async close() {
		this.closing = true
		for (const run of this.active.values()) run.controller.abort()
		await Promise.allSettled(
			[...this.resolving.values()].map((run) => run.task),
		)
		for (const controller of this.jobs.values()) controller.abort()
		await Promise.allSettled([
			...[...this.active.values()].map((run) => run.task),
			...this.jobs.keys(),
		])
	}

	proposal(proposalId: string) {
		return this.store.proposal(proposalId).proposal
	}

	async resolve(
		input: CommandInput<'proposal.resolve'>,
		signal: AbortSignal,
	): Promise<Resolution> {
		const { proposalId, decision } = input
		const { proposal, rewrite } = this.store.proposal(proposalId)
		if (proposal.status !== 'pending') {
			if (
				proposal.status === 'approved' &&
				proposal.sessionId &&
				!signal.aborted &&
				!this.resolving.has(proposalId)
			)
				this.resume(proposal.sessionId, proposal.id)
			return { status: 'resolved', proposal, ...(rewrite ? { rewrite } : {}) }
		}
		if (this.closing || this.resolving.has(proposalId))
			throw chatError('stale_revision', '提议正在处理')
		signal.throwIfAborted()
		const task = Promise.resolve().then(() =>
			this.resolvePending(proposal, decision, signal),
		)
		this.resolving.set(proposalId, { sessionId: proposal.sessionId, task })
		try {
			return await task
		} finally {
			this.resolving.delete(proposalId)
			if (proposal.sessionId) this.injectJobResult(proposal.sessionId)
		}
	}

	private async resolvePending(
		proposal: Proposal,
		decision: CommandInput<'proposal.resolve'>['decision'],
		signal: AbortSignal,
	): Promise<Resolution> {
		signal.throwIfAborted()
		let resolved: ReturnType<ChatStore['resolve']>
		if (decision.kind === 'approve') {
			if (!this.options.proposals)
				throw chatError('invalid_config', '提议执行器未配置')
			const result = await this.options.proposals.applyIfCurrent(
				proposal,
				signal,
				(db, rewrite) => approvePending(db, proposal, rewrite),
			)
			if (result.status === 'stale') {
				const current = this.store.proposal(proposal.id)
				return current.proposal.status === 'pending'
					? { status: 'stale', proposal }
					: {
							status: 'resolved',
							proposal: current.proposal,
							...(current.rewrite ? { rewrite: current.rewrite } : {}),
						}
			}
			if (result.status === 'restricted') return { ...result, proposal }
			resolved = this.store.resolve(
				proposal,
				'approved',
				undefined,
				result.rewrite,
				proposal.sessionId && result.job
					? { jobId: result.job.jobId }
					: undefined,
			)
			const { sessionId } = resolved.proposal
			const job = result.job
			if (sessionId && job)
				this.trackJob(sessionId, proposal.id, (signal) => job.watch(signal))
		} else {
			resolved = this.store.resolve(proposal, 'rejected', decision.reason)
		}
		if (proposal.sessionId) this.resume(proposal.sessionId, proposal.id)
		return {
			status: 'resolved',
			proposal: resolved.proposal,
			...(resolved.rewrite ? { rewrite: resolved.rewrite } : {}),
		}
	}

	private restoreJobs() {
		for (const job of this.store.jobs()) {
			if (job.outcome) {
				this.readyJobs.add(job.sessionId)
				continue
			}
			const { proposal } = this.store.proposal(job.proposalId)
			this.trackJob(
				job.sessionId,
				job.proposalId,
				async (signal) =>
					(await this.options.proposals?.recoverJob?.(
						proposal,
						job.startedAt,
						signal,
					)) ?? { status: 'cancelled', summary: '工作流因创作端重启而中断' },
			)
		}
		for (const sessionId of this.readyJobs) this.injectJobResult(sessionId)
	}

	private trackJob(
		sessionId: string,
		proposalId: string,
		watch: (signal: AbortSignal) => Promise<JobOutcome>,
	) {
		const controller = new AbortController()
		const task = (async () => {
			let outcome: JobOutcome
			try {
				outcome = await watch(controller.signal)
			} catch (error) {
				if (controller.signal.aborted) return
				outcome = {
					status: 'failed',
					summary: `工作流出错：${error instanceof Error ? error.message : String(error)}`,
				}
			}
			try {
				if (this.store.finishJob(proposalId, outcome)) {
					this.readyJobs.add(sessionId)
					this.injectJobResult(sessionId)
				}
			} catch (error) {
				this.options.onError?.(error)
			}
		})()
		this.jobs.set(task, controller)
		void task.finally(() => this.jobs.delete(task))
	}

	private injectJobResult(sessionId: string) {
		if (!this.readyJobs.has(sessionId) || this.busy(sessionId)) return
		try {
			const result = this.store.startJobResult(sessionId)
			if (result === undefined) this.readyJobs.delete(sessionId)
			if (result) {
				const { message, parentId, parts, at } = result
				this.launch(sessionId, message, [], parentId, undefined, { parts, at })
			}
		} catch (error) {
			if (
				error &&
				typeof error === 'object' &&
				'code' in error &&
				error.code === 'not_found'
			)
				this.readyJobs.delete(sessionId)
			else this.options.onError?.(error)
		}
	}

	private resume(sessionId: string, proposalId?: string) {
		if (this.closing || this.active.has(sessionId)) return
		const rows = this.store.entries(sessionId)
		for (const last of rows.toReversed()) {
			if (
				last.kind !== 'message' ||
				last.data.status !== undefined ||
				last.data.turn?.at(-1)?.role !== 'toolResult' ||
				!last.data.parts.some(
					(part) =>
						part.type === 'proposal' &&
						(proposalId === undefined || part.proposal.id === proposalId),
				) ||
				rows.some((row) => row.kind === 'message' && row.parentId === last.id)
			)
				continue
			const message = this.store.project(last)
			if (message.kind !== 'message') continue
			const cards = message.parts.flatMap((part) =>
				part.type === 'proposal' ? [part.proposal] : [],
			)
			if (cards.some((card) => card.status === 'pending')) continue
			const user = rows.find(
				(row) => row.kind === 'message' && row.id === last.parentId,
			)
			if (user?.kind !== 'message') continue
			this.launch(
				sessionId,
				message,
				last.data.turn,
				last.id,
				user.data.position,
			)
			return
		}
	}

	private display(run: Active): ChatMessage {
		return {
			...run.message,
			parts: this.store.hydrate([...run.message.parts, ...run.preview], true),
		}
	}

	private emit(sessionId: string, run: Active, status: Status, title?: string) {
		this.options.emit({
			type: 'chat.message',
			payload: {
				workId: this.options.workId,
				sessionId,
				headId: run.message.id,
				message: this.display(run),
				status,
				...(title ? { title } : {}),
			},
		})
	}

	private launch(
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
		this.active.set(sessionId, run)
		run.task = withAgentWorkflow(
			() => this.generate(sessionId, run, historyHead, position, user),
			message.id,
		)
	}

	/** recall_history: the originals stay in the database across compaction (spec §4.8). */
	private recallTool(sessionId: string): AgentTool {
		const store = this.store
		return {
			name: 'recall_history',
			label: 'recall_history',
			description:
				'Search the full original record of this conversation, including parts compacted away. Use when the creator refers to something earlier that is no longer in context, or when you need exact wording of an earlier exchange. Do not use for content that is still visible in the conversation. Parameters: query (required) — keywords to match; the result is the matching messages with their neighbours.',
			parameters: {
				type: 'object',
				properties: {
					query: { type: 'string', description: 'Keywords to search for' },
				},
				required: ['query'],
				additionalProperties: false,
			},
			async execute(_id, args) {
				const query = String((args as { query?: unknown }).query ?? '').trim()
				if (!query)
					return {
						content: [
							{
								type: 'text' as const,
								text: 'Provide a nonempty query: the keywords you remember from the earlier exchange.',
							},
						],
						details: undefined,
						isError: true,
					}
				const rows = store.entries(sessionId)
				const terms = [...new Set(query.split(/\s+/))].map(
					(term) =>
						new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu'),
				)
				const hits: string[] = []
				for (const row of rows) {
					if (row.kind !== 'message') continue
					const text = row.data.parts
						.flatMap((part) => {
							if (part.type === 'text' || part.type === 'reasoning')
								return [part.text]
							if (part.type === 'tool')
								return [part.name, part.input, part.result ?? '']
							if (part.type === 'proposal')
								return [
									part.proposal.prompt,
									JSON.stringify(part.proposal.payload),
								]
							if (part.type === 'subtask') return [part.label]
							return []
						})
						.join('\n')
					if (!text.trim()) continue
					const excerpt = recallExcerpt(text, terms)
					if (excerpt !== undefined) {
						const when = new Date(row.at).toISOString()
						hits.push(`[${when}] ${row.data.role}: ${excerpt}`)
					}
				}
				if (!hits.length)
					return {
						content: [
							{
								type: 'text' as const,
								text: `No earlier messages match "${query}". Try fewer or different keywords; matching requires every word to appear in the same message.`,
							},
						],
						details: undefined,
					}
				const shown = hits.slice(-8)
				return {
					content: [
						{
							type: 'text' as const,
							text: `${hits.length} message(s) match${hits.length > shown.length ? `; showing the newest ${shown.length}` : ''}:\n\n${shown.join('\n\n')}`,
						},
					],
					details: undefined,
				}
			},
		}
	}

	private async generate(
		sessionId: string,
		run: Active,
		historyHead: string | null,
		position: Position,
		user?: { parts: Part[]; at: number },
	) {
		const signal = run.controller.signal
		let status: Status = 'done'
		let parked = false
		let retitled: string | undefined
		let requests = 0
		let requestTurns = 0
		let recorder: AgentRunRecorder | undefined
		try {
			const connection = await this.options.mainModel()
			const prompt =
				user && (await userMessage(this.attachments, user.parts, user.at))
			const history = await conversation(
				this.store,
				this.attachments,
				sessionId,
				historyHead,
			)
			const model = buildTextModel(connection)
			const entries = this.store.entries(sessionId)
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
				: `chat-main:${sessionId}:${turnOrdinal}:resume:${this.resumeCount(sessionId, turnOrdinal) + 1}`
			recorder = startAgentRun({
				prompt: mainPromptAsset.ref,
				role: 'main',
				scope: {
					workId: this.options.workId,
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
				db: this.options.database,
			})
			const children = this.options.children ?? {}
			const spawnRoles = subagentRoles.filter((role) => children[role])
			const taskBudget = createTaskBudget(this.options.taskBudget)
			const budgetedFetch = taskBudget.wrapFetch(this.models.transportFetch)
			const subagentBudgetedFetch = taskBudget.wrapFetch(
				this.models.transportFetch,
				{ reserveRequests: 1 },
			)
			const runFetch = this.options.limiter
				? this.options.limiter.wrapFetch(budgetedFetch, {
						priority: 'interactive',
					})
				: budgetedFetch
			const subagentFetch = this.options.limiter
				? this.options.limiter.wrapFetch(subagentBudgetedFetch, {
						priority: 'interactive',
					})
				: subagentBudgetedFetch
			const subagentLimits = this.options.subagentLimits ?? {}
			const subagentQueue = pool(
				Math.max(
					1,
					Math.floor(
						subagentLimits.maxConcurrency ??
							defaultSubagentLimits.maxConcurrency,
					),
				),
			)
			const subagentRunCounter = { started: 0 }
			// Proposals made in the current run, keyed by tool call; the batch is
			// aggregated after the whole tool batch finishes (spec §4.7).
			const batchProposals = new Map<string, Proposal>()
			const organizerTools =
				typeof this.options.organizerTools === 'function'
					? this.options.organizerTools({ fetch: runFetch })
					: (this.options.organizerTools ?? [])
			const recallTool = this.recallTool(sessionId)
			const readOnlyTools = new Set(
				[...this.reads, recallTool].map(({ name }) => name),
			)
			const tools = [
				...this.reads,
				...organizerTools,
				recallTool,
				...(this.options.proposals
					? proposalTools(async (toolCallId, intent) => {
							const prepared = await this.options.proposals?.prepare(
								intent,
								signal,
							)
							signal.throwIfAborted()
							if (!prepared) throw new Error('未生成提议')
							// Only persist the card; no model-facing tool can execute a change.
							const proposal: Proposal = {
								...prepared,
								workId: this.options.workId,
								sessionId,
								id: randomUUID(),
								status: 'pending',
							}
							checkProposal(proposal, intent.kind)
							const message: ChatMessage = {
								...run.message,
								parts: [...run.message.parts, { type: 'proposal', proposal }],
							}
							this.store.recordProposal(proposal, toolCallId, message, run.turn)
							run.message = message
							batchProposals.set(toolCallId, proposal)
							this.emit(sessionId, run, 'streaming')
							return proposal
						})
					: []),
				...spawnTool(
					spawnRoles,
					(toolCallId, dispatch, index, taskSignal) =>
						this.delegate(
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
										this.store,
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
						measuredAfter: number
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
						pendingProposalIds: this.trackedProposalIds(history, run),
					})
				}
				const cut = compactionCut(
					groups,
					compaction ? 0 : history.groups.length,
				)
				if (!cut) return undefined
				const tailStart = cut.retainedMessage
					? messages.indexOf(cut.retainedMessage)
					: groupStarts[cut.retainedGroupIndex]
				if (
					tailStart === undefined ||
					tailStart <= (compaction?.tailStart ?? 0)
				)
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
					measuredAfter: messages.length,
				}
			}

			const runCompaction = async ({
				cut,
				older,
				tailStart,
				userIndex,
				measuredAfter,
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
				const summary = await this.models.summarize(
					(await this.options.summaryModel?.()) ?? connection,
					compressed,
					signal,
					this.options.workId,
					sessionId,
					this.options.database,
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
				this.store.compact(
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
					...proposalUpdates(this.store, pendingCards),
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
					measuredAfter,
				}
				recorder?.recordCompact('summary')
			}

			const transformContext = async (messages: AgentMessage[]) => {
				let next = stubOldToolResults(messages, model, {
					readOnlyTools,
					recallTool: recallTool.name,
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
				const estimate = compaction
					? (() => {
							// Usage from before the latest cut measured a different prefix.
							const measured = estimateContextTokens(
								next.slice(compaction.measuredAfter) as Message[],
							)
							return measured.usageTokens
								? measured.tokens
								: (withSummary() as Message[]).reduce(
										(total, message) => total + estimateMessageTokens(message),
										0,
									)
						})()
					: estimateContextTokens(next as Message[]).tokens
				if (estimate > threshold && estimate > compactionRetryAbove) {
					const plan = planCompaction(messages)
					if (plan) {
						const previous = compaction
						try {
							await runCompaction(plan)
						} catch (error) {
							if (!signal.aborted) this.options.onError?.(error)
						}
						compactionRetryAbove = compaction === previous ? estimate + 1024 : 0
					}
				}
				next = withSummary()
				// Dynamic work-state rides last on every request; it never enters
				// the stored transcript, so the stable prefix is unaffected.
				const remaining = Math.max(mainBudget.turns - requests, 0)
				const pending = livePendingProposals(
					this.store,
					this.trackedProposalIds(history, run),
				).map((id) => {
					const card = this.store.proposal(id).proposal
					return { id, prompt: card.prompt }
				})
				const state = workStateMessage(
					workStateBlock(position, pending, remaining, mainBudget.turns),
				)
				return [...next, state]
			}

			// --- turn budget state machine (spec §4.7) ---
			// Requests count provider replies. At softAt a one-time reminder is
			// injected before the next request; at the cap the tools are stripped
			// and one final tool-less wrap-up reply is forced, then the run ends.
			let reminded = false
			let forcedWrapUp = false

			this.emit(sessionId, run, 'streaming')
			await this.models.run(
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
						if (
							turned.stopReason === 'error' ||
							turned.stopReason === 'aborted'
						)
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
				(event) => {
					if (
						event.type === 'message_update' &&
						event.message.role === 'assistant'
					) {
						run.preview = assistantParts(event.message)
						this.emit(sessionId, run, 'streaming')
					} else if (event.type === 'tool_execution_start') {
						recorder?.recordToolCall(
							event.toolName,
							event.args,
							event.toolCallId,
						)
					} else if (event.type === 'tool_execution_end') {
						recorder?.recordToolResult(
							event.toolName,
							event.isError,
							event.durationMs,
							event.toolCallId,
							typeof event.result?.details?.evidenceId === 'string'
								? event.result.details.evidenceId
								: undefined,
						)
					} else if (
						event.type === 'message_end' &&
						event.message.role === 'assistant'
					) {
						recorder?.recordRequest(event.message, ++requestTurns)
						const interrupted =
							event.message.stopReason === 'aborted' ||
							event.message.stopReason === 'error'
						const parts =
							interrupted && !event.message.content.length
								? run.preview
								: assistantParts(event.message)
						run.message.parts.push(...parts)
						if (interrupted) {
							const content = parts.flatMap((part) =>
								part.type === 'text' && part.text.trim() ? [part] : [],
							)
							if (content.length) run.turn.push({ ...event.message, content })
						}
						run.preview = []
					} else if (
						event.type === 'turn_end' &&
						event.message.role === 'assistant'
					) {
						if (
							event.message.stopReason !== 'error' &&
							event.message.stopReason !== 'aborted'
						)
							run.turn.push(event.message, ...event.toolResults)
						for (const result of event.toolResults) {
							const part = run.message.parts.findLast(
								(part) => part.type === 'tool' && part.id === result.toolCallId,
							)
							if (part?.type === 'tool')
								part.result = contentText(result.content)
						}
						this.store.save(sessionId, run.message, run.turn)
						this.emit(sessionId, run, 'streaming')
					}
				},
				recorder,
				runFetch,
				this.options.runPolicy,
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
				this.options.titleModel
			)
				retitled = await this.retitle(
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
			const reason = classified.cancelled
				? 'cancelled'
				: classified.timedOut
					? 'timed_out'
					: classified.message
			if (!classified.cancelled) {
				this.options.onError?.(error)
				recorder?.recordError(reason)
			}
			recorder?.finalize('interrupted', { reason })
		} finally {
			recorder?.finalize('interrupted', {
				reason: status === 'cancelled' ? 'cancelled' : 'interrupted',
			})
			if (run.preview.length) run.message.parts.push(...run.preview)
			run.preview = []
			if (status === 'cancelled' || status === 'failed')
				run.message.status = status
			else delete run.message.status
			this.store.save(sessionId, run.message, run.turn)
			this.active.delete(sessionId)
			this.emit(sessionId, run, status, retitled)
			// A creator can resolve the card while the provider's last tool turn settles.
			if (parked && status === 'done') {
				const card = run.message.parts.findLast(
					(part) => part.type === 'proposal',
				)
				if (card?.type === 'proposal') this.resume(sessionId, card.proposal.id)
			}
			this.injectJobResult(sessionId)
		}
	}

	private resumeCount(sessionId: string, turnOrdinal: number): number {
		const row = this.options.database
			.prepare(
				`SELECT COUNT(*) AS count FROM agent_run
				 WHERE work_id = ? AND scope_key LIKE ?`,
			)
			.get(
				this.options.workId,
				`chat-main:${sessionId}:${turnOrdinal}:resume:%`,
			) as { count: number } | undefined
		return typeof row?.count === 'number' ? row.count : 0
	}

	/** All proposal ids the current context still depends on: summary-tracked plus this run's. */
	private trackedProposalIds(history: Conversation, run: Active): string[] {
		const ids = new Set<string>(history.summary?.pendingProposalIds ?? [])
		for (const group of history.groups)
			for (const id of group.pendingProposalIds) ids.add(id)
		for (const part of run.message.parts)
			if (part.type === 'proposal' && part.proposal.status === 'pending')
				ids.add(part.proposal.id)
		return [...ids]
	}

	/**
	 * Name an untitled session after its first exchange. The fast-model run is
	 * one-shot and side-effect free except for the rename; failures only mean the
	 * session keeps its placeholder title, so they are logged, never thrown.
	 */
	private async retitle(
		sessionId: string,
		user: { parts: Part[]; at: number },
		assistant: ChatMessage,
		signal: AbortSignal,
		fetchOverride?: typeof globalThis.fetch,
	): Promise<string | undefined> {
		try {
			if (this.store.session(sessionId).title !== '新会话') return undefined
			const userText = user.parts
				.flatMap((part) => (part.type === 'text' ? [part.text] : []))
				.join('\n')
				.trim()
			if (!userText) return undefined
			const assistantText = assistant.parts
				.flatMap((part) => (part.type === 'text' ? [part.text] : []))
				.join('\n')
				.trim()
			if (!this.options.titleModel) return undefined
			const titleFetch =
				fetchOverride ??
				(this.options.limiter
					? this.options.limiter.wrapFetch(this.models.transportFetch, {
							priority: 'background',
						})
					: this.models.transportFetch)
			const title = await generateSessionTitle(
				await this.options.titleModel(),
				{
					language: this.options.language ?? 'zh-CN',
					exchange: `creator: ${userText}\nassistant: ${assistantText || '(no reply yet)'}`,
				},
				{
					workId: this.options.workId,
					sessionId,
					signal,
					db: this.options.database,
					// Titles ride the shared chat budget, provider limiter, and replay transport.
					fetch: titleFetch,
				},
			)
			if (!title) return undefined
			signal.throwIfAborted()
			// The creator may have renamed the session by hand while the run
			// streamed; a manual rename always wins over the generated title.
			if (this.store.session(sessionId).title !== '新会话') return undefined
			this.store.rename(sessionId, title)
			return title
		} catch (error) {
			if (!signal.aborted) this.options.onError?.(error)
			return undefined
		}
	}

	/**
	 * Run one specialist delegation (spec §4.7): the specialist investigates on
	 * the agent kernel with the shared read-only tools and submits structured
	 * Findings through its finish tool. Only the findings travel back into the
	 * controller's context as tool-result data — the specialist's conversation
	 * never does, so no output escaping is needed.
	 */
	private async delegate(
		sessionId: string,
		run: Active,
		id: string,
		dispatch: SubagentDispatch,
		index: number,
		parentRunId?: string,
		taskSignal?: AbortSignal,
		fetchOverride?: typeof globalThis.fetch,
	) {
		const model = this.options.children?.[dispatch.role]
		if (!model) throw new Error('子任务角色未配置')
		const signal = taskSignal ?? run.controller.signal
		const part: Extract<Part, { type: 'subtask' }> = {
			type: 'subtask',
			id: index === 0 ? id : `${id}:${index}`,
			label: dispatch.task.replace(/\s+/g, ' ').trim() || dispatch.role,
			role: dispatch.role,
			status: 'running',
		}
		run.message.parts.push(part)
		this.emit(sessionId, run, 'streaming')
		try {
			const outcome = await runSubagent(await model(), this.reads, dispatch, {
				workId: this.options.workId,
				language: this.options.language ?? 'zh-CN',
				signal,
				fetch: fetchOverride ?? this.models.transportFetch,
				db: this.options.database,
				...(parentRunId !== undefined ? { parentRunId } : {}),
				...(this.options.subagentPolicy !== undefined
					? { policy: this.options.subagentPolicy }
					: {}),
			})
			part.status = outcome.status
			return outcome
		} catch (error) {
			part.status =
				error instanceof AgentRunError && error.kind === 'timed_out'
					? 'timed_out'
					: run.controller.signal.aborted
						? 'cancelled'
						: 'failed'
			throw error
		} finally {
			this.emit(sessionId, run, 'streaming')
		}
	}
}
