import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Api, AssistantMessage, Model, Usage } from '@earendil-works/pi-ai'
import { AgentRunJournal, stableInputHash, type ToolRead } from './journal.js'
import type {
	AgentEvent,
	AgentEventKind,
	InputLike,
	PromptRef,
	RoleSlot,
	RunScope,
} from './kernel-types.js'
import { noUsage, summarizeArguments, sumUsage } from './kernel-types.js'
import { agentWorkflowId, modelAttemptTrace } from './trace-context.js'

export interface RecordedRunOptions {
	prompt: PromptRef
	role: RoleSlot
	scope: RunScope
	model: Pick<Model<Api>, 'id' | 'api' | 'baseUrl'>
	input: InputLike
	db?: DatabaseSync
	events?: (event: AgentEvent) => void
	parentRunId?: string
	reusedFromRunId?: string
}

export interface AgentRunRecorder {
	readonly runId: string
	readonly modelCallId: string | undefined
	emit(kind: AgentEventKind, payload: Record<string, unknown>): void
	traceModelCall<T>(action: () => T): T
	recordRequest(message: AssistantMessage, turn: number): void
	recordToolCall(toolName: string, args: unknown, toolCallId: string): void
	recordToolResult(
		toolName: string,
		isError: boolean,
		durationMs: number | undefined,
		toolCallId: string,
		evidenceId?: string,
		read?: ToolRead,
	): void
	recordBudget(remaining: number, softAt: number): void
	recordCompact(reason: string): void
	recordError(message: string): void
	finalize(
		status: 'ok' | 'partial' | 'escalated' | 'interrupted',
		options?: {
			resultJson?: string
			unresolvedJson?: string
			reason?: string
		},
	): void
}

const activeRunIds = new Set<string>()

/** Read-only view of in-process runs currently active between `startAgentRun` and `finalize`. */
export function liveAgentRunIds(): ReadonlySet<string> {
	return activeRunIds
}

/**
 * Create a run-journal recorder for loops driven outside `runAgent` (such as
 * `chat.main`). Never reuses prior runs; writes the same `agent_run` and
 * `agent_event` shapes consumed by `agent/trace.ts` and `read_trace`.
 */
export function startAgentRun(options: RecordedRunOptions): AgentRunRecorder {
	const inputHash = stableInputHash(
		options.prompt,
		options.model,
		options.input,
	)
	return createAgentRunRecorder(options, inputHash)
}

export function createAgentRunRecorder(
	options: Omit<RecordedRunOptions, 'input'>,
	inputHash: string,
): AgentRunRecorder {
	const workId = options.scope.workId
	const journal =
		options.db !== undefined && workId !== undefined
			? new AgentRunJournal(options.db)
			: undefined
	const runId = randomUUID()
	const workflowId =
		(journal && workId !== undefined && options.parentRunId !== undefined
			? journal.parentWorkflowId(workId, options.parentRunId)
			: undefined) ??
		agentWorkflowId() ??
		runId
	const events = options.events ?? (() => undefined)
	let eventSeq = 0
	let modelCallId: string | undefined
	const usage: Usage[] = []
	let finalized = false

	if (journal) {
		activeRunIds.add(runId)
		try {
			journal.recordRunning({
				runId,
				parentRunId: options.parentRunId,
				workflowId,
				reusedFromRunId: options.reusedFromRunId,
				scope: options.scope,
				prompt: options.prompt,
				role: options.role,
				model: options.model.id,
				api: String(options.model.api),
				inputHash,
				startedAt: Date.now(),
			})
		} catch (error) {
			activeRunIds.delete(runId)
			throw error
		}
	}

	const emit = (kind: AgentEventKind, payload: Record<string, unknown>) => {
		events({ kind, at: Date.now(), ...payload })
		journal?.recordEvent(runId, ++eventSeq, kind, payload)
	}

	return {
		runId,
		get modelCallId() {
			return modelCallId
		},
		emit,
		traceModelCall(action) {
			const id = randomUUID()
			modelCallId = id
			return modelAttemptTrace.run(
				(attempt) =>
					emit('model_attempt', {
						...attempt,
						modelCallId: id,
						modelAttemptId: `${id}:${attempt.attempt}`,
					}),
				action,
			)
		},
		recordRequest(message, turn) {
			usage.push(message.usage)
			emit('request', {
				turn,
				modelCallId,
				stopReason: message.stopReason,
				input: message.usage.input,
				output: message.usage.output,
				cacheRead: message.usage.cacheRead,
				cacheWrite: message.usage.cacheWrite,
			})
		},
		recordToolCall(toolName, args, toolCallId) {
			emit('tool_call', {
				tool: toolName,
				toolCallId,
				modelCallId,
				args: summarizeArguments(args),
			})
		},
		recordToolResult(
			toolName,
			isError,
			durationMs,
			toolCallId,
			evidenceId,
			read,
		) {
			emit('tool_result', {
				tool: toolName,
				toolCallId,
				modelCallId,
				isError,
				...(durationMs !== undefined ? { durationMs } : {}),
				...(read !== undefined ? { read } : {}),
				...(evidenceId !== undefined ? { evidenceId } : {}),
			})
		},
		recordBudget(remaining, softAt) {
			emit('budget', { remaining, softAt })
		},
		recordCompact(reason) {
			emit('compact', { reason })
		},
		recordError(message) {
			emit('error', { message })
		},
		finalize(status, finalizeOptions) {
			if (finalized) return
			finalized = true
			activeRunIds.delete(runId)
			journal?.finalize(runId, {
				status,
				resultJson: finalizeOptions?.resultJson,
				unresolvedJson: finalizeOptions?.unresolvedJson,
				usageJson:
					options.reusedFromRunId === undefined
						? JSON.stringify(
								usage.reduce(sumUsage, {
									...noUsage,
									cost: { ...noUsage.cost },
								}),
							)
						: undefined,
				reason: finalizeOptions?.reason,
				endedAt: Date.now(),
			})
		},
	}
}
