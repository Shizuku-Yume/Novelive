import type { RoleSessionRuntime } from '../../../agent-runtime'
import { approveImageRetry } from '../../../domain/assets'
import {
	ExecutionStore,
	type ModelRequest,
	productionOwnerJoin,
	readModelRequest,
	resolveModelRequest,
} from '../../../domain/execution'
import { upsertItem } from '../../../domain/items'
import { type DomainProject, DomainProjectError } from '../../../domain/project'
import { reviewRecoveryKind } from '../review-recovery'

export type VerifyRequest = (input: {
	workId: string
	requestKey: string
	providerRef: string
	targetId: string
}) => Promise<string | undefined>

// 查凭据不发模型请求。供应方不可达也不能当作未受理或让整个书库打不开。
async function verifyReceipt(
	project: DomainProject,
	workId: string,
	request: ModelRequest,
	verify?: VerifyRequest,
) {
	const { requestKey, targetId } = request
	let unavailable = false
	const checked = await resolveModelRequest(
		project,
		requestKey,
		verify
			? async (providerRef) => {
					try {
						return (
							(
								await verify({ workId, requestKey, providerRef, targetId })
							)?.trim() || undefined
						)
					} catch {
						unavailable = true
						return undefined
					}
				}
			: undefined,
	)
	if (checked.state === 'unknown')
		project.database
			.prepare(
				'UPDATE model_request SET verification_unavailable=? WHERE request_key=?',
			)
			.run(Number(unavailable), requestKey)
	return checked
}

function applyDelivery(
	project: DomainProject,
	workId: string,
	request: ModelRequest,
) {
	const { requestKey, executionId, resultRef } = request
	const db = project.database
	db.prepare(
		"UPDATE crew_item SET status='resolved' WHERE work_id=? AND source_kind='request' AND source_id=? AND status='open'",
	).run(workId, requestKey)
	// 一次回合可多次调用模型；前一工具轮的凭据不等于本次执行已经交付。
	const delivered = db
		.prepare(`UPDATE task_execution SET status='delivered',result_ref=?,finished_at=?
 WHERE work_id=? AND execution_id=? AND status IN ('running','interrupted')
 AND (SELECT request_key FROM model_request WHERE execution_id=? ORDER BY rowid DESC LIMIT 1)=?
 AND NOT EXISTS(SELECT 1 FROM model_request WHERE execution_id=? AND state IN ('requested','accepted','unknown'))
 RETURNING session_id,task_kind`)
		.get(
			resultRef,
			Date.now(),
			workId,
			executionId,
			executionId,
			requestKey,
			executionId,
		)
	if (!delivered) return
	db.prepare(
		"UPDATE crew_item SET status='resolved' WHERE work_id=? AND source_kind='interruption' AND source_id=? AND status='open'",
	).run(workId, executionId)
	if (delivered.session_id)
		db.prepare(`UPDATE session SET status='idle' WHERE work_id=? AND session_id=? AND status IN ('running','interrupted')
  AND NOT EXISTS(SELECT 1 FROM task_execution WHERE session_id=? AND status IN ('running','interrupted'))`).run(
			workId,
			delivered.session_id,
			delivered.session_id,
		)
	if (delivered.task_kind)
		db.prepare(`UPDATE work SET production_requested=0,resume_required=0,resume_chapter_id=NULL,
  status=CASE WHEN manual_stop THEN 'paused' ELSE 'done' END,queue_reason=CASE WHEN manual_stop THEN queue_reason END
  WHERE work_id=? AND NOT EXISTS(SELECT 1 FROM task_execution WHERE work_id=? AND task_kind IS NOT NULL AND status IN ('queued','held','running','interrupted'))`).run(
			workId,
			workId,
		)
}

export function indexInterruptions(
	project: DomainProject,
	workId: string,
	running: ReadonlySet<string> = new Set(),
) {
	const db = project.database
	const interrupted = db
		.prepare(`SELECT e.execution_id,e.task_id,e.session_id,e.task_kind,e.input_ref,owner.task_id AS production_task,r.request_key,r.verification_unavailable
    FROM task_execution e ${productionOwnerJoin}
    LEFT JOIN model_request r ON r.execution_id=e.execution_id AND r.state='unknown' AND r.retry_approved_at IS NULL
    WHERE e.work_id=? AND e.status='interrupted'`)
		.all(workId)
	for (const row of interrupted) {
		const knownTask = row.production_task !== null
		const unknown = row.request_key !== null
		if (knownTask && running.has(String(row.execution_id)))
			db.prepare(
				"UPDATE work SET resume_required=1,status=CASE WHEN manual_stop THEN 'paused' ELSE 'needs_attention' END WHERE work_id=?",
			).run(workId)
		if (!knownTask && !unknown) continue
		if (
			!unknown &&
			db
				.prepare(
					"SELECT 1 FROM crew_item JOIN json_each(blocked_ids) WHERE work_id=? AND source_kind=? AND status IN ('open','in_progress') AND value=?",
				)
				.get(workId, reviewRecoveryKind, row.task_id)
		)
			continue
		const id = String(unknown ? row.request_key : row.execution_id)
		const sessionId = row.session_id ? String(row.session_id) : undefined
		const chapterId = (
			JSON.parse(String(row.input_ref)) as { chapterId?: string }
		).chapterId
		const reason = unknown
			? row.verification_unavailable
				? '暂时无法核实供应方凭据，模型结果不明'
				: '模型结果不明'
			: '制作中断'
		const existing = db
			.prepare(
				'SELECT reason,status FROM crew_item WHERE work_id=? AND item_id=?',
			)
			.get(workId, id)
		if (existing?.reason === reason && existing.status === 'open') continue
		upsertItem(project, {
			workId,
			itemId: id,
			sourceKind: unknown ? 'request' : 'interruption',
			sourceId: id,
			status: 'open',
			priority: 2,
			createdAt: Date.now(),
			blockingScope: unknown && knownTask ? 'task' : 'none',
			blockedIds: [String(row.production_task ?? row.task_id)],
			target: { kind: 'execution', id: String(row.execution_id), revision: 1 },
			reason,
			impact: unknown ? '未核实交付前不会自动重发。' : '从本次执行继续。',
			ownerRoute: {
				workId,
				itemId: id,
				view: sessionId ? 'session' : 'queue',
				sessionId,
				chapterId,
			},
			actions: [unknown ? (knownTask ? 'retry' : 'review') : 'resume'],
			sessionId,
			chapterId,
		})
	}
}

export async function recoverProduction(
	project: DomainProject,
	workId: string,
	runtime: RoleSessionRuntime,
	verify?: VerifyRequest,
) {
	const db = project.database
	const executions = new ExecutionStore(project)
	const running = new Set(
		db
			.prepare(
				"SELECT execution_id FROM task_execution WHERE work_id=? AND status='running'",
			)
			.all(workId)
			.map((r) => String(r.execution_id)),
	)
	const requests = db
		.prepare(`SELECT r.request_key FROM model_request r JOIN task_execution e USING(execution_id)
 WHERE e.work_id=? AND r.state!='rejected' AND r.retry_approved_at IS NULL AND e.status IN ('running','interrupted') ORDER BY r.rowid`)
		.all(workId)
	const deliveries: ModelRequest[] = []
	for (const row of requests) {
		const request = readModelRequest(project, String(row.request_key))
		if (!request)
			throw new DomainProjectError('not_found', '找不到恢复所需的模型请求。')
		const checked = await verifyReceipt(project, workId, request, verify)
		if (checked.state === 'delivered') deliveries.push(checked)
	}
	project.store.runInTransaction(() => {
		for (const request of deliveries) applyDelivery(project, workId, request)
	})
	await runtime.recoverOnStartup(workId)
	project.store.runInTransaction(() => {
		for (const id of running) executions.interrupt(id, 'process_exit')
		indexInterruptions(project, workId, running)
	})
}

export async function requestExplicitRetry(
	project: DomainProject,
	input: { workId: string; requestKey: string; executionId: string },
	verify?: VerifyRequest,
) {
	const { workId, requestKey, executionId } = input
	const db = project.database
	return project.locks.withLock(`request:${requestKey}`, async () => {
		const valid = () =>
			db
				.prepare(`SELECT owner.execution_id AS owner_id FROM model_request r JOIN task_execution e USING(execution_id)
   ${productionOwnerJoin} WHERE e.work_id=? AND e.execution_id=? AND r.request_key=? AND r.state='unknown'
  AND e.status='interrupted' AND r.retry_approved_at IS NULL AND owner.execution_id IS NOT NULL`)
				.get(workId, executionId, requestKey)
		const request = readModelRequest(project, requestKey)
		if (!request || !valid())
			throw new DomainProjectError(
				'conflict',
				'本次请求已处理或不属于该制作执行。',
			)
		const checked = await verifyReceipt(project, workId, request, verify)
		return project.store.runInTransaction(() => {
			if (checked.state === 'delivered') {
				applyDelivery(project, workId, checked)
				return 'delivered'
			}
			const owner = valid()
			if (!owner)
				throw new DomainProjectError('conflict', '此请求已核实或已提交重试。')
			// 只授权这个原请求的后继执行，不把旧请求的结果改写成已知拒绝。
			db.prepare(
				'UPDATE model_request SET retry_approved_at=? WHERE execution_id=? AND request_key=?',
			).run(Date.now(), executionId, requestKey)
			db.prepare(
				"UPDATE crew_item SET status='resolved' WHERE work_id=? AND source_kind='request' AND source_id=?",
			).run(workId, requestKey)
			approveImageRetry(
				project,
				workId,
				requestKey,
				request.targetId,
				String(owner.owner_id),
			)
			return 'retry'
		})
	})
}
