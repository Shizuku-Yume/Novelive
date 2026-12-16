import { randomUUID } from 'node:crypto'
import type { InputRef } from '../../contract/refs'
import {
	type DomainProject,
	DomainProjectError,
	dispatchExecutions,
	type ExecutionDemand,
	recordExecution,
} from '../project'

interface ExecutionRow {
	execution_id: string
	task_id: string
	work_id: string
	batch_id: string | null
	session_id: string | null
	tail_entry_id: string | null
	input_ref: string
	status:
		| 'pending'
		| 'queued'
		| 'held'
		| 'running'
		| 'interrupted'
		| 'resumed'
		| 'delivered'
		| 'superseded'
	started_at: number | null
	interrupted_at: number | null
	interrupt_reason: string | null
	resume_ref: string | null
	resumes_execution_id: string | null
	finished_at: number | null
	result_ref: string | null
}

function execution(row: ExecutionRow) {
	return {
		executionId: row.execution_id,
		taskId: row.task_id,
		workId: row.work_id,
		batchId: row.batch_id,
		sessionId: row.session_id,
		tailEntryId: row.tail_entry_id,
		inputRef: JSON.parse(row.input_ref) as InputRef,
		status: row.status,
		startedAt: row.started_at,
		interruptedAt: row.interrupted_at,
		interruptReason: row.interrupt_reason,
		resumeRef: row.resume_ref,
		resumesExecutionId: row.resumes_execution_id,
		finishedAt: row.finished_at,
		resultRef: row.result_ref,
	}
}

export type TaskExecution = ReturnType<typeof execution>

export class ExecutionStore {
	constructor(private readonly project: DomainProject) {}

	get(executionId: string): TaskExecution {
		const row = this.project.database
			.prepare('SELECT * FROM task_execution WHERE execution_id = ?')
			.get(executionId) as ExecutionRow | undefined
		if (!row)
			throw new DomainProjectError('not_found', '找不到这次执行。', executionId)
		return execution(row)
	}

	create(demand: ExecutionDemand): TaskExecution {
		recordExecution(this.project.database, demand, [])
		dispatchExecutions(this.project.database, [demand.executionId])
		return this.get(demand.executionId)
	}

	hold(executionId: string): void {
		this.project.database
			.prepare(
				"UPDATE task_execution SET status = 'held' WHERE execution_id = ? AND status = 'queued'",
			)
			.run(executionId)
	}

	start(executionId: string): TaskExecution {
		const row = this.project.database
			.prepare(
				`UPDATE task_execution SET status = 'running', started_at = ?
			 WHERE execution_id = ? AND status IN ('queued','held') RETURNING *`,
			)
			.get(Date.now(), executionId) as ExecutionRow | undefined
		if (!row)
			throw new DomainProjectError(
				'conflict',
				'这次执行已开始或还不能开始。',
				executionId,
			)
		return execution(row)
	}

	deliver(executionId: string, resultRef?: string): void {
		const { changes } = this.project.database
			.prepare(
				`UPDATE task_execution SET status = 'delivered', result_ref = coalesce(?, result_ref), finished_at = ?
			 WHERE execution_id = ? AND status = 'running'`,
			)
			.run(resultRef ?? null, Date.now(), executionId)
		if (!changes)
			throw new DomainProjectError(
				'conflict',
				'这次执行已经结束，不能再交付。',
				executionId,
			)
	}

	private closeInterruption(executionId: string) {
		this.project.database
			.prepare(
				"UPDATE crew_item SET status='resolved' WHERE source_kind='interruption' AND source_id=? AND status='open' AND work_id=(SELECT work_id FROM task_execution WHERE execution_id=?)",
			)
			.run(executionId, executionId)
	}

	supersede(executionId: string) {
		const { changes } = this.project.database
			.prepare(
				"UPDATE task_execution SET status='superseded',finished_at=? WHERE execution_id=? AND status IN ('running','interrupted')",
			)
			.run(Date.now(), executionId)
		if (!changes)
			throw new DomainProjectError('conflict', '本次执行已结束。', executionId)
		this.closeInterruption(executionId)
	}

	interrupt(executionId: string, reason: string): void {
		this.project.store.runInTransaction(() => {
			const { changes } = this.project.database
				.prepare(
					`UPDATE task_execution SET status = 'interrupted', interrupted_at = ?,
				 interrupt_reason = ?, resume_ref = ? WHERE execution_id = ? AND status = 'running'`,
				)
				.run(Date.now(), reason, randomUUID(), executionId)
			if (changes)
				this.project.database
					.prepare(
						`UPDATE model_request SET state = 'unknown' WHERE execution_id = ? AND state IN ('requested','accepted')`,
					)
					.run(executionId)
		})
	}

	interruptSession(sessionId: string, reason: string): void {
		const rows = this.project.database
			.prepare(
				"SELECT execution_id FROM task_execution WHERE session_id = ? AND status = 'running'",
			)
			.all(sessionId)
		for (const row of rows) this.interrupt(String(row.execution_id), reason)
	}

	interruptedTurn(sessionId: string): string | undefined {
		const row = this.project.database
			.prepare(
				`SELECT execution_id, status FROM task_execution AS e
			 WHERE session_id = ?
			   AND EXISTS (SELECT 1 FROM model_request AS r WHERE r.execution_id = e.execution_id AND r.target_id = e.session_id)
			 ORDER BY rowid DESC LIMIT 1`,
			)
			.get(sessionId)
		return row?.status === 'interrupted' ? String(row.execution_id) : undefined
	}

	listResumeRefs(workId: string) {
		const rows = this.project.database
			.prepare(
				`SELECT * FROM task_execution WHERE work_id = ? AND status = 'interrupted'
			 ORDER BY interrupted_at, rowid`,
			)
			.all(workId) as unknown as ExecutionRow[]
		return rows.map((row) => ({
			taskId: row.task_id,
			executionId: row.execution_id,
			sessionId: row.session_id,
			tailEntryId: row.tail_entry_id,
			reason: row.interrupt_reason,
			lastResult: row.result_ref,
			resumeRef: row.resume_ref,
		}))
	}

	// 只有真正开始时替换旧的恢复入口。冻结输入来自原执行，不重新加载文档。
	resume(executionId: string, nextId: string = randomUUID()): TaskExecution {
		return this.project.store.runInTransaction(() => {
			const now = Date.now()
			const { changes } = this.project.database
				.prepare(
					`UPDATE task_execution SET status = 'resumed', finished_at = ?
				 WHERE execution_id = ? AND status = 'interrupted'`,
				)
				.run(now, executionId)
			if (!changes)
				throw new DomainProjectError(
					'conflict',
					'这次执行已接续或不在中断状态。',
					executionId,
				)
			this.project.database
				.prepare(
					`INSERT INTO task_execution (
				   execution_id,task_id,task_kind,target_id,dependency_ids,work_id,batch_id,session_id,tail_entry_id,input_ref,
                   status, started_at, resumes_execution_id, result_ref
				 ) SELECT ?,task_id,task_kind,target_id,dependency_ids,work_id,batch_id,session_id,tail_entry_id,input_ref,
				   'running', ?, execution_id, result_ref FROM task_execution WHERE execution_id = ?`,
				)
				.run(nextId, now, executionId)
			this.closeInterruption(executionId)
			return this.get(nextId)
		})
	}
}
