import type { ImageJobResult } from '@novelive/format/model'
import type { IssueKind } from '../../contract/errors'
import { spriteFrameIssue } from '../../pipeline/art/check'
import { attempt } from './attempt'
import { budgetRefusal, failureKind } from './failure-kind'
import type { SchedulerHost } from './host'
import { maybePublish } from './publish'
import { flagFromImage } from './staging'
import { current, endRun, endRunKind, setWork, transact, work } from './state'
import {
	basePlaceholderIssue,
	type DrawJob,
	ProductionTaskError,
	type TaskRow,
} from './types'

/** Draw executor: run one image task and settle its outcome into the task graph. */
export async function runImage(
	host: SchedulerHost,
	task: TaskRow,
	basePlaceholder: boolean,
	candidateCount: number,
) {
	const asset = host.get<{ kind: DrawJob['kind']; base_key: string | null }>(
		'SELECT kind, base_key FROM asset WHERE work_id = ? AND asset_key = ?',
		task.work_id,
		task.ref_id,
	)
	if (!asset) return
	const job: DrawJob = {
		assetId: task.ref_id,
		kind: asset.kind,
		...(asset.base_key ? { baseAssetId: asset.base_key } : {}),
	}
	const result = await attempt(
		host,
		task,
		'draw',
		async (desensitized, signal) =>
			basePlaceholder
				? host.worker.placeholder(job, basePlaceholderIssue, signal)
				: (await host.worker.isDrawn(task.work_id, job))
					? ({ status: 'drawn' } as const)
					: host.worker.draw(job, {
							workId: task.work_id,
							desensitized,
							resumingBudget: task.error_type === 'budget_paused',
							replacePlaceholder:
								task.error_type === 'placeholder' ||
								task.error_type === 'portrait_framing',
							framingRecovery: task.framingRecovery,
							candidateCount,
							signal,
						}),
	)
	if (!result) return
	let outcome: ImageJobResult
	let reason:
		| 'budget_paused'
		| 'reasoning_limit'
		| 'portrait_framing'
		| undefined
	// The creator-facing kind of the failure, when there is one.
	let errorKind: IssueKind | undefined
	if (result.ok) {
		outcome = result.value
		if (
			outcome.status === 'unsupported' &&
			outcome.issue === spriteFrameIssue
		) {
			reason = 'portrait_framing'
			errorKind = 'portrait_framing'
		}
	} else if (budgetRefusal(result.error)) {
		outcome = { status: 'unsupported', issue: result.error.message }
		reason = 'budget_paused'
		errorKind = 'budget_paused'
	} else if (
		result.error instanceof ProductionTaskError &&
		result.error.kind === 'reasoning_limit'
	) {
		outcome = { status: 'unsupported', issue: result.error.message }
		reason = 'reasoning_limit'
		errorKind = 'reasoning_limit'
	} else {
		errorKind = failureKind(result.error)
		const signal = host.inflight.get(task.task_id)?.controller.signal
		if (!signal) return
		try {
			outcome = await host.worker.placeholder(job, result.error.message, signal)
		} catch (error) {
			// Draw-failure boundary: a placeholder that itself fails must still
			// surface as a typed outcome — the asset pauses the work as unsupported
			// with the placeholder failure as the visible issue.
			if (error instanceof Error) {
				outcome = { status: 'unsupported', issue: error.message }
			} else {
				throw error
			}
		}
		if (!current(host, task)) return
		if (
			outcome.status === 'placeholder' &&
			outcome.issue === spriteFrameIssue
		) {
			// A framing-exhausted placeholder is a framing recovery in progress:
			// the persisted reason and the structured kind must agree so both the
			// requeue classification (meta.errorKind) and the draw re-entry
			// (task/run error_type) treat it as the same outcome.
			errorKind = 'portrait_framing'
			reason = 'portrait_framing'
		}
	}
	const published: { workId: string; chapterId: string }[] = []
	transact(host, () => {
		settleImage(
			host,
			task,
			outcome.status,
			'issue' in outcome ? outcome.issue : undefined,
			outcome.status === 'placeholder' ? (reason ?? outcome.reason) : reason,
			errorKind,
			published,
		)
		if (outcome.status === 'needs_attention' && outcome.candidates?.length)
			host.exec(
				`UPDATE run SET meta = json_set(meta, '$.attentionCandidates', json(?)) WHERE run_id = ?`,
				JSON.stringify(outcome.candidates),
				task.run_id,
			)
		host.inflight.delete(task.task_id)
	})
	// chapter.changed only after the commit: firing inside the transaction
	// body would broadcast a false invalidation if the commit failed.
	for (const target of published)
		host.onPublish?.(target.workId, target.chapterId)
}

function settleImage(
	host: SchedulerHost,
	task: TaskRow,
	outcome: ImageJobResult['status'],
	issue?: string,
	reason?:
		| 'matting_unavailable'
		| 'budget_paused'
		| 'reasoning_limit'
		| 'portrait_framing',
	errorKind?: IssueKind,
	published: { workId: string; chapterId: string }[] = [],
) {
	const terminal = outcome === 'unsupported' || outcome === 'needs_attention'
	const assetStatus = outcome === 'unsupported' ? 'failed' : outcome
	host.exec(
		`UPDATE asset SET status = ?, draw_count = draw_count + ?
		WHERE work_id = ? AND asset_key = ?`,
		assetStatus,
		outcome === 'drawn' ? 1 : 0,
		task.work_id,
		task.ref_id,
	)
	host.exec(
		`UPDATE task SET status = ?, error_type = ?, ended_at = ?,
		done_once = CASE WHEN ? = 'done' THEN 1 ELSE done_once END WHERE task_id = ?`,
		terminal ? 'needs_attention' : 'done',
		outcome === 'drawn'
			? null
			: reason && reason !== 'matting_unavailable'
				? reason
				: outcome,
		host.now(),
		terminal ? 'needs_attention' : 'done',
		task.task_id,
	)
	endRun(
		host,
		task,
		terminal ? 'needs_attention' : 'done',
		outcome === 'drawn' ? undefined : (reason ?? outcome),
		issue,
	)
	if (outcome !== 'drawn')
		endRunKind(
			host,
			task,
			errorKind ??
				(outcome === 'needs_attention'
					? 'image_needs_pick'
					: outcome === 'placeholder' && reason === 'matting_unavailable'
						? 'matting_unavailable'
						: outcome === 'placeholder'
							? 'placeholder'
							: 'unknown'),
		)
	const dependents = host.all<{ task_id: string }>(
		"SELECT d.task_id FROM task_dep d JOIN task t ON t.task_id = d.task_id WHERE d.depends_on = ? AND t.kind = 'chapter'",
		task.task_id,
	)
	for (const { task_id } of dependents) {
		flagFromImage(host.db, task_id, task.work_id, outcome)
		const target = maybePublish(host, task_id)
		if (target) published.push(target)
	}
	if (outcome === 'unsupported') {
		const workRow = work(host, task.work_id)
		if (
			['active', 'queued'].includes(workRow.status) ||
			(reason === 'budget_paused' && workRow.reason === 'image_unsupported')
		)
			setWork(
				host,
				task.work_id,
				'paused',
				reason === 'budget_paused' ? reason : 'image_unsupported',
			)
	}
}
