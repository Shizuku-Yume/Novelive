import { AgentRunError } from '../agent/index.js'
import type { Active } from './service-deps'
import { type ChatServiceState, emit } from './service-state'
import type { Part } from './store'
import { runSubagent, type SubagentDispatch } from './subagent'

/**
 * Run one specialist delegation (spec §4.7): the specialist investigates on
 * the agent kernel with the shared read-only tools and submits structured
 * Findings through its finish tool. Only the findings travel back into the
 * controller's context as tool-result data — the specialist's conversation
 * never does, so no output escaping is needed.
 */
export async function delegateToSubagent(
	state: ChatServiceState,
	sessionId: string,
	run: Active,
	id: string,
	dispatch: SubagentDispatch,
	index: number,
	parentRunId?: string,
	taskSignal?: AbortSignal,
	fetchOverride?: typeof globalThis.fetch,
) {
	const model = state.options.children?.[dispatch.role]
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
	emit(state, sessionId, run, 'streaming')
	try {
		const outcome = await runSubagent(await model(), state.reads, dispatch, {
			workId: state.options.workId,
			language: state.options.language ?? 'zh-CN',
			signal,
			fetch: fetchOverride ?? state.models.transportFetch,
			db: state.options.database,
			...(parentRunId !== undefined ? { parentRunId } : {}),
			...(state.options.subagentPolicy !== undefined
				? { policy: state.options.subagentPolicy }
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
		emit(state, sessionId, run, 'streaming')
	}
}
