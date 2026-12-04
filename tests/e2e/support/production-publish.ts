import type { Page } from '@playwright/test'

/**
 * Chapter-publication simulation for player e2e specs (IPC-13).
 *
 * The player waits for the next chapter purely event-driven: it reacts to
 * `production.snapshot` work events, never polls. In the real product the
 * running production session is the only writer of `chapter.user_state` and
 * always emits the snapshot when a chapter publishes, so the event path is
 * complete. These specs cannot run real production (replay strict, no model
 * cassettes for the seeded projects), so they write the end state directly
 * into project.db — the same rows the scheduler writes — and then trigger
 * the re-read through the product's real command surface:
 * `production.get` opens the work's production session (exactly what
 * visiting the production page does), which computes the snapshot live from
 * the database and emits it. Every assertion on the player itself is
 * unchanged: the overlay, the ready button and the playback are driven by
 * the real event path end to end.
 *
 * For the emitted snapshot to be truthful the seed must be representative:
 * the scheduler always writes a chapter row together with its task row
 * (queue.start; the import path in share/project.ts mirrors this with
 * done/done rows), so `seedChapterTaskRows` must accompany any direct
 * `INSERT INTO chapter`. A chapter row without a task row is a shape the
 * product never produces, and the snapshot honestly cannot derive a state
 * for it.
 */
export async function triggerProductionSnapshot(
	page: Page,
	workId: string,
): Promise<void> {
	await page.evaluate(async (id) => {
		await window.novelive.call('production.get', { workId: id }).promise
	}, workId)
}

/**
 * Writes the done/done chapter-task rows the scheduler (and the package
 * import path) persist for finished chapters, one per chapter id. Required
 * for the production snapshot to reflect direct `INSERT INTO chapter` seeds
 * — see the comment above.
 */
export function seedChapterTaskRows(
	database: {
		prepare(sql: string): { run(...args: unknown[]): unknown }
	},
	workId: string,
	chapterIds: readonly string[],
): void {
	for (const [index, chapterId] of chapterIds.entries())
		database
			.prepare(
				`INSERT OR IGNORE INTO task (task_id, work_id, kind, ref_id, status, phase, seq, priority, attempts, desensitized, created_at)
				VALUES (?, ?, 'chapter', ?, 'done', 'done', ?, 0, 0, 0, 0)`,
			)
			.run(`${workId}-task-${chapterId}`, workId, chapterId, 1000 + index)
}
