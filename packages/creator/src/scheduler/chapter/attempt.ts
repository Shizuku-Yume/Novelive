import { createRunExecution, type RunExecution } from '../../agent/index.js'
import { withAgentWorkflow } from '../../agent/trace-context.js'
import { productionCheckpointCommitted } from '../../project/production-checkpoint'
import { budgetRefusal, failureKind } from './failure-kind'
import type { SchedulerHost } from './host'
import { current, recordStepKind, step } from './state'
import { ProductionTaskError, type TaskRow, transientRetries } from './types'

export function checkpointCommitted(
	host: SchedulerHost,
	task: TaskRow,
	stage: string,
) {
	return (
		(stage === 'write' || stage === 'review' || stage === 'stage') &&
		productionCheckpointCommitted(host.db, task.task_id, task.run_id, stage)
	)
}

export async function attempt<T>(
	host: SchedulerHost,
	task: TaskRow,
	purpose: string,
	call: (
		desensitized: boolean,
		signal: AbortSignal,
		execution: RunExecution,
		startedAt: number,
	) => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: Error } | null> {
	const signal = host.inflight.get(task.task_id)?.controller.signal
	if (!signal) return null
	const maxStageRetries = host.runPolicy?.maxRetries ?? transientRetries
	const execution = createRunExecution(
		{
			signal,
			...(host.runPolicy?.deadlineMs !== undefined
				? { deadlineMs: host.runPolicy.deadlineMs }
				: {}),
			maxRetries: maxStageRetries,
			retryOwner: host.runPolicy?.retryOwner ?? 'scheduler',
		},
		host.now,
	)
	try {
		for (;;) {
			const started = host.now()
			const retriesBeforeCall = execution.retriesUsed()
			try {
				const value = await withAgentWorkflow(
					() =>
						call(task.desensitized === 1, execution.signal, execution, started),
					task.run_id ?? undefined,
				)
				if (!current(host, task)) return null
				if (!checkpointCommitted(host, task, purpose))
					step(host, task, purpose, started, 'completed')
				return { ok: true, value }
			} catch (cause) {
				if (!current(host, task)) return null
				const rawError =
					cause instanceof Error ? cause : new Error(String(cause))
				const error =
					execution.timedOut() && failureKind(rawError) !== 'timed_out'
						? new ProductionTaskError(
								'final',
								`Stage ${purpose} timed out`,
								'timed_out',
								{
									retriesUsed: execution.retriesUsed(),
									retryOwner: execution.retryOwner,
								},
							)
						: rawError
				if (
					host.runPolicy?.maxRetries !== undefined &&
					error instanceof ProductionTaskError &&
					error.retriesUsed
				) {
					const alreadyDebited = execution.retriesUsed() - retriesBeforeCall
					const unrecorded = Math.max(0, error.retriesUsed - alreadyDebited)
					if (unrecorded > 0) {
						execution.absorbRetries(
							unrecorded,
							error.retryOwner ?? 'transport',
							error.message,
						)
					}
				}
				const kind = budgetRefusal(error)
					? 'budget_paused'
					: error instanceof ProductionTaskError
						? error.kind
						: 'final'
				step(host, task, purpose, started, 'failed', kind, error.message)
				recordStepKind(host, task, purpose, failureKind(error))
				if (
					kind === 'transient' &&
					task.attempts < maxStageRetries &&
					execution.canRetry('scheduler', true) &&
					execution.consumeRetry('scheduler', {
						errorCode: failureKind(error),
						reason: error.message,
					}) !== null
				) {
					task.attempts++
					host.exec(
						'UPDATE task SET attempts = ? WHERE task_id = ?',
						task.attempts,
						task.task_id,
					)
					continue
				}
				if (
					kind === 'moderation' &&
					task.kind === 'image' &&
					task.desensitized === 0
				) {
					task.desensitized = 1
					host.exec(
						'UPDATE task SET desensitized = 1 WHERE task_id = ?',
						task.task_id,
					)
					continue
				}
				return { ok: false, error }
			}
		}
	} finally {
		execution.dispose()
	}
}
