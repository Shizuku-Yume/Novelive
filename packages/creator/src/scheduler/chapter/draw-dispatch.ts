import type { SchedulerHost } from './host'
import type { TaskRow } from './types'

/**
 * Hot-reload-aware weighted image dispatch.
 *
 * Base assets draw `baseWeight` candidates concurrently inside one task
 * (spec §4.6), so a running base draw occupies that many generation slots
 * while variants occupy one — the accounting below keeps the total number
 * of concurrent generations within imageConcurrency. The weight is capped
 * at the concurrency itself: a degenerate concurrency-1 configuration
 * must not starve base tasks forever — they draw one candidate instead.
 * In-flight tasks keep the weight recorded when they started so a
 * hot-reload of imageConcurrency does not retroactively re-weight them.
 *
 * `launch` is passed in by the dispatch loop to keep the module graph acyclic.
 */
export function dispatchImages(
	host: SchedulerHost,
	launch: (task: TaskRow, body: () => Promise<void>, weight?: number) => void,
	runImage: (
		task: TaskRow,
		basePlaceholder: boolean,
		candidateCount: number,
	) => Promise<void>,
) {
	const workId = host.slot?.workId ?? null
	const baseWeight = Math.min(2, Math.max(1, host.imageConcurrency))
	const running = host.all<{ task_id: string; weight: number }>(
		`SELECT t.task_id,
			CASE WHEN a.base_key IS NULL THEN ${baseWeight} ELSE 1 END AS weight
		FROM task t
		JOIN asset a ON a.work_id = t.work_id AND a.asset_key = t.ref_id
		WHERE t.kind = 'image' AND t.status = 'running' AND (? IS NULL OR t.work_id = ?)`,
		workId,
		workId,
	)
	let slots =
		host.imageConcurrency -
		running.reduce(
			(sum, row) =>
				sum + (host.inflight.get(row.task_id)?.weight ?? row.weight),
			0,
		)
	const queued = host.all<
		TaskRow & { base_status: string | null; weight: number }
	>(
		`SELECT t.*, b.status AS base_status,
			CASE WHEN a.base_key IS NULL THEN ${baseWeight} ELSE 1 END AS weight
		FROM task t
		JOIN work w ON w.work_id = t.work_id
		JOIN asset a ON a.work_id = t.work_id AND a.asset_key = t.ref_id
		LEFT JOIN asset b ON b.work_id = a.work_id AND b.asset_key = a.base_key
		WHERE t.kind = 'image' AND t.status = 'queued' AND w.status IN ('active', 'awaiting_confirm')
			AND (? IS NULL OR (t.work_id = ? AND w.status = 'active'))
			AND (a.base_key IS NULL OR b.status IN ('drawn', 'stale', 'placeholder'))
		ORDER BY t.priority DESC, t.seq`,
		workId,
		workId,
	)
	for (const task of queued) {
		if (slots < task.weight) break
		slots -= task.weight
		launch(
			task,
			() => runImage(task, task.base_status === 'placeholder', task.weight),
			task.weight,
		)
	}
}
