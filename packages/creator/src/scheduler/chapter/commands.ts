import type { DatabaseSync } from 'node:sqlite'
import type { ImageQueueItem } from '@novelive/format/model'
import type { ProductionSnapshot } from '../../contract/production'
import {
	productionCheckpointCommitted,
	requeuePickedAsset,
} from '../../project/production-checkpoint'
import {
	requeueRecoverablePlaceholders,
	restageOversizedChapters,
	resumeWork,
} from './graph'
import type { SchedulerHost } from './host'
import { pump } from './pump'
import { interrupt } from './recovery'
import { snapshot } from './snapshot'
import { addDependency, ensureImageTask, insertTask } from './staging'
import { pauseReason, requeueWork, setWork, transact, work } from './state'
import type { TaskRow } from './types'

/**
 * Commit boundary & approval: every creator-facing command is one transaction
 * boundary that mutates the task graph, then kicks the dispatch loop.
 */
export function start(
	host: SchedulerHost,
	workId: string,
	chapterIds: readonly string[],
	visual: readonly ImageQueueItem[] = [],
): ProductionSnapshot {
	transact(host, () => {
		// Idempotent commit boundary (DEFECT-1): a stopped preparation leg can
		// still reach this command after the relaunch already committed the
		// same chapters — the PRIMARY KEY must never be able to poison a run.
		// The insert below is one transaction, so rows for the work exist
		// either completely or not at all; when they exist, this execution is
		// the stale duplicate and every side effect below already happened
		// under the first — re-staging anything would regress the work state.
		if (host.get('SELECT 1 FROM chapter WHERE work_id = ? LIMIT 1', workId))
			return
		let previous: string | undefined
		chapterIds.forEach((chapterId, index) => {
			const first = index === 0 ? 1 : 0
			host.exec(
				'INSERT INTO chapter (work_id, chapter_id, ord, prioritized) VALUES (?, ?, ?, ?)',
				workId,
				chapterId,
				index + 1,
				first,
			)
			const taskId = insertTask(
				host.db,
				workId,
				'chapter',
				chapterId,
				host.now(),
				first,
			)
			if (previous) addDependency(host.db, taskId, previous, true)
			previous = taskId
		})
		for (const item of visual)
			ensureImageTask(host.db, workId, item, host.now())
		setWork(host, workId, 'awaiting_confirm', 'confirm_visual')
	})
	pump(host)
	return snapshot(host, workId)
}

export function confirmVisual(
	host: SchedulerHost,
	workId: string,
): ProductionSnapshot {
	if (pauseReason(host, workId) === 'confirm_visual') {
		resumeWork(host, workId)
		pump(host)
	}
	return snapshot(host, workId)
}

export function continueWork(
	host: SchedulerHost,
	workId: string,
): ProductionSnapshot {
	const workRow = work(host, workId)
	if (
		workRow.status === 'awaiting_confirm' &&
		workRow.reason === 'confirm_first'
	) {
		let repaired = false
		transact(host, () => {
			repaired = requeueRecoverablePlaceholders(host, workId)
			if (repaired) requeueWork(host, workId)
		})
		if (!repaired) resumeWork(host, workId)
	} else if (
		workRow.status === 'paused' &&
		workRow.reason !== 'chapter_failed'
	) {
		transact(host, () => {
			restageOversizedChapters(host, workId)
			host.exec(
				`UPDATE chapter SET flagged = 0 WHERE work_id = ? AND chapter_id IN
				(SELECT ref_id FROM task WHERE work_id = ? AND kind = 'chapter' AND status = 'needs_attention' AND error_type = 'budget_paused')`,
				workId,
				workId,
			)
			host.exec(
				`UPDATE task SET status = 'queued'
				WHERE work_id = ? AND kind = 'chapter' AND status = 'needs_attention' AND error_type = 'budget_paused'`,
				workId,
			)
			for (const task of host.all<{ task_id: string; ref_id: string }>(
				`SELECT task_id, ref_id FROM task
				WHERE work_id = ? AND kind = 'image' AND status = 'needs_attention'
				AND COALESCE(error_type, '') <> 'needs_attention'`,
				workId,
			)) {
				host.exec(
					`UPDATE task SET status = 'queued', attempts = 0,
					desensitized = CASE WHEN error_type IN ('reasoning_limit', 'budget_paused') THEN desensitized ELSE 0 END,
					error_type = CASE WHEN error_type IN ('budget_paused', 'portrait_framing') THEN error_type END WHERE task_id = ?`,
					task.task_id,
				)
				host.exec(
					"UPDATE asset SET status = 'pending' WHERE work_id = ? AND asset_key = ?",
					workId,
					task.ref_id,
				)
			}
			requeueRecoverablePlaceholders(host, workId)
			requeueWork(host, workId)
		})
	}
	pump(host)
	return snapshot(host, workId)
}

export function stop(host: SchedulerHost, workId: string) {
	let cancelledQueued = 0
	let abortedRunning = 0
	transact(host, () => {
		cancelledQueued = Number(
			host.exec(
				"UPDATE task SET status = 'cancelled' WHERE work_id = ? AND status = 'queued'",
				workId,
			).changes,
		)
		for (const task of host.all<TaskRow>(
			"SELECT * FROM task WHERE work_id = ? AND status = 'running'",
			workId,
		)) {
			interrupt(host, task)
			abortedRunning++
		}
		const workRow = work(host, workId)
		if (workRow.status === 'active' || workRow.status === 'queued') {
			setWork(host, workId, 'paused', 'stopped')
		}
	})
	pump(host)
	return {
		workId,
		mode: 'immediate' as const,
		cancelledQueued,
		abortedRunning,
	}
}

export function prioritizeChapter(
	host: SchedulerHost,
	workId: string,
	chapterId: string,
): ProductionSnapshot {
	transact(host, () => {
		host.exec(
			'UPDATE chapter SET prioritized = 1 WHERE work_id = ? AND chapter_id = ?',
			workId,
			chapterId,
		)
		host.exec(
			"UPDATE task SET priority = MAX(priority, 1) WHERE work_id = ? AND kind = 'chapter' AND ref_id = ?",
			workId,
			chapterId,
		)
	})
	pump(host)
	return snapshot(host, workId)
}

/**
 * Undo 优先制作: clear the row badge and drop the task priority back to the
 * neutral band. Re-prioritizing later still works — prioritization is a
 * toggle, not a one-way door (PROD-7).
 */
export function unprioritizeChapter(
	host: SchedulerHost,
	workId: string,
	chapterId: string,
): ProductionSnapshot {
	const chapter = host.get(
		'SELECT 1 FROM chapter WHERE work_id = ? AND chapter_id = ?',
		workId,
		chapterId,
	)
	if (!chapter) throw { code: 'not_found', message: '制作队列中找不到这一章' }
	transact(host, () => {
		host.exec(
			'UPDATE chapter SET prioritized = 0 WHERE work_id = ? AND chapter_id = ?',
			workId,
			chapterId,
		)
		host.exec(
			"UPDATE task SET priority = 0 WHERE work_id = ? AND kind = 'chapter' AND ref_id = ?",
			workId,
			chapterId,
		)
	})
	pump(host)
	return snapshot(host, workId)
}

export function retryChapter(
	host: SchedulerHost,
	workId: string,
	chapterId: string,
): ProductionSnapshot {
	const task = host.get<TaskRow>(
		"SELECT * FROM task WHERE work_id = ? AND kind = 'chapter' AND ref_id = ? AND status = 'needs_attention'",
		workId,
		chapterId,
	)
	if (!task) {
		// TR-4 诚实约束：只有真正失败的章节（needs_attention）能重跑。
		// 静默成功会让界面翻过来说「已重新排队」而实际上什么都没有发生——
		// 章节已经做完、正在制作或从未入队时，必须如实报错。
		const existing = host.get<TaskRow>(
			"SELECT * FROM task WHERE work_id = ? AND kind = 'chapter' AND ref_id = ?",
			workId,
			chapterId,
		)
		if (!existing)
			throw { code: 'not_found', message: '制作队列中找不到这一章' }
		throw {
			code: 'invalid_config',
			message: '这一章不在可重跑状态，请刷新后再试',
		}
	}
	transact(host, () => {
		host.exec(
			`UPDATE task SET status = 'queued', attempts = 0, desensitized = 0, error_type = NULL,
				priority = (SELECT MAX(priority) + 1 FROM task WHERE work_id = ? AND kind = 'chapter')
				WHERE task_id = ?`,
			workId,
			task.task_id,
		)
		host.exec(
			'UPDATE chapter SET flagged = 0 WHERE work_id = ? AND chapter_id = ?',
			workId,
			chapterId,
		)
		if (pauseReason(host, workId) === 'chapter_failed') {
			resumeWork(host, workId)
		}
	})
	pump(host)
	return snapshot(host, workId)
}

/**
 * Human pick of one persisted candidate for a review-exhausted base asset.
 * The worker validates and installs the candidate bytes (registry → drawn);
 * the image task is then requeued and short-circuits to `drawn`, which
 * releases the dependent variant/expression tasks on the next pump.
 */
export async function pickAssetCandidate(
	host: SchedulerHost,
	workId: string,
	assetId: string,
	candidateId: string,
): Promise<ProductionSnapshot> {
	const row = host.get<{ task_id: string; run_id: string | null }>(
		`SELECT t.task_id, t.run_id FROM task t JOIN asset a ON a.work_id = t.work_id AND a.asset_key = t.ref_id
		WHERE t.work_id = ? AND t.kind = 'image' AND t.ref_id = ?
		AND t.status = 'needs_attention' AND t.error_type = 'needs_attention'
		AND a.status = 'needs_attention'`,
		workId,
		assetId,
	)
	if (!row)
		throw {
			code: 'stale_revision',
			message: '这张素材不在待挑选状态，请刷新后重试。',
		}
	await host.worker.pickAssetCandidate(
		workId,
		assetId,
		candidateId,
		row.run_id === null
			? undefined
			: {
					taskId: row.task_id,
					runId: row.run_id,
					startedAt: host.now(),
				},
	)
	if (!productionCheckpointCommitted(host.db, row.task_id, row.run_id, 'pick'))
		transact(host, () => requeuePickedAsset(host.db, row.task_id))
	pump(host)
	return snapshot(host, workId)
}

export function redoChapter(
	host: SchedulerHost,
	workId: string,
	chapterId: string,
	commitApproval?: (db: DatabaseSync) => void,
): ProductionSnapshot {
	const task = host.get<TaskRow>(
		"SELECT * FROM task WHERE work_id = ? AND kind = 'chapter' AND ref_id = ?",
		workId,
		chapterId,
	)
	if (!task) throw { code: 'not_found', message: '制作队列中找不到这一章' }
	if (task.status === 'running')
		throw { code: 'stale_revision', message: '这一章正在制作，请稍后重做' }
	const workRow = work(host, workId)
	const first = host.get<{ chapter_id: string }>(
		'SELECT chapter_id FROM chapter WHERE work_id = ? ORDER BY ord LIMIT 1',
		workId,
	)?.chapter_id
	if (
		workRow.status === 'awaiting_confirm' &&
		!(
			workRow.reason === 'confirm_first' &&
			first === chapterId &&
			task.status === 'done'
		)
	)
		throw { code: 'invalid_config', message: '请先处理确认点，再重做章节' }
	transact(host, () => {
		host.exec(
			`UPDATE task SET status = 'queued', phase = 'queued', attempts = 0, desensitized = 0,
			error_type = NULL, priority = (SELECT MAX(priority) + 1 FROM task WHERE work_id = ? AND kind = 'chapter')
			WHERE task_id = ?`,
			workId,
			task.task_id,
		)
		host.exec(
			"UPDATE chapter SET flagged = 0, user_state = 'waiting' WHERE work_id = ? AND chapter_id = ?",
			workId,
			chapterId,
		)
		if (workRow.status === 'awaiting_confirm') resumeWork(host, workId)
		if (workRow.status === 'done') requeueWork(host, workId)
		else if (
			workRow.reason === 'chapter_failed' &&
			!host.get(
				"SELECT 1 FROM task WHERE work_id = ? AND kind = 'chapter' AND status = 'needs_attention'",
				workId,
			)
		)
			resumeWork(host, workId)
		commitApproval?.(host.db)
	})
	pump(host)
	return snapshot(host, workId)
}
