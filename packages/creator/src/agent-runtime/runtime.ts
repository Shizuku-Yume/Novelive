import { randomUUID } from 'node:crypto'
import {
	Agent,
	type AgentMessage,
	type AgentTool,
	type FinishTurn,
	type StreamFn,
	type ThinkingLevel,
} from '@earendil-works/pi-agent-core'
import type {
	AssistantMessage,
	CacheRetention,
	ImageContent,
	TextContent,
	Usage,
} from '@earendil-works/pi-ai'
import type { InputRef } from '../contract/refs'
import { runningAction } from '../domain/board'
import {
	type ActiveModelRequest,
	currentProductionExecutionId,
	ExecutionStore,
	startModelRequest,
	terminalPaintInputs,
} from '../domain/execution'
import {
	type ApproveProposalResult,
	CREW_ROLES,
	type CrewRole,
	type DomainProject,
	type MessageFocus,
	type ProposalRecord,
	type RejectProposalResult,
	type SessionRecord,
} from '../domain/project'
import { assertParentSession, isChildSession } from '../domain/sessions'
import type { BoundTextModel } from '../models'
import { beginCrewUsage, usageConnections } from '../usage'
import { childRunner } from './children'
import {
	continuationExecutionIds,
	loadContinuationTranscript,
} from './continuation-transcript'
import { createCoreStreamFn, sumUsage } from './core-runner'
import {
	AgentRuntimeError,
	classifyLengthLimit,
	classifyRuntimeError,
} from './errors'
import { createRoleContextTransform } from './hooks'
import {
	type LiveSessionEntry,
	LiveSessionRegistry,
	type ModelSwapTarget,
	type RunRoleSessionResult,
} from './live'
import {
	type CrewTool,
	presentCrewToolCall,
	presentRuntimeErrorCard,
	reportModelInput,
	sanitizeUserFacingError,
	toPiAgentTool,
	type UiCard,
} from './presentation'
import { approvePendingProposal, rejectPendingProposal } from './proposals'
import { bindQueuedInput, queuedInputId, replyCitations } from './session'
import {
	canReuseSessionStep,
	loadSessionMessages,
	persistAgentMessage,
	persistUiCard,
	pipelineInputs,
	type RecoveredSessionInfo,
	recoverInterruptedSession,
	recoverInterruptedSessions,
} from './session-store'
import {
	getStreamStallError,
	type StallGuardOptions,
	watchToolLoops,
} from './stall-guard'
import {
	CrewStreamBus,
	createEmptyRoleSummaries,
	type RoleSummarySnapshot,
	type RoleSummaryStatus,
} from './stream-bus'

import { recoverTextStream } from './text-recovery'

interface SessionCheckpoint {
	status: 'idle' | 'done' | 'error'
	progress: Record<string, unknown>
	inputHash: string | null
}

export interface RunRoleSessionOptions {
	initialMessages?: AgentMessage[]
	replayFirst?: AgentMessage
	pendingInput?: Awaited<
		ReturnType<typeof loadContinuationTranscript>
	>['pending']
	taskId?: string
	injectMessages?: (messages: AgentMessage[]) => AgentMessage[]
	checkpoint?: (
		session: SessionRecord,
		message?: AssistantMessage,
	) => SessionCheckpoint | Promise<SessionCheckpoint>
	sessionId: string
	executionId?: string
	resumeExecutionId?: string
	/** 中断前已交齐，接续执行只需结算，不再请求模型。 */
	completeOnResume?: boolean
	onStarted?: () => void
	inputRef?: InputRef
	model: BoundTextModel
	resolveNextModel?: () => Promise<ModelSwapTarget>
	refreshRole?: () => Promise<
		{ systemPrompt: string; tools: readonly CrewTool[] } | undefined
	>
	systemPrompt: string
	tools: readonly CrewTool[]
	prompt?:
		| string
		| {
				text: string
				focus?: MessageFocus | null
				images?: ImageContent[]
				/** 创作者可读的中文摘要；合约下发的展示文本，与发给模型的 text 分开。 */
				displaySummary?: string
		  }
	thinkingLevel?: ThinkingLevel
	apiKey?: string
	streamFn?: StreamFn
	fetch?: typeof globalThis.fetch
	cacheRetention?: CacheRetention
	headers?: Record<string, string | null>
	samplingParams?: Record<string, unknown>
	stallGuard?: StallGuardOptions | false
	chapterId?: string
	contextWindowTokens?: number
	summarizeOlderMessages?: (
		olderMessages: AgentMessage[],
		signal?: AbortSignal,
	) => Promise<string>
	finishTurn?: FinishTurn
	inputHash?: string
	signal?: AbortSignal
}

function createEmptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0,
		},
	}
}

function buildUserMessageFromInput(
	input:
		| string
		| { text: string; focus?: MessageFocus | null; images?: ImageContent[] },
): { message: AgentMessage; focus: MessageFocus | null } {
	if (typeof input === 'string') {
		return {
			message: {
				role: 'user',
				content: [{ type: 'text', text: input }],
				timestamp: Date.now(),
			},
			focus: null,
		}
	}
	const content: (TextContent | ImageContent)[] = [
		{ type: 'text', text: input.text },
		...(input.images ?? []),
	]
	return {
		message: {
			role: 'user',
			content,
			timestamp: Date.now(),
		},
		focus: input.focus ?? null,
	}
}

function terminalPaintResult(toolName: string, details: unknown) {
	if (toolName !== 'art_paint' || !details || typeof details !== 'object')
		return false
	const result = details as Record<string, unknown>
	return (
		result.requestUncertain === true ||
		result.retryExhausted === true ||
		result.localDeliveryPending === true ||
		result.desensitizationRequired === true
	)
}

function hasProposalDetails(result: unknown): boolean {
	if (!result || typeof result !== 'object' || !('details' in result)) {
		return false
	}
	const details = result.details
	if (!details || typeof details !== 'object' || !('proposalId' in details)) {
		return false
	}
	return typeof details.proposalId === 'string'
}

export class RoleSessionRuntime {
	readonly project: DomainProject
	readonly streamBus: CrewStreamBus
	readonly registry: LiveSessionRegistry
	private readonly defaultStallGuard?: StallGuardOptions

	constructor(options: {
		project: DomainProject
		streamBus?: CrewStreamBus
		registry?: LiveSessionRegistry
		defaultStallGuard?: StallGuardOptions
	}) {
		this.project = options.project
		this.streamBus = options.streamBus ?? new CrewStreamBus()
		this.registry = options.registry ?? new LiveSessionRegistry()
		this.defaultStallGuard = options.defaultStallGuard
	}

	async recoverOnStartup(workId: string): Promise<RecoveredSessionInfo[]> {
		const recovered = await recoverInterruptedSessions(this.project, workId)
		this.publishWorkRoleSummary(workId)
		return recovered
	}

	publishWorkRoleSummary(workId: string): void {
		this.streamBus.publishRoleSummary(workId, this.readRoleSummaries(workId))
	}

	readRoleSummaries(workId: string) {
		const db = this.project.database
		const liveActive = this.registry.listActive(workId)
		const roles = createEmptyRoleSummaries()
		const pending = db
			.prepare(`SELECT s.role, count(*) n FROM proposal p JOIN session s USING(session_id)
				WHERE p.work_id=? AND p.status='pending' AND s.session_id NOT GLOB 'child:*'
				GROUP BY s.role`)
			.all(workId)
		for (const row of pending)
			roles[row.role as CrewRole].pendingConfirmCount = Number(row.n)

		// 每次试写都会新建会话。只有同章、同一份输入的后续交付才解决旧错误；
		// 选场、原文、预设等差异已经包含在编剧的 semanticKey 中。
		const rows = db
			.prepare(`SELECT role,status,session_id AS sessionId,anchor_id AS anchorId,updated_at AS updatedAt,
				CASE WHEN status='error' AND role='writer' AND origin='user' AND anchor_kind='chapter'
					AND anchor_id GLOB 'preview:*:*' AND steered=0
					AND json_extract(progress_json,'$.phase') IN ('preparing','writing')
					AND NOT EXISTS (SELECT 1 FROM session_entry e WHERE e.entry_id=s.last_entry_id
						AND e.task_id IS NOT json_extract(s.progress_json,'$.taskId'))
					AND NOT EXISTS (SELECT 1 FROM crew_item i WHERE i.work_id=s.work_id
						AND i.status IN ('open','in_progress') AND i.session_id=s.session_id)
					THEN json_extract(progress_json,'$.semanticKey') END AS previewKey
				FROM session s WHERE work_id=? AND session_id NOT GLOB 'child:*'
					AND status NOT IN ('idle','done')
				ORDER BY updated_at DESC,rowid DESC`)
			.all(workId) as {
			role: CrewRole
			status: SessionRecord['status']
			sessionId: string
			anchorId: string
			updatedAt: number
			previewKey: string | null
		}[]
		const scope = (anchor: string, key: string) =>
			anchor.slice(0, anchor.lastIndexOf(':') + 1) + key
		// 追问会改变会话的尾条、状态和更新时间，但不会改变原试写的交付时刻。
		let sessions = rows
		if (rows.some((row) => row.previewKey)) {
			const delivered = new Map<string, number>()
			const previews = db
				.prepare(`SELECT s.anchor_id, json_extract(s.progress_json,'$.semanticKey') AS input,
					max(t.finished_at) AS finished FROM session s JOIN task_execution t
					ON t.session_id=s.session_id AND t.task_id=json_extract(s.progress_json,'$.taskId')
					WHERE s.work_id=? AND s.role='writer' AND s.origin='user' AND s.anchor_kind='chapter'
					AND s.anchor_id GLOB 'preview:*:*' AND s.session_id NOT GLOB 'child:*'
					AND json_extract(s.progress_json,'$.phase')='preview' AND t.status='delivered'
					GROUP BY s.session_id`)
				.all(workId)
			for (const preview of previews) {
				const key = scope(String(preview.anchor_id), String(preview.input))
				delivered.set(
					key,
					Math.max(delivered.get(key) ?? 0, Number(preview.finished)),
				)
			}
			sessions = rows.filter((row) => {
				if (!row.previewKey) return true
				const finished = delivered.get(scope(row.anchorId, row.previewKey))
				return finished === undefined || finished <= row.updatedAt
			})
		}
		for (const role of CREW_ROLES) {
			const roleSessions = sessions.filter((s) => s.role === role)
			const liveForRole = liveActive.filter(
				(e) => e.role === role && !isChildSession(e.sessionId),
			)
			const runningDb = roleSessions.filter((s) => s.status === 'running')
			const waitingDb = roleSessions.filter(
				(s) => s.status === 'waiting_confirm',
			)
			const error = roleSessions.find((s) => s.status === 'error')
			const interrupted = roleSessions.find((s) => s.status === 'interrupted')
			const { pendingConfirmCount } = roles[role]

			let status: RoleSummaryStatus = 'idle'
			let activeSessionId: string | null = null
			let activeCount = 0

			if (liveForRole.length > 0 || runningDb.length > 0) {
				status = 'running'
				activeSessionId = liveForRole[0]?.sessionId ?? runningDb[0].sessionId
				activeCount = Math.max(liveForRole.length, runningDb.length)
			} else if (pendingConfirmCount > 0 || waitingDb.length > 0) {
				status = 'waiting_confirm'
				activeSessionId = waitingDb[0]?.sessionId ?? null
				activeCount = waitingDb.length
			} else if (error) {
				status = 'error'
				activeSessionId = error.sessionId
			} else if (interrupted) {
				status = 'interrupted'
				activeSessionId = interrupted.sessionId
			}

			const snapshot: RoleSummarySnapshot = {
				role,
				status,
				activeSessionId,
				activeCount,
				pendingConfirmCount,
			}
			roles[role] = snapshot
		}

		return roles
	}

	async runSession(
		options: RunRoleSessionOptions,
	): Promise<RunRoleSessionResult> {
		assertParentSession(options.sessionId)
		return this.runSessionTurn(options)
	}

	private async runSessionTurn(
		options: RunRoleSessionOptions,
	): Promise<RunRoleSessionResult> {
		const existingSession = this.project.store.getSession(options.sessionId)
		if (!existingSession) {
			throw new AgentRuntimeError({
				code: 'invalid_state',
				title: '会话不存在',
				message: `未找到会话：${options.sessionId}`,
				suggestion: '请刷新作品状态或重新创建会话。',
				actions: ['none'],
				retryable: false,
			})
		}

		if (this.registry.isRunning(options.sessionId)) {
			throw new AgentRuntimeError({
				code: 'invalid_state',
				title: '会话正在执行中',
				message: `会话 ${options.sessionId} 已在运行中，请勿重复启动。`,
				suggestion: '可通过引导或等待当前轮次完成后再继续。',
				actions: ['none'],
				retryable: false,
			})
		}

		// Step-level input_hash reuse (pipeline or continuation without new prompt)
		if (
			options.inputHash !== undefined &&
			(options.prompt === undefined || existingSession.origin === 'pipeline') &&
			canReuseSessionStep(this.project, options.sessionId, options.inputHash)
		) {
			const reusedMessages = await loadSessionMessages(
				this.project,
				options.sessionId,
			)
			let lastAssistantMessage: AssistantMessage | undefined
			for (let i = reusedMessages.length - 1; i >= 0; i -= 1) {
				const msg = reusedMessages[i]
				if (msg.role === 'assistant') {
					lastAssistantMessage = msg
					break
				}
			}
			return {
				session: existingSession,
				messages: reusedMessages,
				lastAssistantMessage,
				usage: createEmptyUsage(),
				reused: true,
				stallNudges: 0,
			}
		}

		if (options.signal?.aborted) {
			throw new AgentRuntimeError({
				code: 'aborted',
				title: '会话已取消',
				message: '会话启动前已被取消。',
				suggestion: '如需继续，请重新发起执行。',
				actions: ['retry'],
				retryable: true,
			})
		}

		// Repair tool calls left open by a stop or process exit before resuming.
		if (
			existingSession.status === 'running' ||
			existingSession.status === 'interrupted'
		) {
			await recoverInterruptedSession(
				this.project,
				options.sessionId,
				undefined,
				options.signal,
			)
		}

		const paintOwner =
			existingSession.role === 'painter'
				? currentProductionExecutionId(this.project, existingSession.workId)
				: undefined
		const executions = new ExecutionStore(this.project)
		const resumeId = options.resumeExecutionId
		const previous = resumeId ? executions.get(resumeId) : undefined
		const priorPaint =
			paintOwner && executions.interruptedTurn(options.sessionId)
		const inputScope = resumeId
			? continuationExecutionIds(this.project, options.sessionId, resumeId)
			: paintOwner && priorPaint
				? terminalPaintInputs(this.project, priorPaint, paintOwner)
				: undefined
		const transcript =
			options.initialMessages === undefined
				? await loadContinuationTranscript(
						this.project,
						this.project.store.listSessionEntries(options.sessionId),
						inputScope,
						resumeId,
					)
				: undefined
		const historyMessages =
			options.initialMessages ?? transcript?.messages ?? []
		// 同锚点的单图委托共用会话。中断的助手消息已被移除，不能让未获回复的
		// 旧派单和新派单连在一起。只改本次送模历史，保留创作者插话和接续输入。
		if (
			paintOwner &&
			!resumeId &&
			options.prompt !== undefined &&
			transcript &&
			options.tools.some((tool) => tool.name === 'art_paint')
		) {
			for (let i = historyMessages.length - 1; i >= 0; i--) {
				if (
					pipelineInputs.has(historyMessages[i]) &&
					historyMessages[i + 1]?.role !== 'assistant'
				)
					historyMessages.splice(i, 1)
			}
		}
		const pendingInput = options.pendingInput ?? transcript?.pending ?? []
		const replayFirst = options.replayFirst ?? transcript?.replayFirst
		let deferPending = replayFirst !== undefined
		if (
			previous &&
			!options.completeOnResume &&
			options.prompt === undefined &&
			((options.initialMessages === undefined &&
				previous.interruptReason === 'aborted' &&
				!options.executionId) ||
				(historyMessages.at(-1)?.role === 'assistant' &&
					pendingInput.length === 0))
		) {
			throw new AgentRuntimeError({
				code: 'invalid_state',
				title: '没有待继续的会话消息',
				message: '当前会话没有可继续的输入。',
				suggestion: '请发送一条新消息。',
				actions: ['none'],
				retryable: false,
			})
		}

		if (options.signal?.aborted) {
			throw new AgentRuntimeError({
				code: 'aborted',
				title: '会话已取消',
				message: '会话启动前已被取消。',
				suggestion: '如需继续，请重新发起执行。',
				actions: ['retry'],
				retryable: true,
			})
		}

		const generation = this.registry.nextGeneration(options.sessionId)
		const execution = this.project.store.runInTransaction(() => {
			this.project.store.updateSessionStatus(options.sessionId, 'running')
			if (options.inputHash !== undefined)
				this.project.store.setSessionInputHash(
					options.sessionId,
					options.inputHash,
				)
			if (options.resumeExecutionId)
				return executions.resume(options.resumeExecutionId, options.executionId)
			if (options.executionId) return executions.start(options.executionId)
			const executionId = randomUUID()
			executions.create({
				executionId,
				taskId: options.taskId ?? randomUUID(),
				workId: existingSession.workId,
				sessionId: options.sessionId,
				inputRef: options.inputRef ?? {
					chapterId: options.chapterId,
					inputChapterRevision: options.chapterId
						? this.project.store.getChapter(
								existingSession.workId,
								options.chapterId,
							)?.revision
						: undefined,
					upstreamResultRefs: [],
				},
			})
			return executions.start(executionId)
		})
		this.publishWorkRoleSummary(existingSession.workId)

		const toolMap = new Map<string, CrewTool>()
		let parallelPaint: AgentTool | undefined
		const mapTool = (tool: CrewTool) => {
			toolMap.set(tool.name, tool)
			const mapped = toPiAgentTool(
				tool,
				tool.name === 'crew_delegate' && !isChildSession(options.sessionId)
					? childRunner(
							this.project,
							existingSession,
							abortController.signal,
							(child) =>
								this.runSessionTurn({
									...child,
									model: activeModel,
									apiKey: activeApiKey,
									thinkingLevel: agent.state.thinkingLevel,
									fetch: options.fetch,
									streamFn: options.streamFn,
									headers: options.headers,
									cacheRetention: options.cacheRetention,
									stallGuard: options.stallGuard,
									chapterId: options.chapterId,
								}),
						)
					: undefined,
			)
			if (tool.name === 'art_paint' && mapped.executionMode === 'parallel')
				parallelPaint = mapped
			return mapped
		}

		let activeApiKey = options.apiKey
		let activeModel = options.model
		const abortController = new AbortController()
		const stallGuardConfig =
			options.stallGuard === false
				? undefined
				: (options.stallGuard ?? this.defaultStallGuard)
		const loops =
			options.stallGuard === false
				? undefined
				: watchToolLoops(stallGuardConfig, {
						nudge: (text) => {
							stallNudges += 1
							agent.steer({
								role: 'user',
								content: [{ type: 'text', text }],
								timestamp: Date.now(),
							})
						},
						abort: (error) => {
							stallAbortError = error
							agent.abort()
						},
					})

		let stallNudges = 0
		let stallAbortError: AgentRuntimeError | undefined
		let lastAssistantMessage: AssistantMessage | undefined
		const usages: Usage[] = []
		const toolArgsByCallId = new Map<string, unknown>()

		const send = createCoreStreamFn({
			streamFn: options.streamFn,
			fetch: options.fetch,
			cacheRetention: options.cacheRetention,
			headers: options.headers,
			samplingParams: options.samplingParams,
			stallGuard:
				options.stallGuard === false
					? false
					: {
							...stallGuardConfig,
							onRequest: (resend) => {
								const entry = this.registry.get(options.sessionId)
								if (entry) entry.resend = resend
							},
						},
		})

		let modelFailure: AgentRuntimeError | undefined
		let streamFailure: AgentRuntimeError | undefined
		let modelInputIds: string[] = []
		const completedInputs = new Set<string>()
		for (const message of historyMessages) {
			const id = queuedInputId(message)
			if (id) completedInputs.add(id)
		}
		let activeRequest: ActiveModelRequest | undefined
		const streamFn: StreamFn = (model, originalContext, callOptions) => {
			reportModelInput(
				toolMap.values(),
				model.input.includes('image'),
				originalContext.messages,
			)
			return recoverTextStream({
				background: existingSession.origin === 'pipeline',
				send,
				fetch: options.fetch,
				custom: !!options.streamFn,
				keepSystemDepth: !!options.injectMessages,
				contextWindow: () =>
					options.contextWindowTokens ?? activeModel.contextWindow,
				start: () => {
					if (modelInputIds.length > 0)
						this.project.database
							.prepare(
								"UPDATE task_execution SET input_ref=json_set(input_ref,'$.modelInputIds',json(?)) WHERE execution_id=?",
							)
							.run(JSON.stringify(modelInputIds), execution.executionId)
					activeRequest = startModelRequest(this.project, {
						executionId: execution.executionId,
						targetId: options.sessionId,
					})
					return activeRequest
				},
				dispatch: (request) =>
					beginCrewUsage(this.project, {
						requestKey: request.requestKey,
						kind: 'text',
						workId: existingSession.workId,
						sessionId: options.sessionId,
						role: existingSession.role,
						model: model.id,
						connection:
							usageConnections.get(activeModel)?.connection ?? model.provider,
					}),
				recordUsage: (usage) => usages.push(usage),
				recovery: (recovery) => {
					if (recovery.state === 'retrying') {
						thinkingMs = 0
						thinkingStartedAt = undefined
					}
					this.streamBus.publishSessionDelta({
						workId: existingSession.workId,
						sessionId: options.sessionId,
						role: existingSession.role,
						recovery,
						updatedAt: Date.now(),
					})
				},
				failure: (error) => {
					streamFailure = error
				},
			})(model, originalContext, callOptions)
		}

		const transformContext = createRoleContextTransform({
			project: this.project,
			workId: existingSession.workId,
			role: existingSession.role,
			sessionId: options.sessionId,
			get chapterId() {
				return options.chapterId
			},
			contextWindowTokens: () =>
				options.contextWindowTokens ?? activeModel.contextWindow ?? 128_000,
			summarizeOlderMessages: options.summarizeOlderMessages,
			toolDisplayLabel: (name) => toolMap.get(name)?.label,
		})

		const enqueuePending = () => {
			for (const { mode, message } of pendingInput) {
				if (message === replayFirst) continue
				if (mode === 'after_turn') agent.followUp(message)
				else this.registry.steer(options.sessionId, message)
			}
		}
		let paintEnded = false
		const agent: Agent = new Agent({
			initialState: {
				systemPrompt: options.systemPrompt,
				model: options.model,
				thinkingLevel:
					options.thinkingLevel ?? options.model.thinkingLevel ?? 'off',
				tools: options.tools.map(mapTool),
				messages: historyMessages,
			},
			sessionId: options.sessionId,
			streamFn,
			getApiKey: () => activeApiKey,
			transformContext: async (messages, signal) => {
				if (deferPending) {
					deferPending = false
					enqueuePending()
				}
				const selected = await transformContext(messages, signal)
				const input = options.injectMessages?.(selected) ?? selected
				modelInputIds = []
				for (const message of input) {
					const id = queuedInputId(message)
					if (id && !completedInputs.has(id)) modelInputIds.push(id)
				}
				return input
			},
			prepareNextTurnWithContext: async ({ context }) => {
				abortController.signal.throwIfAborted()
				const queued = this.registry.consumeModelSwap(options.sessionId)
				const swap = queued ?? (await options.resolveNextModel?.())
				const role = await options.refreshRole?.()
				if (role) {
					const first = context.messages[0]
					if (first.role === 'system')
						context.messages[0] = { ...first, content: role.systemPrompt }
					toolMap.clear()
					parallelPaint = undefined
					context.tools = role.tools.map(mapTool)
				}
				if (!swap) return role ? { context } : undefined
				abortController.signal.throwIfAborted()
				const previousProvider = activeModel.provider
				activeModel = swap.model
				if (!queued || swap.apiKey !== undefined) {
					activeApiKey = swap.apiKey
				} else if (swap.model.provider !== previousProvider) {
					activeApiKey = undefined
				}
				return {
					context,
					model: swap.model,
					thinkingLevel:
						swap.thinkingLevel ?? swap.model.thinkingLevel ?? 'off',
				}
			},
			beforeToolCall: async ({ toolCall, args }) => {
				if (!liveEntry.latestSteer) return
				const action =
					args && typeof args === 'object' && 'action' in args
						? args.action
						: undefined
				if (
					toolCall.name === 'art_paint' ||
					toolCall.name === 'workflow_dispatch' ||
					(toolCall.name === 'workflow_control' &&
						action !== 'pause' &&
						action !== 'stop_after')
				)
					return {
						block: true,
						reason: '尚未执行。创作者刚刚补充了要求，请先阅读再决定是否继续。',
					}
			},
			afterToolCall: async (context) => {
				if (abortController.signal.aborted) return { terminate: true }
				const { toolCall, result, isError } = context
				if (paintOwner && terminalPaintResult(toolCall.name, result.details))
					return
				if (
					loops?.record(context.assistantMessage, context.args, {
						toolCallId: toolCall.id,
						toolName: toolCall.name,
						content: result.content,
						isError,
					})
				)
					return { terminate: true }
			},
			// 截断的正文即使能通过剧本校验也不能落稿，工具参数截断也不能触发续轮。
			finishTurn: (turn, signal) => {
				paintEnded =
					!!paintOwner &&
					!signal?.aborted &&
					turn.toolResults.some((result) =>
						terminalPaintResult(result.toolName, result.details),
					)
				return modelFailure || paintEnded || loops?.finishTurn(turn)
					? { action: 'end' }
					: options.finishTurn?.(turn, signal)
			},
		})

		let thinkingMs = 0
		let thinkingStartedAt: number | undefined
		const unsubscribe = agent.subscribe(async (event) => {
			if (
				abortController.signal.aborted ||
				!this.registry.isCurrent(options.sessionId, generation)
			)
				return
			// Pi 会为截断的工具调用合成失败回执，不保存没有对应调用的工具记录。
			if (modelFailure) return
			if (event.type === 'message_start') {
				if (event.message.role === 'assistant') {
					thinkingMs = 0
					thinkingStartedAt = undefined
					// 新一条助手消息开始：冲刷上一轮可能滞留的正文尾部，
					// 避免旧片段被拼进本条消息的开头。
					this.streamBus.publishSessionDelta({
						sessionId: options.sessionId,
						workId: existingSession.workId,
						role: existingSession.role,
						textEnd: true,
						updatedAt: Date.now(),
					})
				}
				return
			}
			if (event.type === 'message_update') {
				const amEvent = event.assistantMessageEvent
				if (amEvent.type === 'text_delta') {
					this.streamBus.publishSessionDelta({
						sessionId: options.sessionId,
						workId: existingSession.workId,
						role: existingSession.role,
						textDelta: amEvent.delta,
						updatedAt: Date.now(),
					})
				} else if (
					amEvent.type === 'text_end' ||
					amEvent.type === 'toolcall_start'
				) {
					// 正文块收尾（或转入工具调用块）：标记文本段边界，
					// 出口端据此冲刷暂存的尾部片段，不再依赖合帧标量。
					this.streamBus.publishSessionDelta({
						sessionId: options.sessionId,
						workId: existingSession.workId,
						role: existingSession.role,
						textEnd: true,
						updatedAt: Date.now(),
					})
				} else if (amEvent.type === 'thinking_start') {
					thinkingStartedAt = Date.now()
				} else if (amEvent.type === 'thinking_delta') {
					const elapsed =
						thinkingStartedAt !== undefined
							? thinkingMs + (Date.now() - thinkingStartedAt)
							: thinkingMs
					this.streamBus.publishSessionDelta({
						sessionId: options.sessionId,
						workId: existingSession.workId,
						role: existingSession.role,
						thinkingDurationMs: Math.max(elapsed, 1),
						updatedAt: Date.now(),
					})
				} else if (amEvent.type === 'thinking_end') {
					if (thinkingStartedAt !== undefined) {
						thinkingMs += Date.now() - thinkingStartedAt
						thinkingStartedAt = undefined
					}
				}
				return
			}

			if (event.type === 'message_end') {
				if (event.message === liveEntry.latestSteer) {
					liveEntry.latestSteer = undefined
					liveEntry.imageTurn = undefined
				}
				if (event.message.role === 'assistant') {
					lastAssistantMessage = event.message
					// Pi runs read-only batches in parallel and serializes any batch with a
					// writer. Manual draws share the pool only when nothing else observes it.
					if (parallelPaint)
						parallelPaint.executionMode = event.message.content.some(
							(part) => part.type === 'toolCall' && part.name !== 'art_paint',
						)
							? 'sequential'
							: 'parallel'
					for (const part of event.message.content) {
						if (part.type !== 'toolCall') continue
						if (part.name === 'art_paint' && !liveEntry.latestSteer)
							liveEntry.imageTurn ??= new AbortController()
						const tool = toolMap.get(part.name)
						if (tool?.prepareArguments)
							part.arguments = tool.prepareArguments(
								part.arguments,
							) as typeof part.arguments
					}
					if (event.message.stopReason === 'length') {
						modelFailure = new AgentRuntimeError(
							classifyLengthLimit(
								event.message.usage,
								options.contextWindowTokens ?? activeModel.contextWindow,
							),
						)
					} else if (event.message.stopReason === 'error') {
						modelFailure =
							streamFailure ??
							getStreamStallError(event.message) ??
							new AgentRuntimeError(classifyRuntimeError(event.message))
					}
					if (thinkingStartedAt !== undefined) {
						thinkingMs += Date.now() - thinkingStartedAt
						thinkingStartedAt = undefined
					}
					const thinkingDurationMs = thinkingMs
					if (event.message.responseId)
						activeRequest?.accept(event.message.responseId)
					const entry = await persistAgentMessage(
						this.project,
						options.sessionId,
						modelFailure
							? {
									...event.message,
									stopReason: 'error',
									content: event.message.content.filter(
										(block) => block.type !== 'toolCall',
									),
									errorMessage: modelFailure.message,
									diagnostics: undefined,
									rawStopReason: undefined,
								}
							: event.message,
						{
							actor: 'assistant',
							modelInputIds,
							citations:
								event.message.stopReason === 'stop'
									? replyCitations(agent.state.messages)
									: undefined,
							// 按原始响应结算：length 已交付，流失败仍须核对凭据。
							request:
								event.message.stopReason === 'error' ||
								event.message.stopReason === 'aborted'
									? undefined
									: activeRequest,
							...(thinkingDurationMs > 0 ? { thinkingDurationMs } : {}),
						},
						abortController.signal,
					)
					if (abortController.signal.aborted) return
					if (!modelFailure && event.message.stopReason !== 'aborted')
						for (const id of modelInputIds) completedInputs.add(id)
					this.streamBus.publishSessionDelta({
						sessionId: options.sessionId,
						workId: existingSession.workId,
						role: existingSession.role,
						entrySeq: entry.seq,
						textEnd: true,
						updatedAt: Date.now(),
					})
				} else if (event.message.role === 'toolResult') {
					const entry = await persistAgentMessage(
						this.project,
						options.sessionId,
						event.message,
						{ actor: 'tool' },
						abortController.signal,
					)
					if (abortController.signal.aborted) return
					this.streamBus.publishSessionDelta({
						sessionId: options.sessionId,
						workId: existingSession.workId,
						role: existingSession.role,
						entrySeq: entry.seq,
						updatedAt: Date.now(),
					})
				}
				return
			}

			if (event.type === 'tool_execution_start') {
				toolArgsByCallId.set(event.toolCallId, event.args)
				const crewTool = toolMap.get(event.toolName)
				if (crewTool) {
					const card = presentCrewToolCall(crewTool, event.args, undefined, {
						toolName: event.toolName,
						toolCallId: event.toolCallId,
						status: 'running',
					})
					this.streamBus.publishSessionDelta({
						sessionId: options.sessionId,
						workId: existingSession.workId,
						role: existingSession.role,
						cards: [card],
						textEnd: true,
						updatedAt: Date.now(),
					})
				}
				return
			}

			if (event.type === 'tool_execution_end') {
				const args = toolArgsByCallId.get(event.toolCallId)
				toolArgsByCallId.delete(event.toolCallId)
				const crewTool = toolMap.get(event.toolName)
				if (crewTool) {
					const card = presentCrewToolCall(crewTool, args, event.result, {
						toolName: event.toolName,
						toolCallId: event.toolCallId,
						status: event.isError ? 'error' : 'success',
						...(event.durationMs !== undefined
							? { durationMs: event.durationMs }
							: {}),
					})
					if (card.error) this.describeFailure(card, existingSession)
					const alreadyPersistedProposal =
						card.kind === 'proposal' &&
						!event.isError &&
						hasProposalDetails(event.result)

					if (abortController.signal.aborted) return
					// Review writes its card together with the chapter focus. Publish that
					// same entry instead of appending a second, unanchored tool card.
					const receipt = event.result?.details as
						| { persistedEntryId?: string; persistedEntrySeq?: number }
						| undefined
					const savedReview =
						event.toolName === 'review_submit' &&
						card.status !== 'error' &&
						receipt?.persistedEntrySeq !== undefined
							? this.project.store.sessions.getEntry(
									options.sessionId,
									receipt.persistedEntrySeq,
								)
							: undefined
					const persistedReview =
						savedReview?.kind === 'card' &&
						savedReview.entryId === receipt?.persistedEntryId
							? savedReview
							: undefined
					let entrySeq = persistedReview?.seq
					if (!alreadyPersistedProposal && !persistedReview) {
						const cardEntry = persistUiCard(
							this.project,
							options.sessionId,
							card,
							{ actor: 'tool' },
						)
						entrySeq = cardEntry.seq
					}
					this.streamBus.publishSessionDelta({
						sessionId: options.sessionId,
						workId: existingSession.workId,
						role: existingSession.role,
						cards: [
							persistedReview ? (persistedReview.content.card as UiCard) : card,
						],
						...(entrySeq !== undefined ? { entrySeq } : {}),
						updatedAt: Date.now(),
					})
					if (alreadyPersistedProposal) {
						this.publishWorkRoleSummary(existingSession.workId)
					}
				}
			}
		})

		const onExternalAbort = () => {
			abortController.abort()
			agent.abort()
		}
		options.signal?.addEventListener('abort', onExternalAbort, { once: true })
		if (options.signal?.aborted) {
			onExternalAbort()
		}

		const executeRun = async (): Promise<RunRoleSessionResult> => {
			const { signal } = abortController
			const run = async () => {
				signal.throwIfAborted()
				if (options.prompt !== undefined) {
					const { message, focus } = buildUserMessageFromInput(options.prompt)
					const displaySummary =
						typeof options.prompt === 'string'
							? undefined
							: options.prompt.displaySummary
					await persistAgentMessage(
						this.project,
						options.sessionId,
						message,
						{
							actor: 'user',
							focus,
							...(displaySummary !== undefined ? { displaySummary } : {}),
						},
						signal,
					)
					signal.throwIfAborted()
					await agent.prompt(message)
				} else if (!options.completeOnResume || agent.hasQueuedMessages()) {
					await agent.continue()
				}
			}
			let caughtError: unknown
			try {
				await run()
			} catch (error) {
				caughtError = error
			} finally {
				await agent.waitForIdle()
				options.signal?.removeEventListener('abort', onExternalAbort)
				unsubscribe()
				this.registry.unregister(options.sessionId, agent)
			}
			const streamStallError = getStreamStallError(lastAssistantMessage)
			const isUserAborted =
				!stallAbortError &&
				!streamStallError &&
				(abortController.signal.aborted ||
					options.signal?.aborted ||
					lastAssistantMessage?.stopReason === 'aborted')

			if (!this.registry.isCurrent(options.sessionId, generation)) {
				throw new AgentRuntimeError({
					code: 'aborted',
					title: '会话已中止',
					message: '旧会话执行结果已丢弃。',
					suggestion: '可恢复会话后继续执行。',
					actions: ['retry'],
					retryable: true,
				})
			}

			if (isUserAborted) {
				this.project.store.updateSessionStatus(options.sessionId, 'interrupted')
				this.streamBus.publishSessionDelta({
					sessionId: options.sessionId,
					workId: existingSession.workId,
					role: existingSession.role,
					status: 'interrupted',
					done: true,
					textEnd: true,
					updatedAt: Date.now(),
				})
				this.publishWorkRoleSummary(existingSession.workId)
				throw new AgentRuntimeError(
					classifyRuntimeError(
						new DOMException('Operation aborted', 'AbortError'),
					),
					caughtError,
				)
			}

			caughtError =
				stallAbortError ?? streamStallError ?? caughtError ?? modelFailure
			const latestSession = this.project.store.getSession(options.sessionId)
			let point: SessionCheckpoint | undefined
			if (options.checkpoint && caughtError === undefined) {
				try {
					point = await options.checkpoint(
						latestSession ?? existingSession,
						lastAssistantMessage,
					)
				} catch (error) {
					caughtError = error
				}
			}
			if (caughtError !== undefined) {
				const runtimeError =
					caughtError instanceof AgentRuntimeError
						? caughtError
						: new AgentRuntimeError(
								classifyRuntimeError(caughtError),
								caughtError,
							)
				this.handleFailedRun(
					existingSession.workId,
					options.sessionId,
					existingSession.role,
					'error',
					runtimeError,
				)
				throw runtimeError
			}

			const finalStatus = paintEnded
				? 'error'
				: (point?.status ??
					(latestSession?.status === 'waiting_confirm'
						? 'waiting_confirm'
						: 'done'))
			this.project.store.runInTransaction(() => {
				if (paintEnded) {
					this.project.store.setSessionInputHash(options.sessionId, null)
					executions.interrupt(execution.executionId, 'art_paint_terminal')
				} else executions.deliver(execution.executionId)
				if (point) {
					this.project.store.setSessionInputHash(
						options.sessionId,
						point.inputHash,
					)
					this.project.store.updateSessionStatus(
						options.sessionId,
						finalStatus,
						{ progress: point.progress },
					)
				} else if (finalStatus !== latestSession?.status)
					this.project.store.updateSessionStatus(options.sessionId, finalStatus)
			})

			this.streamBus.publishSessionDelta({
				sessionId: options.sessionId,
				workId: existingSession.workId,
				role: existingSession.role,
				status: finalStatus,
				done: finalStatus === 'done' || finalStatus === 'waiting_confirm',
				textEnd: true,
				updatedAt: Date.now(),
			})
			this.publishWorkRoleSummary(existingSession.workId)

			const updatedSession =
				this.project.store.getSession(options.sessionId) ?? existingSession
			return {
				session: updatedSession,
				messages: agent.state.messages,
				lastAssistantMessage,
				usage: sumUsage(usages, activeModel),
				reused: false,
				stallNudges,
			}
		}

		const liveEntry: LiveSessionEntry = {
			sessionId: options.sessionId,
			executionId: execution.executionId,
			taskId: execution.taskId,
			workId: existingSession.workId,
			role: existingSession.role,
			agent,
			abortController,
		}
		this.registry.register(options.sessionId, liveEntry)
		if (replayFirst) this.registry.steer(options.sessionId, replayFirst)
		else enqueuePending()
		options.onStarted?.()
		const runPromise = executeRun().catch((error: unknown) => {
			executions.interrupt(
				execution.executionId,
				error instanceof AgentRuntimeError ? error.code : 'unknown',
			)
			throw error
		})
		liveEntry.runPromise = runPromise
		return runPromise
	}

	// 在执行现场记录步骤；重开历史时不拿当前制作状态覆盖旧卡。
	private describeFailure(card: UiCard, session: SessionRecord): void {
		if (!card.error) return
		const step = runningAction(this.project, session.workId, session.sessionId)
		card.error.operation ??= '请求模型回复'
		card.error.target ??= sanitizeUserFacingError(session.title, '当前会话')
		if (step) card.error.step = sanitizeUserFacingError(step, '当前制作步骤')
	}

	private handleFailedRun(
		workId: string,
		sessionId: string,
		role: CrewRole,
		status: 'error' | 'interrupted',
		error: AgentRuntimeError,
	): void {
		this.project.store.updateSessionStatus(sessionId, status)
		const card = {
			...presentRuntimeErrorCard(
				error,
				status === 'interrupted' ? '会话已中止' : undefined,
			),
			cardId: randomUUID(),
		}
		const session = this.project.store.getSession(sessionId)
		if (session) this.describeFailure(card, session)
		const cardEntry = persistUiCard(this.project, sessionId, card, {
			actor: 'system',
		})
		this.streamBus.publishSessionDelta({
			sessionId,
			workId,
			role,
			cards: [card],
			status,
			entrySeq: cardEntry.seq,
			done: true,
			textEnd: true,
			updatedAt: Date.now(),
		})
		this.publishWorkRoleSummary(workId)
	}

	async steer(
		sessionId: string,
		input:
			| string
			| {
					text: string
					focus?: MessageFocus | null
					images?: ImageContent[]
					/** 创作者可读摘要；下发界面的展示文本，与发给模型的 text 分开。 */
					displaySummary?: string
			  },
		signal?: AbortSignal,
	): Promise<{ deliveredLive: boolean }> {
		assertParentSession(sessionId)
		const session = this.project.store.getSession(sessionId)
		if (!session) {
			throw new AgentRuntimeError({
				code: 'invalid_state',
				title: '会话不存在',
				message: `未找到会话：${sessionId}`,
				suggestion: '请刷新作品状态或重新创建会话。',
				actions: ['none'],
				retryable: false,
			})
		}
		signal?.throwIfAborted()
		this.project.store.markSessionSteered(sessionId, true)
		const { message, focus } = buildUserMessageFromInput(input)
		const owner = this.registry.get(sessionId)
		const entry = await persistAgentMessage(
			this.project,
			sessionId,
			message,
			{
				actor: 'user',
				executionId: owner?.executionId,
				taskId: owner?.taskId,
				effectiveAt: 'next_turn',
				focus,
				...(typeof input === 'object' && input.displaySummary !== undefined
					? { displaySummary: input.displaySummary }
					: {}),
			},
			signal,
		)
		signal?.throwIfAborted()
		const deliveredLive = this.registry.steer(
			sessionId,
			bindQueuedInput(message, entry.entryId),
		)
		this.streamBus.publishSessionDelta({
			sessionId,
			workId: session.workId,
			role: session.role,
			entrySeq: entry.seq,
			updatedAt: Date.now(),
		})
		return { deliveredLive }
	}

	async followUp(
		sessionId: string,
		input:
			| string
			| {
					text: string
					focus?: MessageFocus | null
					images?: ImageContent[]
					displaySummary?: string
			  },
		signal?: AbortSignal,
	): Promise<{ deliveredLive: boolean }> {
		assertParentSession(sessionId)
		const session = this.project.store.getSession(sessionId)
		if (!session) {
			throw new AgentRuntimeError({
				code: 'invalid_state',
				title: '会话不存在',
				message: `未找到会话：${sessionId}`,
				suggestion: '请刷新作品状态或重新创建会话。',
				actions: ['none'],
				retryable: false,
			})
		}
		const { message, focus } = buildUserMessageFromInput(input)
		const owner = this.registry.get(sessionId)
		const entry = await persistAgentMessage(
			this.project,
			sessionId,
			message,
			{
				actor: 'user',
				executionId: owner?.executionId,
				taskId: owner?.taskId,
				effectiveAt: 'after_turn',
				focus,
				...(typeof input === 'object' && input.displaySummary !== undefined
					? { displaySummary: input.displaySummary }
					: {}),
			},
			signal,
		)
		signal?.throwIfAborted()
		const deliveredLive = this.registry.followUp(
			sessionId,
			bindQueuedInput(message, entry.entryId),
		)
		this.streamBus.publishSessionDelta({
			sessionId,
			workId: session.workId,
			role: session.role,
			entrySeq: entry.seq,
			updatedAt: Date.now(),
		})
		return { deliveredLive }
	}

	swapModel(sessionId: string, target: ModelSwapTarget): void {
		this.registry.queueModelSwap(sessionId, target)
	}

	resend(sessionId: string): boolean {
		return this.registry.resend(sessionId)
	}

	abort(sessionId: string): boolean {
		return this.registry.abort(sessionId)
	}

	abortWork(workId: string): string[] {
		const aborted = this.registry.abortWork(workId)
		this.publishWorkRoleSummary(workId)
		return aborted
	}

	async approveProposal<T>(
		proposalId: string,
		options: {
			execute: (proposal: ProposalRecord) => Promise<T> | T
			formatResultSummary?: (result: T, proposal: ProposalRecord) => string
			now?: number
		},
	): Promise<ApproveProposalResult<T>> {
		const res = await approvePendingProposal(this.project, proposalId, options)
		if (res.ok) {
			this.publishWorkRoleSummary(res.proposal.workId)
		}
		return res
	}

	rejectProposal(
		proposalId: string,
		reason?: string,
		now?: number,
	): RejectProposalResult {
		const res = rejectPendingProposal(this.project, proposalId, reason, now)
		if (res.ok) {
			this.publishWorkRoleSummary(res.proposal.workId)
		}
		return res
	}
}
