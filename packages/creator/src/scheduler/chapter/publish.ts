import type { SchedulerHost } from './host'
import { setWork, work } from './state'
import type { TaskRow } from './types'

/** Publish executor: close the commit boundary once every hard image dependency is done. */
export function maybePublish(host: SchedulerHost, chapterTaskId: string) {
	const task = host.get<TaskRow>(
		"SELECT * FROM task WHERE task_id = ? AND kind = 'chapter' AND status = 'queued' AND phase = 'await_draw'",
		chapterTaskId,
	)
	if (
		!task ||
		host.get(
			`SELECT 1 FROM task_dep d JOIN task t ON t.task_id = d.depends_on
			WHERE d.task_id = ? AND d.soft = 0 AND t.status <> 'done'`,
			chapterTaskId,
		)
	) {
		return
	}
	host.exec(
		"UPDATE task SET status = 'done', phase = 'done', done_once = 1, ended_at = ? WHERE task_id = ?",
		host.now(),
		chapterTaskId,
	)
	const placeholder = host.get(
		`SELECT 1 FROM task_dep d JOIN task i ON i.task_id = d.depends_on
		JOIN asset a ON a.work_id = i.work_id AND a.asset_key = i.ref_id
		WHERE d.task_id = ? AND i.kind = 'image' AND a.status = 'placeholder'`,
		task.task_id,
	)
	host.exec(
		"UPDATE chapter SET user_state = 'published', placeholder = ?, flagged = CASE WHEN ? = 1 THEN 1 ELSE flagged END WHERE work_id = ? AND chapter_id = ?",
		Number(!!placeholder),
		Number(!!placeholder),
		task.work_id,
		task.ref_id,
	)
	const workRow = work(host, task.work_id)
	const first =
		host.get<{ ord: number }>(
			'SELECT MIN(ord) AS ord FROM chapter WHERE work_id = ?',
			task.work_id,
		)?.ord ===
		host.get<{ ord: number }>(
			'SELECT ord FROM chapter WHERE work_id = ? AND chapter_id = ?',
			task.work_id,
			task.ref_id,
		)?.ord
	if (first && workRow.status === 'active') {
		setWork(host, task.work_id, 'awaiting_confirm', 'confirm_first')
	} else if (
		!host.get(
			"SELECT 1 FROM task WHERE work_id = ? AND kind = 'chapter' AND status <> 'done'",
			task.work_id,
		)
	) {
		setWork(host, task.work_id, 'done', null)
	}
	// The publish transition is committed: scene files are final and every
	// open surface still showing the pre-publish chapter must reload. The
	// caller fires `host.onPublish` only after its transaction commits — a
	// notification sent from inside the transaction body would broadcast a
	// false invalidation if the commit failed.
	return { workId: task.work_id, chapterId: task.ref_id }
}
