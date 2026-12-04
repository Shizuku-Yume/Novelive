import type { AgentMessage, AgentTool } from '@earendil-works/pi-agent-core'
import { Agent } from '@earendil-works/pi-agent-core'
import type {
	Api,
	AssistantMessage,
	AssistantMessageEventStream,
	Model,
	SimpleStreamOptions,
	TranscriptContext,
} from '@earendil-works/pi-ai'
import {
	createAssistantMessageEventStream,
	createInitialSystemMessage,
	toToolDeclaration,
} from '@earendil-works/pi-ai'
import { clampMaxTokensToContext } from '@earendil-works/pi-ai/api/simple-options'
import { isRetryableAssistantError } from '@earendil-works/pi-ai/utils/retry'
import type { CoercingValidator } from '@earendil-works/pi-schema'
import { compile } from '@earendil-works/pi-schema'
import { formats } from '@earendil-works/pi-schema/formats'
import {
	supportsLongCacheRetention,
	textResultError,
} from '../models/text/index.js'
import { SpendBudgetError } from '../usage/spend.js'
import { FinishState, finishVerdict } from './finish-verdict.js'
import { fitAgentInput, remainingInputTokens } from './input-budget.js'
import {
	AgentRunJournal,
	contractFingerprint,
	stableInputHash,
	type ToolRead,
} from './journal.js'
import type {
	AgentContext,
	AgentSpec,
	InputLike,
	Issue,
	RunResult,
} from './kernel-types.js'
import {
	AgentRunError,
	defaultSessionId,
	finishDeclaration,
	forcedToolChoice,
	isBudgetExhaustion,
	isModeration,
	mergeOutput,
	noUsage,
	policyLocation,
	reminderMessage,
	renderSystem,
} from './kernel-types.js'
import type { RunExecution } from './policy.js'
import { createRunExecution, isDeadlineAbortReason } from './policy.js'
import { createAgentRunRecorder } from './run-recorder.js'
import {
	readsUnchanged,
	reusedResultStillValid,
	wrapReadTools,
} from './run-reuse.js'

// Entry re-exports: every public name kernel.ts owned before the split keeps
// resolving here, so external importers of `agent/kernel.js` need no changes.
export { stubOldToolResults } from './context-stub.js'
export type {
	AgentBudget,
	AgentContext,
	AgentEvent,
	AgentEventKind,
	AgentSpec,
	FinishToolSpec,
	InputLike,
	Issue,
	OutputSubmission,
	PolicyLocation,
	PromptRef,
	RejectedItem,
	RoleSlot,
	RunResult,
	RunScope,
	StreamOptions,
	SystemSection,
	Verdict,
} from './kernel-types.js'
export { AgentRunError } from './kernel-types.js'
export type { AgentRunRecorder, RecordedRunOptions } from './run-recorder.js'
export { liveAgentRunIds, startAgentRun } from './run-recorder.js'

export function initialAgentPayloadBudget<I extends InputLike, O>(
	spec: Omit<AgentSpec<I, O>, 'scope'>,
	scaffold: I,
	model: Pick<Model<Api>, 'contextWindow' | 'maxTokens'>,
): number {
	const system = createInitialSystemMessage(
		renderSystem(spec.system(scaffold)),
		[...spec.tools, finishDeclaration(spec)].map(toToolDeclaration),
	)
	return remainingInputTokens(
		[
			...(system ? [system] : []),
			{
				role: 'user',
				content: [
					...spec.context(scaffold),
					{ type: 'text', text: spec.task(scaffold) },
				],
				timestamp: 0,
			},
		],
		model.contextWindow,
		Math.min(spec.budget.outputTokens ?? model.maxTokens, model.maxTokens),
	)
}

export function runAgent<I extends InputLike, O>(
	spec: AgentSpec<I, O>,
	input: I,
	ctx: AgentContext,
): Promise<RunResult<O>> {
	return execute(spec, input, ctx, false)
}

export function runStructured<I extends InputLike, O>(
	spec: AgentSpec<I, O>,
	input: I,
	ctx: AgentContext,
): Promise<RunResult<O>> {
	return execute(spec, input, ctx, true)
}

type Failure =
	| { kind: 'policy'; message: AssistantMessage }
	| { kind: 'cancelled' }
	| { kind: 'timed_out'; message?: AssistantMessage }
	| { kind: 'budget'; message: AssistantMessage }
	| { kind: 'error'; message: AssistantMessage }

async function execute<I extends InputLike, O>(
	spec: AgentSpec<I, O>,
	input: I,
	ctx: AgentContext,
	structured: boolean,
): Promise<RunResult<O>> {
	const execution = createRunExecution({
		...spec.policy,
		...ctx.policy,
		signal: ctx.policy?.signal ?? ctx.signal,
	})
	try {
		return await executeWithPolicy(spec, input, ctx, structured, execution)
	} finally {
		execution.dispose()
	}
}

async function executeWithPolicy<I extends InputLike, O>(
	spec: AgentSpec<I, O>,
	input: I,
	ctx: AgentContext,
	structured: boolean,
	execution: RunExecution,
): Promise<RunResult<O>> {
	const interruptionReason = () =>
		execution.timedOut() || execution.isExpired()
			? 'timed_out'
			: execution.cancelled()
				? 'cancelled'
				: undefined
	// The input hash pins the output contract alongside prompt/model/input:
	// a schema or verifier change invalidates every journaled result of this
	// unit before reuse is even considered.
	const inputHash = stableInputHash(
		spec.prompt,
		ctx.model,
		input,
		contractFingerprint(spec.output, spec.verifierVersion),
	)
	const workId = spec.scope.workId
	const journal =
		ctx.db !== undefined && workId !== undefined
			? new AgentRunJournal(ctx.db)
			: undefined
	const validator: CoercingValidator<O> = compile(spec.output, {
		coerce: true,
		formats,
		unresolvedRefs: 'reject',
	})
	const reused =
		journal &&
		workId !== undefined &&
		ctx.reuse !== false &&
		!interruptionReason()
			? journal.reuse<O>(workId, spec.scope.key, inputHash)
			: undefined
	// A hit must still satisfy the CURRENT output contract: the freshly
	// compiled schema parse plus verifyReadEvidence re-run over the stored
	// value (verify does not re-run on hits — it is a per-submission pipeline,
	// not a total output predicate). A failing validation is a miss; an
	// exception a verifier throws is not — it propagates out of the reuse
	// check and the run surfaces the error.
	const hit =
		journal &&
		reused &&
		reused !== 'interrupted' &&
		reusedResultStillValid(
			reused.result,
			spec,
			validator,
			journal.visibleEvidenceIds(reused.runId),
		) &&
		!interruptionReason() &&
		(!spec.verifyReadsOnReuse ||
			(await readsUnchanged(
				journal.reads(reused.runId, spec.finishTool.name),
				spec.tools,
				execution.signal,
			))) &&
		!interruptionReason()
			? reused
			: undefined
	const recorder = createAgentRunRecorder(
		{
			prompt: spec.prompt,
			role: spec.role,
			scope: spec.scope,
			model: ctx.model,
			db: ctx.db,
			events: ctx.events,
			parentRunId: ctx.parentRunId,
			reusedFromRunId: hit?.runId,
		},
		inputHash,
	)
	function interrupt(kind: 'timed_out' | 'cancelled'): never {
		recorder.finalize('interrupted', { reason: kind })
		throw new AgentRunError(
			kind,
			kind === 'timed_out' ? 'Run timed out' : 'Run cancelled by the caller',
			{ code: kind },
		)
	}
	const throwIfInterrupted = () => {
		const reason = interruptionReason()
		if (reason) interrupt(reason)
	}
	throwIfInterrupted()
	if (hit) {
		recorder.emit('cache', {
			decision: 'hit',
			reason: 'matching_result',
			reusedFromRunId: hit.runId,
		})
		throwIfInterrupted()
		if (hit.status === 'ok') {
			recorder.finalize('ok')
			return { status: 'ok', value: hit.result, runId: hit.runId }
		}
		recorder.finalize('partial', {
			unresolvedJson: JSON.stringify(hit.unresolved),
		})
		return {
			status: 'partial',
			value: hit.result,
			unresolved: hit.unresolved,
			runId: hit.runId,
		}
	}
	if (journal)
		recorder.emit('cache', {
			decision: 'miss',
			reason:
				ctx.reuse === false
					? 'reuse_disabled'
					: reused === 'interrupted'
						? 'previous_run_interrupted'
						: 'no_matching_result',
		})
	const runId = recorder.runId
	const emit = recorder.emit
	const finishToolName = spec.finishTool.name
	const finishTool: AgentTool<object, unknown> = {
		...finishDeclaration(spec),
		label: finishToolName,
		execute: async (_toolCallId, params) => ({
			content: [
				{ type: 'text', text: `${finishToolName} output received; verifying.` },
			],
			details: { args: params },
		}),
	}
	const createAttemptState = () => ({
		providerTurns: 0,
		toolCalls: 0,
		textReminders: 0,
		forcedStrikes: 0,
		forcedTurns: 0,
		reads: new Map<string, ToolRead>(),
		evidenceByCall: new Map<string, string>(),
		visibleEvidence: new Set<string>(),
		finish: new FinishState<O>(),
	})
	let attempt = createAttemptState()
	// Opted-in reads are fingerprinted into their tool_result events so a later
	// reuse can confirm the project state this run saw has not changed. The
	// reads map is resolved per call: a full kernel retry swaps the attempt
	// state, and executions after it must fingerprint into the fresh map.
	const readTools = wrapReadTools(
		spec.tools,
		spec.verifyReadsOnReuse,
		() => attempt.reads,
	)
	const allTools: AgentTool<object, unknown>[] = [...readTools, finishTool]
	const systemContent = renderSystem(spec.system(input))
	const initialUser: AgentMessage = {
		role: 'user',
		content: [...spec.context(input), { type: 'text', text: spec.task(input) }],
		timestamp: Date.now(),
	}

	// --- run state machine ---
	const effectiveTurnLimit =
		execution.policy.maxTurns !== undefined
			? Math.min(spec.budget.turns, execution.policy.maxTurns)
			: spec.budget.turns
	const supportsForcedTool =
		execution.policy.capabilities?.forced_tool !== false
	let completedRunTurns = 0
	let retries = 0
	const atomicSubmission = spec.submissionMode === 'atomic'
	let failure: Failure | null = null
	const forced = () => attempt.providerTurns >= effectiveTurnLimit

	// Requests pass through this wrapper: it clamps maxTokens against the real
	// context measurement and switches to the provider-native forced tool choice
	// once the turn budget is spent (or on the first turn of a structured run).
	const cacheRetention =
		spec.cache === 'long' && !supportsLongCacheRetention(ctx.model)
			? 'short'
			: (spec.cache ?? 'short')
	const streamFn = (
		model: Model<Api>,
		context: TranscriptContext,
		options?: SimpleStreamOptions,
	): AssistantMessageEventStream => {
		const forceNow = forced() || (structured && attempt.providerTurns === 0)
		const baseRequested =
			(forced()
				? (spec.budget.forcedOutputTokens ?? spec.budget.outputTokens)
				: spec.budget.outputTokens) ?? model.maxTokens
		const requested = Math.min(
			baseRequested,
			model.maxTokens,
			execution.policy.maxOutputTokens ?? model.maxTokens,
		)
		const fitted = fitAgentInput(context, model.contextWindow, requested)
		if (!fitted) {
			const rejected = createAssistantMessageEventStream()
			rejected.push({
				type: 'error',
				reason: 'error',
				error: {
					role: 'assistant',
					api: model.api,
					provider: model.provider,
					model: model.id,
					content: [],
					usage: noUsage,
					stopReason: 'error',
					errorMessage:
						'[context_limit] Agent instructions and conversation exceed the configured model context window.',
					timestamp: Date.now(),
				},
			})
			return rejected
		}
		if (fitted.context !== context) emit('compact', { reason: 'input_quota' })
		if (spec.verifyReadEvidence && attempt.evidenceByCall.size) {
			for (const message of fitted.context.messages) {
				if (message.role !== 'toolResult' || message.isError) continue
				const evidenceId = attempt.evidenceByCall.get(message.toolCallId)
				if (!evidenceId || attempt.visibleEvidence.has(evidenceId)) continue
				if (
					!message.content.some(
						(part) =>
							part.type === 'text' &&
							part.text.startsWith(`Evidence: ${evidenceId}\n`),
					)
				)
					continue
				attempt.visibleEvidence.add(evidenceId)
			}
		}
		// The wire output cap must be a function of stable request content:
		// fitted.output derives from the tokenizer-measured input, and token
		// counts of equal-length volatile text (random UUIDs in joined-volume
		// chapter ids, work ids) legitimately differ per run — writing it into
		// the body would make an otherwise identical request hash differently
		// every run. The window clamp here uses pi-ai's length-proportional
		// estimate, which is stable for fixed-length content. The BPE-measured
		// remainder stays an internal guard: fitAgentInput already fails the
		// run as context_limit when the measured squeeze leaves no reply room.
		const output = clampMaxTokensToContext(model, fitted.context, requested)
		const choice =
			forceNow && supportsForcedTool
				? forcedToolChoice(model.api, finishToolName)
				: undefined
		const rem = execution.remainingMs()
		return recorder.traceModelCall(() =>
			ctx.stream(model, fitted.context, {
				apiKey: ctx.apiKey,
				...options,
				signal: options?.signal ?? execution.signal,
				...(rem !== undefined
					? {
							timeoutMs:
								options?.timeoutMs !== undefined
									? Math.min(options.timeoutMs, Math.max(1, rem))
									: Math.max(1, rem),
						}
					: {}),
				cacheRetention: options?.cacheRetention ?? cacheRetention,
				maxTokens: output,
				// The reasoning-retry ceiling is the caller's own output budget:
				// a raise may grow the wire cap up to what the run originally
				// requested, never beyond. It must not be the context-remainder
				// clamp — that would collapse the ceiling onto the first attempt's
				// cap and make every raise impossible. The remainder is enforced
				// per attempt inside the stream clamp anyway.
				outputLimit: requested,
				...(choice !== undefined ? { toolChoice: choice } : {}),
			}),
		)
	}

	function createAgent(): Agent {
		const agent = new Agent({
			streamFn,
			initialState: {
				systemPrompt: systemContent,
				model: ctx.model,
				tools: allTools,
			},
			sessionId: ctx.sessionId ?? defaultSessionId(spec),
		})
		agent.beforeToolCall = async ({ toolCall }) => {
			if (forced() && toolCall.name !== finishToolName) {
				return {
					block: true,
					reason: `已达轮次上限：仅允许调用 ${finishToolName} 提交当前已完成的结果，不能再调用 ${toolCall.name}。`,
				}
			}
			if (
				structured &&
				attempt.providerTurns === 0 &&
				toolCall.name !== finishToolName
			) {
				return {
					block: true,
					reason: `本轮仅允许调用 ${finishToolName} 提交结构化结果，不能调用 ${toolCall.name}。`,
				}
			}
			if (
				toolCall.name !== finishToolName &&
				execution.policy.maxToolCalls !== undefined &&
				attempt.toolCalls >= execution.policy.maxToolCalls
			) {
				return {
					block: true,
					reason: `已达工具调用上限（${execution.policy.maxToolCalls}）：请直接调用 ${finishToolName} 提交当前已完成的结果。`,
				}
			}
			if (toolCall.name !== finishToolName) attempt.toolCalls++
			return undefined
		}
		agent.afterToolCall = async ({ toolCall, result, isError }) =>
			finishVerdict(
				{
					spec,
					input,
					validator,
					state: attempt.finish,
					visibleEvidence: attempt.visibleEvidence,
					emit,
				},
				toolCall,
				result,
				isError,
			)
		agent.finishTurn = ({ message, toolResults }) => {
			if (message.role !== 'assistant') return undefined
			recorder.recordRequest(message, completedRunTurns + 1)
			if (message.stopReason === 'error' || message.stopReason === 'aborted') {
				if (isModeration(message)) {
					failure = { kind: 'policy', message }
				} else if (
					execution.timedOut() ||
					isDeadlineAbortReason(execution.signal.reason) ||
					/^\[timed_out\] /.test(message.errorMessage ?? '')
				) {
					failure = { kind: 'timed_out', message }
				} else if (execution.cancelled()) {
					failure = { kind: 'cancelled' }
				} else if (isBudgetExhaustion(message)) {
					failure = { kind: 'budget', message }
				} else {
					failure = { kind: 'error', message }
				}
				return undefined
			}
			const wasForced = forced()
			attempt.providerTurns++
			completedRunTurns++
			if (attempt.finish.finishSucceeded) return { action: 'end' }
			if (wasForced) {
				// The forced phase gets a bounded number of extra turns to land the
				// final submission; it can never run away, since every request
				// forces the finish tool.
				attempt.forcedTurns++
				if (attempt.forcedTurns >= 2) return { action: 'end' }
			}
			const calledFinish = message.content.some(
				(part) => part.type === 'toolCall' && part.name === finishToolName,
			)
			if (message.stopReason === 'length' && !calledFinish) {
				if (!wasForced || attempt.forcedStrikes < 1) {
					if (wasForced) attempt.forcedStrikes++
					agent.steer(
						reminderMessage(
							'Your output was cut off at the token limit. ' +
								(atomicSubmission
									? `Please shorten the content and resubmit the complete output in one call to ${finishToolName}.`
									: `Resubmit through ${finishToolName} in smaller parts (fewer or shorter items per call).`),
						),
					)
					return { action: 'continue' }
				}
				return { action: 'end' }
			}
			if (!calledFinish && !forced()) {
				const remaining = spec.budget.turns - attempt.providerTurns
				if (remaining > 0 && attempt.providerTurns >= spec.budget.softAt) {
					agent.steer(
						reminderMessage(
							`剩余 ${remaining} 轮，开始收尾：尽快通过 ${finishToolName} 提交已完成的结果。`,
						),
					)
					emit('budget', { remaining, softAt: spec.budget.softAt })
					if (toolResults.length > 0) return undefined
					return { action: 'continue' }
				}
			}
			// A rejected finish (or a read-tool call before softAt) produces tool
			// results the model must answer; that continuation is already scheduled
			// by the loop itself.
			if (toolResults.length > 0) {
				if (!calledFinish && forced())
					agent.steer(
						reminderMessage(
							`已达轮次上限：立即通过 ${finishToolName} 提交当前已完成的结果，不要再调用其他工具。`,
						),
					)
				return undefined
			}
			if (!calledFinish && !forced()) {
				attempt.textReminders++
				// Plain-text turns never end the run on their own: the model must
				// submit through the finish tool, and the forced phase after the
				// budget is what guarantees termination.
				if (attempt.textReminders <= 2)
					agent.steer(
						reminderMessage(
							`Submit your result by calling the ${finishToolName} tool. ` +
								'Plain text replies are not accepted as output.',
						),
					)
				return { action: 'continue' }
			}
			if (!calledFinish && forced()) {
				agent.steer(
					reminderMessage(
						`已达轮次上限：立即通过 ${finishToolName} 提交当前已完成的结果。`,
					),
				)
				return { action: 'continue' }
			}
			return undefined
		}
		agent.subscribe((event) => {
			if (event.type === 'tool_execution_start')
				recorder.recordToolCall(event.toolName, event.args, event.toolCallId)
			if (event.type === 'tool_execution_end') {
				const evidenceId = event.result?.details?.evidenceId
				if (
					spec.verifyReadEvidence &&
					!event.isError &&
					typeof evidenceId === 'string' &&
					/^ev:(?:source|script|bible)\/[^@\s]+@[a-f0-9]{24}:\d+-\d+$/.test(
						evidenceId,
					)
				)
					attempt.evidenceByCall.set(event.toolCallId, evidenceId)
				recorder.recordToolResult(
					event.toolName,
					event.isError,
					event.durationMs,
					event.toolCallId,
					typeof evidenceId === 'string' ? evidenceId : undefined,
					attempt.reads.get(event.toolCallId),
				)
			}
		})
		return agent
	}

	const finalize = (
		status: 'ok' | 'partial' | 'escalated' | 'interrupted',
		resultJson?: string,
		unresolvedJson?: string,
		reason?: string,
	) => recorder.finalize(status, { resultJson, unresolvedJson, reason })

	let agent = createAgent()
	const abortAgent = () => agent.abort()
	execution.signal.addEventListener('abort', abortAgent, { once: true })
	try {
		for (;;) {
			throwIfInterrupted()
			await agent.prompt([initialUser])
			if (attempt.finish.finishSucceeded) break
			const failed = failure as Failure | null
			failure = null
			if (!failed) {
				throwIfInterrupted()
				break
			}
			if (failed.kind === 'policy') {
				finalize('interrupted', undefined, undefined, 'policy_blocked')
				return {
					status: 'policy_blocked',
					at: policyLocation(spec),
					runId,
				}
			}
			if (failed.kind === 'timed_out' || failed.kind === 'cancelled')
				interrupt(failed.kind)
			if (failed.kind === 'budget') {
				// An explicit RunBudget is a caller-imposed hard stop, not routine
				// exhaustion: the run cannot produce more output without spending
				// the caller is not willing to pay for, so the refusal itself
				// surfaces instead of a partial or an escalation.
				const classified = textResultError(
					failed.message,
					'Model request failed',
				)
				recorder.recordError(classified.message)
				finalize('interrupted')
				throw classified.cause instanceof SpendBudgetError
					? classified.cause
					: classified
			}
			const failedMessage = failed.message
			// A failed turn has no side effects (read-only tools, finish never
			// executed), so the whole turn is retried from scratch, up to the
			// shared policy retry cap. Skip errors already tagged by
			// `createTextStream` (`[code] ...`), which have already exhausted
			// pi-ai's header retries and `createTextStream`'s whole-turn resends.
			const alreadyExhaustedTransport = /^\[[a-z_]+\] /.test(
				failedMessage.errorMessage ?? '',
			)
			const kernelMayRetry =
				execution.retryOwner === 'kernel' ||
				(ctx.policy?.retryOwner === undefined &&
					spec.policy?.retryOwner === undefined)
			if (
				!alreadyExhaustedTransport &&
				kernelMayRetry &&
				isRetryableAssistantError(failedMessage) &&
				attempt.finish.finishAttempts === 0 &&
				retries < execution.maxRetries &&
				!execution.cancelled() &&
				!execution.timedOut() &&
				!execution.isExpired()
			) {
				retries++
				execution.recordAttempt('kernel', {
					reason: failedMessage.errorMessage ?? '',
				})
				emit('retry', {
					attempt: retries,
					modelCallId: recorder.modelCallId,
					owner: 'kernel',
					reason: failedMessage.errorMessage ?? '',
				})
				attempt = createAttemptState()
				agent = createAgent()
				continue
			}
			const classified = textResultError(failedMessage, 'Model request failed')
			// The run journal is the creator's only durable record of why the
			// attempt failed: persist the message before finalizing.
			recorder.recordError(classified.message)
			finalize('interrupted')
			throw new AgentRunError('model_error', classified.message, {
				cause: classified,
				code: classified.code,
				retriesUsed: classified.retriesUsed ?? retries,
				retryOwner:
					classified.retryOwner ??
					(retries > 0 ? 'kernel' : execution.retryOwner),
			})
		}
	} finally {
		execution.signal.removeEventListener('abort', abortAgent)
		if (agent.state.isStreaming) agent.abort()
	}

	const unresolved: Issue[] = [...attempt.finish.issues]
	if (
		attempt.finish.values.length > 0 &&
		(attempt.finish.finishSucceeded || spec.onExhausted === 'finalize')
	) {
		let merged: unknown = attempt.finish.values[0]
		for (const value of attempt.finish.values.slice(1))
			merged = mergeOutput(merged, value)
		const value = merged as O
		if (attempt.finish.finishSucceeded && unresolved.length === 0) {
			finalize('ok', JSON.stringify(value))
			return { status: 'ok', value, runId }
		}
		finalize('partial', JSON.stringify(value), JSON.stringify(unresolved))
		return { status: 'partial', value, unresolved, runId }
	}
	const reason =
		attempt.finish.finishAttempts > 0
			? `output never passed verification after ${attempt.finish.finishAttempts} submissions`
			: `turn budget exhausted before any ${finishToolName} submission`
	finalize('escalated', undefined, JSON.stringify(unresolved), reason)
	return { status: 'escalated', reason, runId }
}
