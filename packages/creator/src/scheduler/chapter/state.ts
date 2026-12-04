import { randomUUID } from 'node:crypto'
import type { IssueKind } from '../../contract/errors'
import type { SchedulerHost } from './host'
import { transaction } from './host'
import { type PauseReason, roles, type TaskRow } from './types'

export function transact(host: SchedulerHost, body: () => void) {
	transaction(host.db, body)
}

export function current(host: SchedulerHost, task: TaskRow) {
	return (
		!host.disposed && host.inflight.get(task.task_id)?.runId === task.run_id
	)
}

export function work(host: SchedulerHost, workId: string) {
	const row = host.get<{ status: string; pause_reason: PauseReason | null }>(
		'SELECT status, pause_reason FROM work WHERE work_id = ?',
		workId,
	)
	if (!row) throw new Error(`Unknown work ${workId}`)
	return { status: row.status, reason: row.pause_reason }
}

export function pauseReason(host: SchedulerHost, workId: string) {
	return work(host, workId).reason
}

export function setWork(
	host: SchedulerHost,
	workId: string,
	status: 'active' | 'awaiting_confirm' | 'paused' | 'done',
	reason: PauseReason | null,
) {
	host.exec(
		'UPDATE work SET status = ?, pause_reason = ? WHERE work_id = ?',
		status,
		reason,
		workId,
	)
}

export function requeueWork(host: SchedulerHost, workId: string) {
	host.exec(
		`UPDATE work SET status = 'queued', pause_reason = NULL,
		queue_pos = (SELECT MIN(queue_pos) - 1 FROM work) WHERE work_id = ?`,
		workId,
	)
	host.slot?.enqueueFirst()
}

export function step(
	host: SchedulerHost,
	task: TaskRow,
	purpose: string,
	started: number,
	status: 'completed' | 'failed',
	errorType?: string,
	errorMessage?: string,
	stepId?: string,
) {
	// stepId（IPC-09 步骤级运行身份，同时是 journal workflow_id 与
	// chapterRecord 事件 runId）落成行的主键：写/审稿/演出的每一次尝试
	// 一行、身份唯一。不在场时（draw 内部步骤、崩溃恢复补行）随机主键，
	// 不共享这个身份。OR IGNORE 护住唯一的双写边角：checkpoint 已把这次
	// 尝试落成 completed（finish() 直接写终态行），步骤随后才失败时
	// 不再插第二行——completed 是已落盘事实的诚实终态，与
	// checkpointCommitted 跳过落行的正常路径同一语义。
	host.exec(
		`INSERT OR IGNORE INTO run_step (step_id, run_id, seq, operation_name, role, purpose, status,
		error_type, error_message, started_at, ended_at)
		SELECT ?, ?, COALESCE(MAX(seq), 0) + 1, ?, ?, ?, ?, ?, ?, ?, ? FROM run_step WHERE run_id = ?`,
		stepId ?? randomUUID(),
		task.run_id,
		purpose === 'draw' ? 'generate_content' : 'chat',
		roles[purpose as keyof typeof roles],
		purpose,
		status,
		errorType ?? null,
		errorMessage ?? null,
		started,
		host.now(),
		task.run_id,
	)
}

/**
 * The structured issue kind rides in the run's JSON meta (keyed by step
 * purpose) so the contract layer never re-parses formatted messages.
 */
export function recordStepKind(
	host: SchedulerHost,
	task: TaskRow,
	purpose: string,
	kind: IssueKind,
) {
	if (!task.run_id) return
	host.exec(
		`UPDATE run SET meta = json_set(meta, '$.stepKinds.' || ?, ?) WHERE run_id = ?`,
		purpose,
		kind,
		task.run_id,
	)
}

/**
 * Soft step issues accumulate in the run meta as a JSON array per step
 * purpose. The step still completes; the flagging happens when the step
 * transaction closes (see runChapter), and `chapterIssue` surfaces the
 * details while the chapter waits on nothing.
 */
export function recordStepIssue(
	host: SchedulerHost,
	task: TaskRow,
	purpose: string,
	detail: string,
) {
	if (!task.run_id) return
	const row = host.get<{ meta: string }>(
		'SELECT meta FROM run WHERE run_id = ?',
		task.run_id,
	)
	const meta = JSON.parse(row?.meta ?? '{}') as {
		stepIssues?: Record<string, string[]>
	}
	const issues = meta.stepIssues ?? {}
	issues[purpose] = [...(issues[purpose] ?? []), detail]
	meta.stepIssues = issues
	host.exec(
		'UPDATE run SET meta = ? WHERE run_id = ?',
		JSON.stringify(meta),
		task.run_id,
	)
}

export function stepIssueReported(
	host: SchedulerHost,
	task: TaskRow,
	purpose: string,
) {
	if (!task.run_id) return false
	return !!host.get(
		`SELECT 1 FROM run WHERE run_id = ?
		AND json_type(meta, '$.stepIssues.' || ?) = 'array'
		AND json_array_length(json_extract(meta, '$.stepIssues.' || ?)) > 0`,
		task.run_id,
		purpose,
		purpose,
	)
}

export function endRunKind(
	host: SchedulerHost,
	task: TaskRow,
	kind: IssueKind,
) {
	if (!task.run_id) return
	host.exec(
		`UPDATE run SET meta = json_set(meta, '$.errorKind', ?) WHERE run_id = ?`,
		kind,
		task.run_id,
	)
}

export function endRun(
	host: SchedulerHost,
	task: TaskRow,
	status: 'done' | 'needs_attention' | 'interrupted',
	errorType?: string,
	errorMessage?: string,
) {
	host.exec(
		`UPDATE run SET status = ?, ended_at = ?, error_type = ?, error_message = ?
		WHERE run_id = ? AND status = 'running'`,
		status,
		host.now(),
		errorType ?? null,
		errorMessage ?? null,
		task.run_id,
	)
}
