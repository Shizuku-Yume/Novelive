import type { ChatJobEvent } from '../contract'
import type { ChatServiceState, LaunchTurn } from './service-state'
import { busy, publishActiveRuns } from './service-state'
import type { JobOutcome } from './tools'

/** Publish the current state of one workflow job to every open panel. */
export function emitJob(
	state: ChatServiceState,
	sessionId: string,
	proposalId: string,
) {
	try {
		const job = state.store.sessionJob(proposalId, sessionId)
		if (!job) return
		state.options.emitJob?.({
			type: 'chat.job',
			payload: { workId: state.options.workId, job },
		} satisfies ChatJobEvent)
	} catch (error) {
		state.options.onError(error)
	}
}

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
	state.jobControllers.set(proposalId, controller)
	emitJob(state, sessionId, proposalId)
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
		// A watcher aborted through `chat.abortJob` (or session deletion) must
		// not let a late outcome overwrite the honest stopped state.
		if (controller.signal.aborted) return
		try {
			if (state.store.finishJob(proposalId, outcome)) {
				state.readyJobs.add(sessionId)
				emitJob(state, sessionId, proposalId)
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
		if (state.jobControllers.get(proposalId) === controller)
			state.jobControllers.delete(proposalId)
		publishActiveRuns(state)
	})
}

/** Re-arm watchers for workflow jobs that outlived a creator restart. */
export function restoreJobs(state: ChatServiceState, launch: LaunchTurn) {
	for (const job of state.store.jobs()) {
		// `stopped` 是持久标记（§7.4）：重启后不为已停止的任务重建 watcher，
		// 否则晚归的结局会写回并注入会话，等于停止从未生效。
		if (job.stopped) continue
		if (job.outcome) {
			state.readyJobs.add(job.sessionId)
			emitJob(state, job.sessionId, job.proposalId)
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
