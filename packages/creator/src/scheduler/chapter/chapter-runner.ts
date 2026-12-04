import { attempt, checkpointCommitted } from './attempt'
import { budgetRefusal, failureKind } from './failure-kind'
import type { SchedulerHost } from './host'
import { maybePublish } from './publish'
import { finishChapterStage } from './staging'
import {
	current,
	endRun,
	endRunKind,
	recordStepIssue,
	setWork,
	stepIssueReported,
	transact,
} from './state'
import {
	type ChapterLink,
	type ChapterStep,
	nextPhase,
	ProductionTaskError,
	type StepContext,
	steps,
	type TaskRow,
} from './types'

/** Write/review/stage executor: step one chapter task through its phase sequence. */
export async function runChapter(
	host: SchedulerHost,
	task: TaskRow,
	link: ChapterLink,
) {
	const start =
		task.phase === 'queued' ? 0 : steps.indexOf(task.phase as ChapterStep)
	for (const name of steps.slice(start)) {
		host.exec('UPDATE task SET phase = ? WHERE task_id = ?', name, task.task_id)
		task.phase = name
		host.onChange?.()
		const result = await attempt(
			host,
			task,
			name,
			(_desensitized, signal, execution, startedAt, stepRunId) => {
				const context: StepContext = {
					workId: task.work_id,
					chapterId: task.ref_id,
					link,
					resumingBudget: task.error_type === 'budget_paused',
					recordStepIssue: (detail: string) => {
						if (!current(host, task)) return
						recordStepIssue(host, task, name, detail)
					},
					signal,
					execution,
					...(task.run_id && {
						attempt: {
							taskId: task.task_id,
							runId: task.run_id,
							startedAt,
							// checkpoint 落终态行需要同一个步骤级身份（IPC-09）——
							// 它在 journal / run_step / chapterRecord 事件三处同值。
							...(stepRunId !== undefined ? { stepId: stepRunId } : {}),
						},
					}),
				}
				return name === 'stage'
					? host.worker.stage({
							...context,
							recordStageTrim: (trimmed) => {
								if (!current(host, task)) return
								host.exec(
									"UPDATE run SET meta = json_set(meta, '$.stageTrim', json(?)) WHERE run_id = ?",
									JSON.stringify(trimmed),
									task.run_id,
								)
							},
						})
					: host.worker[name](context).then(() => [])
			},
			// 写/审稿/演出步骤开启步骤级运行身份（attempt 内部每一次尝试
			// 一个 id）：它是 journal workflow_id、终态 run_step.step_id 与
			// chapterRecord 事件 runId 的同一份身份（IPC-09）。
			true,
		)
		if (!result) return
		if (!result.ok) {
			transact(host, () => failChapter(host, task, result.error))
			return
		}
		if (checkpointCommitted(host, task, name)) {
			task.attempts = 0
			task.error_type = null
			if (name === 'stage') {
				host.inflight.delete(task.task_id)
				let published: { workId: string; chapterId: string } | undefined
				transact(host, () => {
					published = maybePublish(host, task.task_id)
				})
				if (published) host.onPublish?.(published.workId, published.chapterId)
			}
			continue
		}
		let published: { workId: string; chapterId: string } | undefined
		transact(host, () => {
			task.attempts = 0
			task.error_type = null
			if (name !== 'stage')
				host.exec(
					'UPDATE task SET phase = ?, attempts = 0, error_type = NULL WHERE task_id = ?',
					nextPhase[name],
					task.task_id,
				)
			if (stepIssueReported(host, task, name)) {
				host.exec(
					'UPDATE chapter SET flagged = 1 WHERE work_id = ? AND chapter_id = ?',
					task.work_id,
					task.ref_id,
				)
			}
			if (name !== 'stage') return
			finishChapterStage(host.db, task, result.value, host.now())
			host.inflight.delete(task.task_id)
			published = maybePublish(host, task.task_id)
		})
		if (published) host.onPublish?.(published.workId, published.chapterId)
	}
}

function failChapter(host: SchedulerHost, task: TaskRow, error: Error) {
	const budget = budgetRefusal(error)
	const kind = budget
		? 'budget_paused'
		: error instanceof ProductionTaskError
			? error.kind
			: 'final'
	host.exec(
		"UPDATE task SET status = 'needs_attention', error_type = ?, ended_at = ? WHERE task_id = ?",
		kind,
		host.now(),
		task.task_id,
	)
	endRun(host, task, 'needs_attention', kind, error.message)
	endRunKind(host, task, failureKind(error))
	host.inflight.delete(task.task_id)
	host.exec(
		'UPDATE chapter SET flagged = 1 WHERE work_id = ? AND chapter_id = ?',
		task.work_id,
		task.ref_id,
	)
	setWork(
		host,
		task.work_id,
		'paused',
		budget ? 'budget_paused' : 'chapter_failed',
	)
}
