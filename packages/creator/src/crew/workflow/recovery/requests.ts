import {
	continuationEntries,
	continuationExecutionIds,
	type RoleSessionRuntime,
} from '../../../agent-runtime'
import { approveImageRetry, workAssetLabel } from '../../../domain/assets'
import {
	ExecutionStore,
	type ModelRequest,
	pendingRequests,
	readModelRequest,
	recoveryEntries,
	resolveModelRequest,
} from '../../../domain/execution'
import { finishItem, upsertItem } from '../../../domain/items'
import { type DomainProject, DomainProjectError } from '../../../domain/project'
import { readBatch, stillCurrent } from '../../../domain/rework'
import { reviewRecoveryKind } from '../review-recovery'

export type VerifyRequest = (input: {
	workId: string
	requestKey: string
	providerRef: string
	targetId: string
}) => Promise<string | undefined>

// 查凭据不发模型请求。供应方不可达也不能当作未受理或让整个书库打不开。
function verifyReceipt(
	project: DomainProject,
	workId: string,
	{ requestKey, targetId }: ModelRequest,
	verify?: VerifyRequest,
) {
	return resolveModelRequest(
		project,
		requestKey,
		verify &&
			(async (providerRef) => {
				const receipt = await verify({
					workId,
					requestKey,
					providerRef,
					targetId,
				}).catch(() => undefined)
				return receipt?.trim() || undefined
			}),
	)
}

function applyDelivery(
	project: DomainProject,
	workId: string,
	request: ModelRequest,
) {
	const { requestKey, executionId, resultRef, targetId } = request
	const db = project.database
	db.prepare(
		"UPDATE crew_item SET status='resolved' WHERE work_id=? AND source_kind='request' AND source_id=? AND status='open'",
	).run(workId, requestKey)
	const execution = new ExecutionStore(project).get(executionId)
	if (execution.sessionId === targetId) {
		// 落笔回复已经付费，但可能还在等章节锁、校验或写回。交给编剧接续本地提交。
		const session = project.store.getSession(targetId)
		if (
			session?.role === 'writer' &&
			session.progress?.phase === 'writing' &&
			session.progress.taskId === execution.taskId
		)
			return
		const scope = continuationExecutionIds(project, targetId, executionId)
		const { unconsumed } = continuationEntries(
			project.store.listSessionEntries(targetId),
			scope,
		)
		if (
			unconsumed.some(
				(entry) => entry.executionId && scope.has(entry.executionId),
			)
		)
			return
	}
	// 文本回合的请求回执可能只证明模型发出了工具调用。工具结果即使已落盘，
	// 也要留给原回合接续；只有该请求自己的最终助手回复才算交付。
	const delivered = db
		.prepare(`UPDATE task_execution SET status='delivered',result_ref=?,finished_at=?
 WHERE work_id=? AND execution_id=? AND status IN ('running','interrupted')
 AND (SELECT request_key FROM model_request WHERE execution_id=? ORDER BY rowid DESC LIMIT 1)=?
 AND NOT EXISTS(SELECT 1 FROM model_request WHERE execution_id=? AND state IN ('requested','accepted','unknown'))
 AND (session_id IS NOT ? OR EXISTS (
  SELECT 1 FROM session_entry m WHERE m.entry_id=? AND m.session_id=task_execution.session_id
  AND m.execution_id=task_execution.execution_id AND m.kind='message' AND m.actor='assistant'
  AND json_extract(m.content_json,'$.message.stopReason')='stop'
 ))
 RETURNING session_id,task_kind`)
		.get(
			resultRef,
			Date.now(),
			workId,
			executionId,
			executionId,
			requestKey,
			executionId,
			targetId,
			resultRef,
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
	for (const id of running) {
		db.prepare(`UPDATE work SET resume_required=1,status=CASE WHEN manual_stop THEN 'paused' ELSE 'needs_attention' END
		WHERE work_id=? AND EXISTS(SELECT 1 FROM task_execution WHERE work_id=? AND execution_id=? AND status='interrupted' AND task_kind IS NOT NULL)`).run(
			workId,
			workId,
			id,
		)
	}
	// 核对后已批准重画的旧请求仍保留凭据，但其「结果未知」卡已不能操作，也不能挡住新版。
	db.prepare(`UPDATE crew_item SET status='resolved'
		WHERE work_id=? AND source_kind='asset_failure' AND status='open'
		AND EXISTS (SELECT 1 FROM asset_attempt a
			JOIN model_request r ON r.request_key=a.request_key
			WHERE a.work_id=crew_item.work_id AND a.attempt_id=crew_item.failed_attempt_id
			AND a.status='unknown'
			AND r.state='unknown' AND r.retry_approved_at IS NOT NULL
			AND r.result_ref IS NOT 'local-image-delivery')`).run(workId)
	const pending = pendingRequests(project, workId, (id) =>
		workAssetLabel(project, workId, id),
	)
	const activeKeys = new Set(pending.map(({ row }) => row.requestKey))
	for (const item of db
		.prepare(`SELECT source_id FROM crew_item WHERE work_id=? AND status='open'
			AND source_kind='request' AND NOT EXISTS (
				SELECT 1 FROM model_request r JOIN task_execution e USING(execution_id)
				WHERE r.request_key=crew_item.source_id AND e.status='running'
				AND r.state NOT IN ('delivered','rejected') AND r.retry_approved_at IS NULL
			)`)
		.all(workId)) {
		const key = String(item.source_id)
		if (!activeKeys.has(key)) finishItem(project, workId, key, 'resolved')
	}
	const entries = recoveryEntries(project, workId, pending)
	const activeTurns = new Set(entries.map(({ ref }) => ref.executionId))
	for (const row of db
		.prepare(
			"SELECT source_id FROM crew_item WHERE work_id=? AND source_kind='interruption' AND status='open'",
		)
		.all(workId)) {
		const id = String(row.source_id)
		if (!activeTurns.has(id)) finishItem(project, workId, id, 'resolved')
	}
	for (const { ref, ownerTask, request } of entries) {
		const { executionId, chapterId } = ref
		const sessionId = ref.sessionId ?? undefined
		if (request) {
			db.prepare(`UPDATE crew_item SET status='resolved' WHERE work_id=? AND source_kind='interruption'
			AND source_id IN (?,?) AND status='open'`).run(
				workId,
				executionId,
				request.owner?.id ?? null,
			)
		} else if (
			db
				.prepare(
					"SELECT 1 FROM crew_item JOIN json_each(blocked_ids) WHERE work_id=? AND source_kind=? AND status IN ('open','in_progress') AND value=?",
				)
				.get(workId, reviewRecoveryKind, ref.taskId)
		)
			continue
		const id = ref.requestKey ?? executionId
		const reason = request
			? [
					ref.requestLabel,
					ref.requestKind === 'text'
						? '上次回复未完成'
						: (ref.requestDetail ?? '没有拿到结果'),
				]
					.filter(Boolean)
					.join(' · ')
			: '制作中断'
		const impact = !request
			? '从本次执行继续。'
			: ref.requestKind === 'text'
				? '继续时保留之前的成果，只补未完成的回复。'
				: ref.manualImage
					? '这张图可能已计费。确认后请回原对话重新画，可能再次收费。'
					: '这张图可能已计费，单独重试可能再次收费。'
		upsertItem(project, {
			workId,
			itemId: id,
			sourceKind: request ? 'request' : 'interruption',
			sourceId: id,
			status: 'open',
			priority: 2,
			createdAt: Date.now(),
			blockingScope: request && ownerTask ? 'task' : 'none',
			blockedIds: [ownerTask ?? ref.taskId],
			target: { kind: 'execution', id: executionId, revision: 1 },
			reason,
			impact,
			ownerRoute: {
				workId,
				itemId: id,
				view:
					!sessionId || (request?.retryable && ref.requestKind !== 'text')
						? 'queue'
						: 'session',
				sessionId,
				chapterId,
			},
			actions: [request ? (request.retryable ? 'retry' : 'review') : 'resume'],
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
 WHERE e.work_id=? AND r.state!='rejected' AND r.retry_approved_at IS NULL
 AND NOT (r.result_ref IS 'local-image-delivery' AND (
	json_extract(e.input_ref,'$.assetId') IS r.target_id OR EXISTS (
		SELECT 1 FROM asset_attempt a WHERE a.work_id=e.work_id AND a.asset_id=r.target_id AND a.request_key=r.request_key
	)))
 AND (e.status IN ('running','interrupted') OR r.state IN ('unknown','requested','accepted')) ORDER BY r.rowid`)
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
			pendingRequests(project, workId).find(
				({ row, retryable }) =>
					retryable &&
					row.requestKey === requestKey &&
					row.executionId === executionId &&
					row.state === 'unknown',
			)
		const request = readModelRequest(project, requestKey)
		const original = valid()
		if (!request || !original)
			throw new DomainProjectError(
				'conflict',
				'本次请求已处理或不属于该制作执行。',
			)
		const checked = await verifyReceipt(project, workId, request, verify)
		return project.store.runInTransaction(() => {
			if (checked.state === 'delivered') {
				applyDelivery(project, workId, checked)
				indexInterruptions(project, workId)
				return 'delivered'
			}
			const current = valid()
			if (
				!current ||
				current.owner?.id !== original.owner?.id ||
				current.row.attemptOwner !== original.row.attemptOwner
			)
				throw new DomainProjectError('conflict', '此请求已核实或已提交重试。')
			const { row, owner } = current
			if (
				!db
					.prepare(
						"SELECT 1 FROM crew_item WHERE work_id=? AND source_kind='request' AND source_id=?",
					)
					.get(workId, requestKey)
			)
				indexInterruptions(project, workId)
			// 批次已经结束时，只排回原尝试；没有尝试的主视觉接续原制作，孤图不新开整作。
			if (row.attemptOwner) {
				// 确认不能给旧的返工清单重新授权。只排除正在核对的这次请求。
				const rework = db
					.prepare(
						`SELECT batch_id FROM rework_target WHERE work_id=? AND execution_id=? AND target_id=?`,
					)
					.get(workId, row.attemptOwner, row.targetId)
				if (rework) {
					const { plan } = readBatch(project, workId, String(rework.batch_id))
					const target = plan.frozenTargets.find(
						(t) => t.targetId === row.targetId,
					)
					if (!target || !stillCurrent(project, plan, target, requestKey))
						throw new DomainProjectError(
							'conflict',
							'返工依据已改变，请重新预览。',
						)
				}
				approveImageRetry(
					project,
					workId,
					requestKey,
					row.targetId,
					row.attemptOwner,
				)
			}
			const next = row.attemptOwner
				? db
						.prepare(
							`SELECT e.execution_id FROM asset_attempt a JOIN task_execution e USING(work_id,execution_id)
							WHERE a.work_id=? AND a.asset_id=? AND a.request_key=? AND e.task_kind IN ('asset','batch')
							AND e.target_id=a.asset_id AND e.status IN ('queued','held','interrupted')`,
						)
						.get(workId, row.targetId, requestKey)?.execution_id
				: owner?.id
			if (row.attemptOwner && !next)
				throw new DomainProjectError('conflict', '这张图的原制作任务已变化。')
			const { changes } = db
				.prepare(`UPDATE model_request SET retry_approved_at=? WHERE execution_id=? AND request_key=?
				AND state='unknown' AND retry_approved_at IS NULL`)
				.run(Date.now(), executionId, requestKey)
			if (!changes)
				throw new DomainProjectError('conflict', '此请求已核实或已提交重试。')
			finishItem(
				project,
				workId,
				requestKey,
				'resolved',
				next
					? {
							workId,
							view: 'queue',
							resultRef: { kind: 'execution', id: String(next), revision: 1 },
						}
					: undefined,
			)
			if (!next) return 'unbound'
			if (!row.attemptOwner && row.assetId === row.targetId && row.sessionId)
				project.store.setSessionInputHash(row.sessionId, null)
			db.prepare('UPDATE work SET production_requested=1 WHERE work_id=?').run(
				workId,
			)
			return 'retry'
		})
	})
}
