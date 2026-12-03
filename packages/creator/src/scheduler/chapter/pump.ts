import { randomUUID } from 'node:crypto'
import { runChapter } from './chapter-runner'
import { dispatchImages } from './draw-dispatch'
import { failureKind } from './failure-kind'
import { nextChapter } from './graph'
import type { SchedulerHost } from './host'
import { runImage } from './image-runner'
import { maybePublish } from './publish'
import { endRun, endRunKind, setWork, transact } from './state'
import type { TaskRow } from './types'

export function pump(host: SchedulerHost) {
	if (host.disposed) return
	if (host.slot && !host.slot.granted()) {
		host.onChange?.()
		return
	}
	acquireSlot(host)
	const workId = host.slot?.workId ?? null
	const readyToPublish = host.all<{ task_id: string }>(
		`SELECT t.task_id FROM task t JOIN work w ON w.work_id = t.work_id
		WHERE w.status = 'active' AND (? IS NULL OR w.work_id = ?)
		AND t.kind = 'chapter' AND t.status = 'queued' AND t.phase = 'await_draw'
		AND NOT EXISTS (SELECT 1 FROM task_dep d JOIN task i ON i.task_id = d.depends_on
			WHERE d.task_id = t.task_id AND d.soft = 0 AND i.status <> 'done')
		ORDER BY t.seq`,
		workId,
		workId,
	)
	for (const { task_id } of readyToPublish) {
		let published: { workId: string; chapterId: string } | undefined
		transact(host, () => {
			published = maybePublish(host, task_id)
		})
		if (published) host.onPublish?.(published.workId, published.chapterId)
		if (!host.get("SELECT 1 FROM work WHERE status = 'active'")) break
	}
	const active = host.get<{ work_id: string }>(
		"SELECT work_id FROM work WHERE status = 'active' AND (? IS NULL OR work_id = ?)",
		workId,
		workId,
	)
	if (
		active &&
		!host.get(
			"SELECT 1 FROM task WHERE work_id = ? AND kind = 'chapter' AND status = 'running'",
			active.work_id,
		)
	) {
		const next = nextChapter(host, active.work_id)
		if (next)
			launch(host, next.task, () => runChapter(host, next.task, next.link))
	}
	dispatchImages(
		host,
		(task, body, weight) => launch(host, task, body, weight),
		(task, basePlaceholder, candidateCount) =>
			runImage(host, task, basePlaceholder, candidateCount),
	)
	host.onChange?.()
}

function acquireSlot(host: SchedulerHost) {
	if (host.get("SELECT 1 FROM work WHERE status = 'active'")) return
	const workId = host.slot?.workId ?? null
	const next = host.get<{ work_id: string }>(
		`SELECT work_id FROM work w WHERE status = 'queued'
		AND (? IS NULL OR work_id = ?)
		AND EXISTS (SELECT 1 FROM task t WHERE t.work_id = w.work_id AND t.kind = 'chapter')
		ORDER BY queue_pos LIMIT 1`,
		workId,
		workId,
	)
	if (!next) return
	transact(host, () => {
		host.exec(
			"UPDATE work SET status = 'active', pause_reason = NULL WHERE work_id = ?",
			next.work_id,
		)
		host.exec(
			"UPDATE task SET status = 'queued' WHERE work_id = ? AND status IN ('interrupted', 'cancelled')",
			next.work_id,
		)
	})
}

export function launch(
	host: SchedulerHost,
	task: TaskRow,
	body: () => Promise<void>,
	weight?: number,
) {
	const runId = randomUUID()
	const controller = new AbortController()
	const kind = task.kind
	if (kind === 'image' && task.run_id) {
		const prior = host.get<{
			error_type: string | null
			framingRecovery: string | null
		}>(
			"SELECT error_type, json_extract(meta, '$.framingRecovery') AS framingRecovery FROM run WHERE run_id = ?",
			task.run_id,
		)
		task.framingRecovery =
			task.error_type === 'portrait_framing' &&
			(prior?.error_type === 'portrait_framing' ||
				prior?.error_type === 'placeholder')
				? runId
				: (prior?.framingRecovery ?? undefined)
	}
	transact(host, () => {
		host.exec(
			`INSERT INTO run (run_id, work_id, kind, ref, status, started_at, meta)
			VALUES (?, ?, ?, ?, 'running', ?, ?)`,
			runId,
			task.work_id,
			kind,
			task.ref_id,
			host.now(),
			JSON.stringify({
				taskId: task.task_id,
				phase: task.phase,
				framingRecovery: task.framingRecovery,
			}),
		)
		host.exec(
			`UPDATE task SET status = 'running', run_id = ?, starts = starts + 1,
			started_at = ? WHERE task_id = ?`,
			runId,
			host.now(),
			task.task_id,
		)
		if (kind === 'chapter') {
			host.exec(
				"UPDATE chapter SET user_state = 'producing' WHERE work_id = ? AND chapter_id = ?",
				task.work_id,
				task.ref_id,
			)
		} else {
			host.exec(
				"UPDATE asset SET status = 'drawing' WHERE work_id = ? AND asset_key = ?",
				task.work_id,
				task.ref_id,
			)
		}
	})
	task.run_id = runId
	host.inflight.set(task.task_id, { runId, controller, weight })
	const done = body()
		.catch((error: unknown) => {
			// Task failures normally settle inside the runners before escaping;
			// anything reaching this boundary is a runner bug or a non-Error
			// throw. It must not die silently or leave the task 'running' until
			// crash recovery: settle it through the same failed-task path the
			// runners use so production surfaces show it, then keep logging.
			const failure = error instanceof Error ? error : new Error(String(error))
			transact(host, () => {
				host.exec(
					"UPDATE task SET status = 'needs_attention', error_type = 'final', ended_at = ? WHERE task_id = ?",
					host.now(),
					task.task_id,
				)
				endRun(host, task, 'needs_attention', 'final', failure.message)
				endRunKind(host, task, failureKind(failure))
				host.inflight.delete(task.task_id)
				if (task.kind === 'chapter') {
					host.exec(
						'UPDATE chapter SET flagged = 1 WHERE work_id = ? AND chapter_id = ?',
						task.work_id,
						task.ref_id,
					)
				} else {
					host.exec(
						"UPDATE asset SET status = 'failed' WHERE work_id = ? AND asset_key = ? AND status = 'drawing'",
						task.work_id,
						task.ref_id,
					)
				}
				setWork(host, task.work_id, 'paused', 'chapter_failed')
			})
			console.error('Scheduler task body escaped with an error', {
				taskId: task.task_id,
				kind: task.kind,
				error,
			})
		})
		.finally(() => {
			host.running.delete(done)
			if (host.inflight.get(task.task_id)?.runId === runId) {
				host.inflight.delete(task.task_id)
			}
			pump(host)
		})
	host.running.add(done)
}
