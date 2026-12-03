import type { ChatServiceState, LaunchTurn } from './service-state'
import { busy, publishActiveRuns } from './service-state'
import type { JobOutcome } from './tools'

/**
 * Watch one background workflow job to completion, then claim and deliver its
 * outcome. `launch` is the turn executor from turn.ts, threaded as a parameter
 * because turn.ts imports this module (no import cycle).
 */
export function trackJob(
	state: ChatServiceState,
	launch: LaunchTurn,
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
			if (state.store.finishJob(proposalId, outcome)) {
				state.readyJobs.add(sessionId)
				injectJobResult(state, launch, sessionId)
			}
		} catch (error) {
			state.options.onError(error)
		}
	})()
	state.jobs.set(task, controller)
	publishActiveRuns(state)
	void task.finally(() => {
		state.jobs.delete(task)
		publishActiveRuns(state)
	})
}

/** Re-arm watchers for workflow jobs that outlived a creator restart. */
export function restoreJobs(state: ChatServiceState, launch: LaunchTurn) {
	for (const job of state.store.jobs()) {
		if (job.outcome) {
			state.readyJobs.add(job.sessionId)
			continue
		}
		const { proposal } = state.store.proposal(job.proposalId)
		trackJob(
			state,
			launch,
			job.sessionId,
			job.proposalId,
			async (signal) =>
				(await state.options.proposals?.recoverJob?.(
					proposal,
					job.startedAt,
					signal,
				)) ?? { status: 'cancelled', summary: '工作流因创作端重启而中断' },
		)
	}
	for (const sessionId of state.readyJobs)
		injectJobResult(state, launch, sessionId)
}

/** Fold finished job outcomes into the session as a synthetic user turn. */
export function injectJobResult(
	state: ChatServiceState,
	launch: LaunchTurn,
	sessionId: string,
) {
	if (!state.readyJobs.has(sessionId) || busy(state, sessionId)) return
	try {
		const result = state.store.startJobResult(sessionId)
		if (result === undefined) state.readyJobs.delete(sessionId)
		if (result) {
			const { message, parentId, parts, at } = result
			launch(sessionId, message, [], parentId, undefined, { parts, at })
		}
	} catch (error) {
		if (
			error &&
			typeof error === 'object' &&
			'code' in error &&
			error.code === 'not_found'
		)
			state.readyJobs.delete(sessionId)
		else state.options.onError(error)
	}
}
