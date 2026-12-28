import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { InputRef } from '../../contract/refs'
import { type DomainProject, DomainProjectError } from '../project'
import { ExecutionStore } from './executions'

// 只有制作槽运行的调用链能把请求关联到本次生产执行，用户会话自身没有生产归属。
const production = new AsyncLocalStorage<{
	project: DomainProject
	workId: string
	executionId: string
}>()
export function duringProduction<T>(
	project: DomainProject,
	task: { workId: string; executionId: string },
	run: () => T,
) {
	return production.run(
		{ project, workId: task.workId, executionId: task.executionId },
		run,
	)
}
export function currentProductionExecutionId(
	project: DomainProject,
	workId: string,
) {
	const current = production.getStore()
	return current?.project === project && current.workId === workId
		? current.executionId
		: undefined
}

// 自身是队列任务，或在该次队列执行内启动的专业回合/绘图请求。
export const productionOwnerJoin = `LEFT JOIN task_execution owner
 ON owner.work_id=e.work_id AND owner.task_kind IS NOT NULL
 AND owner.execution_id=CASE WHEN e.task_kind IS NOT NULL THEN e.execution_id
 ELSE json_extract(e.input_ref,'$.productionExecutionId') END`

export type ModelRequest = {
	requestKey: string
	executionId: string
	targetId: string
	providerRef: string | null
	state: 'requested' | 'accepted' | 'unknown' | 'delivered' | 'rejected'
	resultRef: string | null
}

export function readModelRequest(
	project: DomainProject,
	requestKey: string,
): ModelRequest | undefined {
	return project.database
		.prepare(
			`SELECT request_key AS requestKey, execution_id AS executionId, target_id AS targetId,
			provider_ref AS providerRef, state, result_ref AS resultRef
		  FROM model_request WHERE request_key = ?`,
		)
		.get(requestKey) as ModelRequest | undefined
}

// 绘图归属可以是手动会话、常规制作或单图；相互排斥的是同作品的实际绘制目标。
export function unverifiedImageRequests(
	project: DomainProject,
	workId: string,
	exceptRequestKey?: string,
) {
	const rows = project.database
		.prepare(
			`SELECT r.target_id, r.request_key FROM model_request r JOIN task_execution e USING(execution_id)
			WHERE e.work_id=? AND json_extract(e.input_ref,'$.assetId')=r.target_id AND r.state IN ('requested','accepted','unknown')
			AND r.request_key IS NOT ? AND COALESCE(r.result_ref,'') != ? AND (r.retry_approved_at IS NULL OR (
				e.session_id IS NOT NULL AND e.status='interrupted' AND json_extract(e.input_ref,'$.productionExecutionId') IS NULL
				AND NOT EXISTS (SELECT 1 FROM asset_attempt a WHERE a.request_key=r.request_key)
				AND EXISTS (SELECT 1 FROM crew_item i WHERE i.work_id=e.work_id AND i.source_kind='request' AND i.source_id=r.request_key AND i.result_route IS NULL AND i.status='resolved')
			))`,
		)
		.all(workId, exceptRequestKey ?? null, localImageStage)
	return new Map(rows.map((r) => [String(r.target_id), String(r.request_key)]))
}

// 请求授权只对应这一次实际绘图执行。真正再发时才接续它，保留原执行输入和前后关系。
export function interruptedImageExecution(
	project: DomainProject,
	workId: string,
	assetId: string,
	requestKey: string,
) {
	const row = project.database
		.prepare(
			`SELECT e.execution_id FROM task_execution e JOIN model_request r USING(execution_id)
		WHERE e.work_id=? AND r.target_id=? AND r.request_key=? AND e.task_kind IS NULL
		AND e.status='interrupted' AND (r.retry_approved_at IS NOT NULL OR r.state='rejected')`,
		)
		.get(workId, assetId, requestKey)
	return row ? String(row.execution_id) : undefined
}

export type ModelRequestInput = {
	requestKey?: string
	targetId: string
} & (
	| { executionId: string }
	| {
			workId: string
			sessionId?: string
			inputRef: InputRef
			taskId?: string
			resumeImageRequestKey?: string
	  }
)

export function startModelRequest(
	project: DomainProject,
	input: ModelRequestInput,
) {
	const requestKey = input.requestKey ?? randomUUID()
	const executions = new ExecutionStore(project)
	const ownsExecution = !('executionId' in input)
	const executionId = project.store.runInTransaction(() => {
		if (readModelRequest(project, requestKey))
			throw new DomainProjectError(
				'conflict',
				'请求已经发出，请先核对交付凭据。',
				requestKey,
			)
		const id = ownsExecution ? randomUUID() : input.executionId
		if (ownsExecution && input.resumeImageRequestKey) {
			const previous = interruptedImageExecution(
				project,
				input.workId,
				input.targetId,
				input.resumeImageRequestKey,
			)
			if (previous) executions.resume(previous, id)
			else {
				// 旧工程里子执行有时已收尾，不能把它改写为中断。复用其输入并只接一次后继。
				const ended = project.database
					.prepare(`SELECT e.execution_id FROM task_execution e JOIN model_request r USING(execution_id)
				WHERE e.work_id=? AND r.target_id=? AND r.request_key=? AND json_extract(e.input_ref,'$.assetId')=r.target_id
				AND e.task_kind IS NULL AND e.status='delivered' AND r.state='unknown' AND r.retry_approved_at IS NOT NULL
				AND NOT EXISTS(SELECT 1 FROM task_execution n WHERE n.resumes_execution_id=e.execution_id)`)
					.get(input.workId, input.targetId, input.resumeImageRequestKey)
				if (!ended)
					throw new DomainProjectError(
						'conflict',
						'该图片请求尚未获准接续，或已经接续。',
					)
				const old = executions.get(String(ended.execution_id))
				executions.create({
					workId: old.workId,
					executionId: id,
					taskId: old.taskId,
					sessionId: old.sessionId ?? undefined,
					inputRef: old.inputRef,
				})
				project.database
					.prepare(
						'UPDATE task_execution SET resumes_execution_id=? WHERE execution_id=?',
					)
					.run(old.executionId, id)
				executions.start(id)
			}
			// 只继承画面依据，调用身份属于实际发送的这一轮。
			const { toolCallId, assistantEntryId, styleSnapshotRef } = input.inputRef
			project.database
				.prepare(
					`UPDATE task_execution SET input_ref=json_patch(input_ref,json(?)) WHERE execution_id=?`,
				)
				.run(
					JSON.stringify({
						toolCallId: toolCallId ?? null,
						assistantEntryId: assistantEntryId ?? null,
						styleSnapshotRef,
					}),
					id,
				)
		} else if (ownsExecution) {
			executions.create({
				taskId: input.taskId ?? randomUUID(),
				executionId: id,
				workId: input.workId,
				sessionId: input.sessionId,
				inputRef: input.inputRef,
			})
			executions.start(id)
		}
		const parent = production.getStore()
		if (parent?.project === project && parent.executionId !== id)
			project.database
				.prepare(`UPDATE task_execution SET input_ref=json_set(input_ref,'$.productionExecutionId',?)
 WHERE execution_id=? AND work_id=? AND task_kind IS NULL`)
				.run(parent.executionId, id, parent.workId)
		const { changes } = project.database
			.prepare(
				`INSERT INTO model_request (request_key, execution_id, target_id, state)
			 SELECT ?, execution_id, ?, 'requested' FROM task_execution WHERE execution_id = ? AND status = 'running'`,
			)
			.run(requestKey, input.targetId, id)
		if (!changes)
			throw new DomainProjectError(
				'conflict',
				'这次执行已结束，不能再发起请求。',
				id,
			)
		return id
	})

	return {
		requestKey,
		executionId,
		reject() {
			project.database
				.prepare(
					`UPDATE model_request SET state='rejected' WHERE request_key=? AND
					(state='requested' OR (? AND state='accepted' AND result_ref IS NULL))`,
				)
				.run(
					requestKey,
					Number(ownsExecution && input.inputRef.assetId === input.targetId),
				)
		},
		rejectText() {
			project.database
				.prepare(
					"UPDATE model_request SET state='rejected' WHERE request_key=? AND state IN ('requested','accepted')",
				)
				.run(requestKey)
		},
		allowTextReplay() {
			project.database
				.prepare(
					`UPDATE model_request SET state=CASE WHEN state='rejected' THEN state ELSE 'unknown' END, retry_approved_at=?
					 WHERE request_key=? AND state IN ('requested','accepted','unknown','rejected')`,
				)
				.run(Date.now(), requestKey)
		},
		accept(providerRef: string) {
			project.database
				.prepare(
					`UPDATE model_request SET state = 'accepted', provider_ref = ?
				 WHERE request_key = ? AND state = 'requested'`,
				)
				.run(providerRef, requestKey)
		},
		deliver(resultRef: string) {
			project.store.runInTransaction(() => {
				const { changes } = project.database
					.prepare(
						`UPDATE model_request SET state = 'delivered', result_ref = ?
					 WHERE request_key = ? AND state IN ('requested','accepted')`,
					)
					.run(resultRef, requestKey)
				if (!changes)
					throw new DomainProjectError(
						'conflict',
						'请求已结束，不能重复交付。',
						requestKey,
					)
				if (ownsExecution) executions.deliver(executionId, resultRef)
				else
					project.database
						.prepare(
							`UPDATE task_execution SET tail_entry_id = ?, result_ref = ? WHERE execution_id = ?`,
						)
						.run(resultRef, resultRef, executionId)
			})
		},
		interrupt(reason: string) {
			executions.interrupt(executionId, reason)
		},
	}
}

// The marker is written only after bytes or the returned download URL
// was saved by this work's image delivery path. It is not a provider query.
const localImageStage = 'local-image-delivery'

// 批内画面由 attempt 精确绑定。没有 attempt 的手动画图和流水线主视觉
// 只接续原会话、原目标、同一修订下唯一的本地交付，不能相互借用。
export function pendingSessionImage(
	project: DomainProject,
	workId: string,
	sessionId: string,
	assetId: string,
	assetRevision: number,
) {
	const production = Boolean(currentProductionExecutionId(project, workId))
	if (production && assetId !== 'main_visual') return
	const rows = project.database
		.prepare(`SELECT r.request_key AS requestKey,e.input_ref FROM model_request r JOIN task_execution e USING(execution_id)
		WHERE e.work_id=? AND e.session_id=? AND e.task_kind IS NULL AND r.target_id=? AND r.result_ref=?
		AND (json_extract(e.input_ref,'$.productionExecutionId') IS NOT NULL)=?
		AND json_extract(e.input_ref,'$.assetId')=r.target_id AND json_extract(e.input_ref,'$.assetRevision')=?
		AND NOT EXISTS (SELECT 1 FROM asset_attempt a WHERE a.request_key=r.request_key)
		AND r.state IN ('requested','accepted','unknown') LIMIT 2`)
		.all(
			workId,
			sessionId,
			assetId,
			localImageStage,
			Number(production),
			assetRevision,
		)
	if (rows.length > 1) return { ambiguous: true as const }
	if (rows[0])
		return {
			requestKey: String(rows[0].requestKey),
			input: JSON.parse(String(rows[0].input_ref)) as InputRef,
		}
}

export function imageDeliveryCheckpoint(
	project: DomainProject,
	workId: string,
	assetId: string,
	assetRevision: number,
	requestKey: string,
) {
	const row = project.database
		.prepare(`SELECT r.execution_id AS executionId,
		r.result_ref AS resultRef FROM model_request r JOIN task_execution e USING (execution_id)
		WHERE r.request_key=? AND r.target_id=? AND e.work_id=? AND e.task_kind IS NULL
		AND json_extract(e.input_ref,'$.assetId')=r.target_id
		AND json_extract(e.input_ref,'$.assetRevision')=?
		AND r.state IN ('requested','accepted','unknown')`)
		.get(requestKey, assetId, workId, assetRevision)
	if (!row) return
	const executionId = String(row.executionId)
	return {
		available: row.resultRef === localImageStage,
		save() {
			project.database
				.prepare(`UPDATE model_request SET result_ref=? WHERE request_key=?
				AND state IN ('requested','accepted','unknown')`)
				.run(localImageStage, requestKey)
		},
		deliver(candidateId: string) {
			project.store.runInTransaction(() => {
				const { changes } = project.database
					.prepare(`UPDATE model_request SET state='delivered',result_ref=?
					WHERE request_key=? AND result_ref=? AND state IN ('requested','accepted','unknown')
					AND EXISTS(SELECT 1 FROM asset_candidate WHERE candidate_id=? AND work_id=? AND asset_id=? AND target_revision=?)`)
					.run(
						candidateId,
						requestKey,
						localImageStage,
						candidateId,
						workId,
						assetId,
						// 第一次登记新画面时，空目标的修订 0 落为正式素材修订 1。
						assetRevision || 1,
					)
				if (!changes)
					throw new DomainProjectError(
						'conflict',
						'没有该图片请求的本地交付凭据。',
					)
				project.database
					.prepare(`UPDATE task_execution SET status='delivered',result_ref=?,finished_at=?
					WHERE execution_id=? AND status IN ('running','interrupted')`)
					.run(candidateId, Date.now(), executionId)
				project.database
					.prepare(`UPDATE crew_item SET status='resolved' WHERE work_id=? AND status='open'
					AND ((source_kind='request' AND source_id=?) OR (source_kind='interruption' AND source_id=?))`)
					.run(workId, requestKey, executionId)
			})
		},
		interrupt(reason: string) {
			new ExecutionStore(project).interrupt(executionId, reason)
		},
	}
}

export type ActiveModelRequest = ReturnType<typeof startModelRequest>

// 只查供应方凭据，不调用模型。未能核实的请求保留凭据，等待明确重试。
export async function resolveModelRequest(
	project: DomainProject,
	requestKey: string,
	verify?: (providerRef: string) => Promise<string | undefined>,
): Promise<ModelRequest> {
	const request = readModelRequest(project, requestKey)
	if (!request)
		throw new DomainProjectError('not_found', '找不到模型请求。', requestKey)
	if (
		request.state === 'delivered' ||
		request.state === 'rejected' ||
		request.resultRef === localImageStage
	)
		return request
	const result = request.providerRef
		? await verify?.(request.providerRef)
		: undefined
	project.database
		.prepare(
			`UPDATE model_request SET state = ?, result_ref = ?
		 WHERE request_key = ? AND state IN ('requested','accepted','unknown') AND COALESCE(result_ref,'') != ?`,
		)
		.run(
			result === undefined ? 'unknown' : 'delivered',
			result ?? null,
			requestKey,
			localImageStage,
		)
	return readModelRequest(project, requestKey) as ModelRequest
}
