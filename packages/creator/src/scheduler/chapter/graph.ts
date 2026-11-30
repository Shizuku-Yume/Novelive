import type { SchedulerHost } from './host'
import { requeueWork, setWork, transact } from './state'
import { basePlaceholderIssue, type ChapterLink, type TaskRow } from './types'

export function nextChapter(host: SchedulerHost, workId: string) {
	// Until the first chapter is published, nothing past it runs: the creator may stop at confirm point 2.
	const candidates = host.all<TaskRow & { prioritized: number }>(
		`WITH first AS MATERIALIZED (
			SELECT m.ord, EXISTS (SELECT 1 FROM chapter f WHERE f.work_id = ?1 AND f.ord = m.ord
				AND f.user_state = 'published') AS published
			FROM (SELECT MIN(ord) AS ord FROM chapter WHERE work_id = ?1) m
		)
		SELECT t.*, c.prioritized FROM first, task t
		JOIN chapter c ON c.work_id = t.work_id AND c.chapter_id = t.ref_id
		WHERE t.work_id = ?1 AND t.kind = 'chapter' AND t.status = 'queued' AND t.phase <> 'await_draw'
		AND (c.ord = first.ord OR first.published)
		ORDER BY t.priority DESC, c.ord`,
		workId,
	)
	for (const task of candidates) {
		const deps = host.all<{ soft: number; status: string; phase: string }>(
			`SELECT d.soft, t.status, t.phase FROM task_dep d JOIN task t ON t.task_id = d.depends_on
			WHERE d.task_id = ?`,
			task.task_id,
		)
		let link: ChapterLink = 'none'
		const ready = deps.every((dep) => {
			if (!dep.soft) return dep.status === 'done'
			if (!['queued', 'write'].includes(dep.phase)) {
				link = 'previous'
				return true
			}
			link = 'preview-summary'
			return task.prioritized === 1
		})
		if (ready) return { task, link }
	}
	return undefined
}

export function requeueRecoverablePlaceholders(
	host: SchedulerHost,
	workId: string,
) {
	const images = host.all<{
		task_id: string
		ref_id: string
		recovery: string
	}>(
		`WITH RECURSIVE placeholders AS (
			SELECT i.task_id, i.ref_id, a.base_key, r.error_message,
				json_extract(r.meta, '$.errorKind') AS error_kind
			FROM task i JOIN run r ON r.run_id = i.run_id
			JOIN asset a ON a.work_id = i.work_id AND a.asset_key = i.ref_id
			WHERE i.work_id = ? AND i.kind = 'image' AND i.status = 'done'
				AND i.error_type IN ('placeholder', 'portrait_framing')
				AND r.error_type IN ('placeholder', 'portrait_framing')
				AND a.status = 'placeholder'
		), repair(task_id, ref_id, recovery) AS (
			SELECT i.task_id, i.ref_id,
				CASE WHEN i.error_kind = 'portrait_framing' THEN 'portrait_framing' ELSE 'placeholder' END
			FROM placeholders i
			WHERE i.error_kind IN ('portrait_framing', 'reasoning_limit')
				AND EXISTS (SELECT 1 FROM task_dep d JOIN task c ON c.task_id = d.task_id
					WHERE d.depends_on = i.task_id AND d.soft = 0 AND c.kind = 'chapter')
			UNION
			SELECT i.task_id, i.ref_id, 'placeholder' FROM placeholders i JOIN repair b ON i.base_key = b.ref_id
			WHERE i.error_message = ?
		)
		SELECT task_id, ref_id, recovery FROM repair`,
		workId,
		basePlaceholderIssue,
	)
	if (images.length === 0) return false
	for (const { task_id, ref_id, recovery } of images) {
		host.exec(
			"UPDATE task SET status = 'queued', attempts = 0, error_type = ? WHERE task_id = ?",
			recovery,
			task_id,
		)
		host.exec(
			"UPDATE asset SET status = 'pending' WHERE work_id = ? AND asset_key = ?",
			workId,
			ref_id,
		)
		host.exec(
			`UPDATE chapter SET user_state = 'producing' WHERE work_id = ? AND chapter_id IN
				(SELECT c.ref_id FROM task c JOIN task_dep d ON d.task_id = c.task_id
				WHERE d.depends_on = ? AND d.soft = 0 AND c.kind = 'chapter' AND c.status = 'done')`,
			workId,
			task_id,
		)
		host.exec(
			`UPDATE task SET status = 'queued', phase = 'await_draw' WHERE kind = 'chapter' AND status = 'done'
				AND task_id IN (SELECT task_id FROM task_dep WHERE depends_on = ? AND soft = 0)`,
			task_id,
		)
	}
	return true
}

export function resumeWork(host: SchedulerHost, workId: string) {
	transact(host, () => restageOversizedChapters(host, workId))
	if (
		!host.get(
			"SELECT 1 FROM task WHERE work_id = ? AND kind = 'chapter' AND status <> 'done'",
			workId,
		)
	) {
		setWork(host, workId, 'done', null)
	} else {
		const failure = host.get<{ error_type: string }>(
			`SELECT error_type FROM task WHERE work_id = ? AND kind = 'image'
			AND status = 'needs_attention' AND COALESCE(error_type, '') <> 'needs_attention'
			ORDER BY (error_type = 'budget_paused') DESC LIMIT 1`,
			workId,
		)
		if (failure)
			setWork(
				host,
				workId,
				'paused',
				failure.error_type === 'budget_paused'
					? 'budget_paused'
					: 'image_unsupported',
			)
		else requeueWork(host, workId)
	}
}

export function restageOversizedChapters(host: SchedulerHost, workId: string) {
	const budget = host.imageBudget?.(workId)
	if (budget === undefined) return
	const pending = host.all<{
		task_id: string
		ref_id: string
		asset_key: string
		error_type: string | null
	}>(
		`SELECT c.task_id, c.ref_id, a.asset_key, i.error_type FROM task c
		JOIN task_dep d ON d.task_id = c.task_id AND d.soft = 0
		JOIN task i ON i.task_id = d.depends_on AND i.kind = 'image'
		JOIN asset a ON a.work_id = i.work_id AND a.asset_key = i.ref_id
		WHERE c.work_id = ? AND c.kind = 'chapter' AND c.phase = 'await_draw'
			AND c.status NOT IN ('done', 'running') AND a.status NOT IN ('drawn', 'placeholder')
		`,
		workId,
	)
	const byChapter = new Map<string, { ref_id: string; count: number }>()
	for (const image of pending) {
		const chapter = byChapter.get(image.task_id) ?? {
			ref_id: image.ref_id,
			count: 0,
		}
		chapter.count++
		byChapter.set(image.task_id, chapter)
	}
	for (const [taskId, chapter] of byChapter) {
		if (chapter.count <= budget) continue
		const oldImages = host.all<{ depends_on: string }>(
			'SELECT depends_on FROM task_dep WHERE task_id = ? AND soft = 0',
			taskId,
		)
		host.exec(`DELETE FROM task_dep WHERE task_id = ? AND soft = 0`, taskId)
		host.exec(
			`UPDATE task SET phase = 'stage', status = 'queued', attempts = 0, desensitized = 0,
				error_type = NULL, run_id = NULL WHERE task_id = ?`,
			taskId,
		)
		host.exec(
			'UPDATE chapter SET flagged = 0, placeholder = 0 WHERE work_id = ? AND chapter_id = ?',
			workId,
			chapter.ref_id,
		)
		for (const { depends_on } of oldImages)
			host.exec(
				`DELETE FROM task WHERE task_id = ? AND kind = 'image' AND status NOT IN ('running', 'done')
				AND NOT EXISTS (SELECT 1 FROM task_dep d WHERE d.depends_on = task.task_id OR d.task_id = task.task_id)
				AND EXISTS (SELECT 1 FROM asset a WHERE a.work_id = task.work_id AND a.asset_key = task.ref_id AND a.chapter_id IS NOT NULL)`,
				depends_on,
			)
	}
}
