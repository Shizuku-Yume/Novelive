import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { type SchedulerHost, transaction } from './host'
import { type ChapterStep, roles, type TaskRow } from './types'

export function interruptTask(db: DatabaseSync, task: TaskRow, at: number) {
	db.prepare("UPDATE task SET status = 'interrupted' WHERE task_id = ?").run(
		task.task_id,
	)
	if (task.run_id) {
		db.prepare(
			`UPDATE run SET status = 'interrupted', ended_at = ?, error_type = NULL, error_message = NULL
			WHERE run_id = ? AND status = 'running'`,
		).run(at, task.run_id)
		db.prepare(
			`INSERT INTO run_step (step_id, run_id, seq, operation_name, role, purpose, status, started_at, ended_at)
			SELECT ?, ?, COALESCE(MAX(seq), 0) + 1, ?, ?, ?, 'cancelled', ?, ? FROM run_step WHERE run_id = ?`,
		).run(
			randomUUID(),
			task.run_id,
			task.kind === 'image' ? 'generate_content' : 'chat',
			task.kind === 'image'
				? roles.draw
				: (roles[task.phase as ChapterStep] ?? roles.write),
			task.kind === 'image' ? 'draw' : task.phase,
			at,
			at,
			task.run_id,
		)
	}
	if (task.kind === 'image') {
		db.prepare(
			"UPDATE asset SET status = 'pending' WHERE work_id = ? AND asset_key = ? AND status = 'drawing'",
		).run(task.work_id, task.ref_id)
	}
}

export function interrupt(host: SchedulerHost, task: TaskRow) {
	host.inflight.get(task.task_id)?.controller.abort()
	host.inflight.delete(task.task_id)
	interruptTask(host.db, task, host.now())
}

export function recoverChapterWork(
	db: DatabaseSync,
	workId: string | null = null,
	now = Date.now,
) {
	transaction(db, () => {
		const tasks = db
			.prepare(
				`SELECT * FROM task WHERE status = 'running' AND kind IN ('chapter', 'image')
			AND (? IS NULL OR work_id = ?)`,
			)
			.all(workId, workId) as TaskRow[]
		for (const task of tasks) interruptTask(db, task, now())
		db.prepare(
			`UPDATE asset SET status = 'pending' WHERE status = 'drawing' AND (? IS NULL OR work_id = ?)
			AND NOT EXISTS (SELECT 1 FROM task t WHERE t.work_id = asset.work_id AND t.kind = 'image'
				AND t.ref_id = asset.asset_key AND t.status = 'running')`,
		).run(workId, workId)
		db.prepare(
			`UPDATE work SET status = 'paused', pause_reason = 'crashed'
			WHERE status IN ('active', 'queued') AND (? IS NULL OR work_id = ?)
			AND EXISTS (SELECT 1 FROM task t WHERE t.work_id = work.work_id AND t.kind = 'chapter')`,
		).run(workId, workId)
	})
}
