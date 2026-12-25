import type { ResumeRef } from '../../contract/queue'
import type { DomainProject } from '../project'
import { productionOwnerJoin } from './requests'

// While the tool is running, a user's queued input can be recorded against the
// newer image execution rather than the role turn. Both belong to this batch.
export function terminalPaintInputs(
	project: DomainProject,
	executionId: string,
	productionId: string,
) {
	const rows = project.database
		.prepare(`SELECT prior.execution_id, image.execution_id child
		 FROM task_execution prior JOIN task_execution next
		 ON next.work_id=prior.work_id AND next.execution_id=?
		 AND next.resumes_execution_id=json_extract(prior.input_ref,'$.productionExecutionId')
		 LEFT JOIN task_execution image ON image.work_id=prior.work_id AND image.session_id=prior.session_id
		 AND image.started_at BETWEEN prior.started_at AND prior.interrupted_at
		 AND json_extract(image.input_ref,'$.productionExecutionId')=next.resumes_execution_id
		 AND json_extract(image.input_ref,'$.assetId') IS NOT NULL
		 WHERE prior.execution_id=? AND prior.interrupt_reason='art_paint_terminal'`)
		.all(productionId, executionId)
	if (rows.length)
		return new Set([
			executionId,
			...rows.flatMap(({ child }) =>
				typeof child === 'string' ? [child] : [],
			),
		])
}

type Owner = { id: string; taskId: string; status: string }
type RequestRow = {
	requestKey: string
	targetId: string
	state: string
	assetId: string | null
	attemptOwner: string | null
	hasReceipt: number
	title: string | null
	failure: string | null
	chapter: string | null
	chapterId: string | null
	executionId: string
	sessionId: string | null
	taskId: string
	tailEntryId: string | null
	resumeRef: string | null
	reason: string | null
	lastResult: string | null
	settled: number
}

// 请求身份永远是原执行 + 请求键。可唤醒的制作却可能在已结束的子执行之外，
// 或已沿 resumes_execution_id 接续。只沿本作的真实执行关系查找，不猜最近一单。
function ownerOf(project: DomainProject, workId: string, row: RequestRow) {
	const db = project.database
	const owner = db
		.prepare(`WITH RECURSIVE lineage(id) AS (
		SELECT ? UNION
		SELECT json_extract(e.input_ref,'$.productionExecutionId') FROM task_execution e
			JOIN lineage ON e.execution_id=lineage.id WHERE e.work_id=?
		UNION SELECT e.execution_id FROM task_execution e JOIN lineage ON e.resumes_execution_id=lineage.id
			WHERE e.work_id=? AND e.task_kind IS NOT NULL
	)
	SELECT execution_id id,task_id taskId,status FROM lineage JOIN task_execution ON execution_id=id
	WHERE work_id=? AND task_kind IS NOT NULL AND status IN ('interrupted','held','queued','running')
	LIMIT 1`)
		.get(row.executionId, workId, workId, workId) as Owner | undefined
	if (
		owner ||
		row.assetId !== 'main_visual' ||
		row.targetId !== row.assetId ||
		!row.sessionId
	)
		return owner
	// 旧主视觉没有 asset_attempt。仅同一画师会话实际失败的定调步骤能证明归属。
	return db
		.prepare(`SELECT e.execution_id id,e.task_id taskId,e.status
	FROM workflow_step_state w JOIN task_execution e USING(work_id,execution_id)
	WHERE w.work_id=? AND w.scope_id=w.work_id AND w.step_id='first_chapter_visual'
	AND w.status IN ('failed','interrupted','running') AND w.session_id=? AND w.role='painter'
	AND e.status='interrupted' AND e.task_kind IN ('production','visual')`)
		.get(workId, row.sessionId) as Owner | undefined
}

/** 子助手断了，但派活的那一轮后来自己补完并交付：这次中断不用再处理。 */
const parentDelivered = `EXISTS (SELECT 1 FROM session child JOIN task_execution parent
	ON parent.session_id=child.linked_session_id AND parent.work_id=child.work_id
	WHERE child.session_id=e.session_id AND child.session_id GLOB 'child:*'
	AND parent.status='delivered' AND parent.finished_at>=e.interrupted_at)`

export function pendingRequests(
	project: DomainProject,
	workId: string,
	imageLabel?: (assetId: string) => string,
) {
	const rows = project.database
		.prepare(`SELECT r.request_key requestKey,r.target_id targetId,r.state,
		nullif(trim(r.provider_ref),'') IS NOT NULL hasReceipt,
		e.execution_id executionId,e.task_id taskId,e.session_id sessionId,e.tail_entry_id tailEntryId,
		e.interrupt_reason reason,e.result_ref lastResult,e.resume_ref resumeRef,
		json_extract(e.input_ref,'$.assetId') assetId,json_extract(e.input_ref,'$.chapterId') chapterId,
		(SELECT json_extract(m.content_json,'$.card.error.title') FROM session_entry m
		 WHERE m.session_id=e.session_id AND m.execution_id=e.execution_id
		 AND m.kind='card' AND m.actor='system' AND json_extract(m.content_json,'$.card.error') IS NOT NULL
		 ORDER BY m.seq DESC LIMIT 1) failure,
		s.title,c.title chapter,a.execution_id attemptOwner,
		EXISTS (SELECT 1 FROM task_execution later WHERE later.session_id=e.session_id AND later.status='delivered'
		 AND later.started_at>e.started_at) settled
	FROM model_request r JOIN task_execution e USING(execution_id)
	LEFT JOIN session s ON s.work_id=e.work_id AND s.session_id=e.session_id
	LEFT JOIN chapter c ON c.work_id=e.work_id AND c.chapter_id=json_extract(e.input_ref,'$.chapterId')
	LEFT JOIN asset_attempt a ON a.work_id=e.work_id AND a.asset_id=r.target_id AND a.request_key=r.request_key
		AND a.status IN ('unknown','interrupted','painting')
	WHERE e.work_id=? AND e.status!='running' AND r.state IN ('unknown','requested','accepted')
	AND r.retry_approved_at IS NULL AND NOT ${parentDelivered}
	AND NOT (r.result_ref IS 'local-image-delivery' AND
		(json_extract(e.input_ref,'$.assetId') IS r.target_id OR a.execution_id IS NOT NULL))
	ORDER BY r.rowid`)
		.all(workId) as unknown as RequestRow[]
	return rows.flatMap((row) => {
		const owner = ownerOf(project, workId, row)
		// 同一会话后来已经交付，也没有任务还在等这次回复：早就翻篇了。
		if (row.settled && !owner && row.targetId === row.sessionId) return []
		const image = row.assetId === row.targetId
		const retryable =
			owner?.status !== 'running' &&
			Boolean(
				owner ||
					row.attemptOwner ||
					image ||
					(row.targetId === row.sessionId && row.tailEntryId),
			)
		const asset = image && imageLabel?.(row.targetId)
		const label = [
			row.chapter && !row.title?.includes(row.chapter) && row.chapter,
			row.title,
			asset && !row.title?.includes(asset) && asset,
			row.failure,
		]
			.filter(Boolean)
			.join(' · ')
		const ref: ResumeRef = {
			taskId: row.taskId,
			executionId: row.executionId,
			sessionId: row.sessionId,
			tailEntryId: row.tailEntryId,
			resumeRef: row.resumeRef,
			lastResult: row.lastResult,
			reason: row.hasReceipt ? row.reason : 'no_receipt',
			...(row.chapterId ? { chapterId: row.chapterId } : {}),
			requestKey: row.requestKey,
			...(image
				? { requestKind: 'image' as const }
				: row.targetId === row.sessionId
					? { requestKind: 'text' as const }
					: {}),
			resultUnknown: true,
			...(label ? { requestLabel: label } : {}),
			...(image && row.reason?.startsWith('绘图：')
				? { requestDetail: row.reason.slice(3) }
				: {}),
		}
		return { row, owner, retryable, ref }
	})
}

type PendingRequest = ReturnType<typeof pendingRequests>[number]

// 对话里随手画的图没有制作任务在等它，断了就断了：不拦下一次绘制，也不列为待办。
export function releaseStrayImages(project: DomainProject, workId: string) {
	for (const { row, owner } of pendingRequests(project, workId))
		if (
			row.state === 'unknown' &&
			row.assetId === row.targetId &&
			!owner &&
			!row.attemptOwner
		)
			project.database
				.prepare(
					'UPDATE model_request SET retry_approved_at=? WHERE request_key=?',
				)
				.run(Date.now(), row.requestKey)
}

// 被子请求拦住的外层不能再出现一个相反的“继续”入口。独立对话仅在原会话核对。
export function recoveryEntries(
	project: DomainProject,
	workId: string,
	requests = pendingRequests(project, workId),
): Array<{
	ref: ResumeRef
	ownerTask: string | undefined
	request: PendingRequest | undefined
}> {
	const unknown = requests.filter(({ row }) => row.state === 'unknown')
	const hidden = new Set(
		unknown.flatMap(({ row, owner }) => [row.executionId, owner?.id]),
	)
	const interrupted = project.database
		.prepare(`SELECT e.execution_id executionId,e.task_id taskId,e.session_id sessionId,
		e.tail_entry_id tailEntryId,e.interrupt_reason reason,e.result_ref lastResult,e.resume_ref resumeRef,
		json_extract(e.input_ref,'$.chapterId') chapterId,owner.task_id ownerTask,
		CASE WHEN EXISTS (SELECT 1 FROM model_request r WHERE r.execution_id=e.execution_id
			AND r.target_id=e.session_id) THEN 'text' END requestKind
	FROM task_execution e ${productionOwnerJoin}
	WHERE e.work_id=? AND e.status='interrupted' AND owner.execution_id IS NOT NULL
	AND e.interrupt_reason IS NOT 'art_paint_terminal' AND NOT ${parentDelivered}
	AND NOT EXISTS (SELECT 1 FROM asset x WHERE e.task_kind IS NULL AND x.work_id=e.work_id
	AND x.asset_id=json_extract(e.input_ref,'$.assetId') AND x.status='drawn' AND x.updated_at>e.interrupted_at)
	AND NOT EXISTS (SELECT 1 FROM task_execution later WHERE e.task_kind IS NULL AND later.session_id=e.session_id
	AND later.status='delivered' AND later.started_at>=e.interrupted_at)
	AND NOT EXISTS (SELECT 1 FROM task_execution next WHERE e.task_kind IS NULL AND next.work_id=e.work_id
	AND next.task_kind='production' AND next.status IN ('running','delivered') AND next.started_at>=e.interrupted_at)
	AND NOT EXISTS (SELECT 1 FROM chapter_publication p WHERE e.task_kind IS NULL AND p.work_id=e.work_id
	AND p.chapter_id=json_extract(e.input_ref,'$.chapterId') AND p.created_at>e.interrupted_at)
	AND (e.task_kind IS NOT NULL OR NOT EXISTS (SELECT 1 FROM model_request r
	WHERE r.execution_id=e.execution_id AND r.retry_approved_at IS NOT NULL AND r.target_id IS NOT e.session_id))
	ORDER BY e.interrupted_at,e.rowid`)
		.all(workId) as unknown as (Omit<ResumeRef, 'chapterId'> & {
		chapterId: string | null
		ownerTask: string
		requestKind: 'text' | null
	})[]
	// Prefer the current role error to earlier siblings and the outer
	// production interruption. Keep unresolved requests themselves distinct.
	const textTurns = new Map<string, string>()
	const roleOwners = new Set<string>()
	for (const row of interrupted) {
		if (
			!row.sessionId ||
			row.requestKind !== 'text' ||
			hidden.has(row.executionId)
		)
			continue
		textTurns.set(
			JSON.stringify([row.ownerTask, row.sessionId, row.chapterId]),
			row.executionId,
		)
		roleOwners.add(row.ownerTask)
	}
	for (const request of unknown)
		if (request.owner && request.ref.requestKind === 'text') {
			roleOwners.add(request.owner.taskId)
			textTurns.delete(
				JSON.stringify([
					request.owner.taskId,
					request.row.sessionId,
					request.row.chapterId,
				]),
			)
		}
	return [
		...unknown.map((request) => ({
			ref: request.ref,
			ownerTask: request.owner?.taskId,
			request,
		})),
		...interrupted
			.filter((r) => {
				if (hidden.has(r.executionId)) return false
				if (!r.sessionId) return !roleOwners.has(r.ownerTask)
				if (r.requestKind !== 'text') return true
				return (
					textTurns.get(
						JSON.stringify([r.ownerTask, r.sessionId, r.chapterId]),
					) === r.executionId
				)
			})
			.map(({ chapterId, ownerTask, requestKind, ...ref }) => ({
				ref: {
					...ref,
					...(chapterId ? { chapterId } : {}),
					...(requestKind ? { requestKind } : {}),
				},
				ownerTask,
				request: undefined,
			})),
	]
}
