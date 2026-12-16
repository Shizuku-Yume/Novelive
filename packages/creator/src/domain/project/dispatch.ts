import type { DatabaseSync } from 'node:sqlite'
import type { InputRef } from '../../contract/refs'

export type ExecutionDemand = {
	executionId: string
	taskId: string
	workId: string
	batchId?: string
	sessionId?: string
	tailEntryId?: string
	inputRef: InputRef
}

export function recordExecution(
	db: DatabaseSync,
	demand: ExecutionDemand,
	intents: readonly string[],
): void {
	db.prepare(
		`INSERT INTO task_execution (
			execution_id,task_id,work_id,batch_id,session_id,tail_entry_id,input_ref,status,pending_intents
		) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
	).run(
		demand.executionId,
		demand.taskId,
		demand.workId,
		demand.batchId ?? null,
		demand.sessionId ?? null,
		demand.tailEntryId ?? null,
		JSON.stringify(demand.inputRef),
		JSON.stringify(intents),
	)
}

// 任务本身就是持久队列项。只有本次写入的全部文件都已落地，才能进入可调度集合。
// 另一连接也可能在打开工程；按执行身份条件更新，只有一个连接会得到派发回执。
export function dispatchExecutions(
	db: DatabaseSync,
	executionIds?: readonly string[],
): string[] {
	const rows = db
		.prepare(
			`UPDATE task_execution SET status = 'queued', pending_intents = NULL
		 WHERE status = 'pending'
		   AND (?1 IS NULL OR execution_id IN (SELECT value FROM json_each(?1)))
		   AND NOT EXISTS (
		     SELECT 1 FROM json_each(task_execution.pending_intents) AS required
		     JOIN file_write_intent AS intent ON intent.intent_id = required.value
		   )
		 RETURNING execution_id`,
		)
		.all({ 1: executionIds ? JSON.stringify(executionIds) : null })
	return rows.map((row) => String(row.execution_id))
}
