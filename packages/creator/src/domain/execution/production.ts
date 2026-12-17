import { randomUUID } from 'node:crypto'
import type { CrewQueueSnapshotDto, ResumeRef } from '../../contract/queue'
import type { InputRef } from '../../contract/refs'
import { type DomainProject, DomainProjectError } from '../project'
import { ExecutionStore } from './executions'
import { pendingRequests, recoveryEntries } from './recovery'
import {
	currentProductionExecutionId,
	productionOwnerJoin,
	unverifiedImageRequests,
} from './requests'

export { pendingRequests, recoveryEntries }

export type ProductionDemand = {
	workId: string
	taskId: string
	executionId: string
	kind: 'production' | 'repair' | 'return' | 'visual' | 'batch' | 'asset'
	targetId?: string
	sessionId?: string
	dependencyIds?: string[]
	inputRef: InputRef
}
export type WorkIntent = {
	workId: string
	title: string
	status: string
	productionRequested: number
	manualStop: number
	priority: number
	order: number | null
	revision: number
	resumeRequired: number
	reason: string | null
	enqueuedAt: number | null
	resumeChapterId: string | null
}
export function intent(project: DomainProject, workId: string) {
	const state = project.database
		.prepare(`SELECT work_id AS workId,title,status,production_requested AS productionRequested,
 manual_stop AS manualStop,queue_priority AS priority,queue_order AS "order",queue_revision AS revision,
 resume_required AS resumeRequired,queue_reason AS reason,queue_time AS enqueuedAt,resume_chapter_id AS resumeChapterId FROM work WHERE work_id=?`)
		.get(workId) as WorkIntent | undefined
	if (!state)
		throw new DomainProjectError('not_found', '找不到需要制作的作品。')
	return state
}

export function requestTask(project: DomainProject, demand: ProductionDemand) {
	const {
		workId,
		taskId,
		executionId,
		kind,
		targetId,
		dependencyIds = [],
	} = demand
	const db = project.database
	return project.store.runInTransaction(() => {
		const prior = db
			.prepare(`SELECT execution_id FROM task_execution WHERE work_id=? AND (execution_id=? OR
   (task_kind=? AND target_id IS ? AND status IN ('queued','running','held','interrupted'))) ORDER BY rowid DESC LIMIT 1`)
			.get(workId, executionId, kind, targetId ?? null)
		if (prior) return String(prior.execution_id)
		const store = new ExecutionStore(project)
		store.create({ ...demand, taskId, executionId })
		db.prepare(
			'UPDATE task_execution SET task_kind=?,target_id=?,dependency_ids=? WHERE execution_id=?',
		).run(kind, targetId ?? null, JSON.stringify(dependencyIds), executionId)
		db.prepare('UPDATE work SET production_requested=1 WHERE work_id=?').run(
			workId,
		)
		if (intent(project, workId).manualStop) store.hold(executionId)
		return executionId
	})
}
export function hasPendingDemand(project: DomainProject, workId: string) {
	return Boolean(
		project.database
			.prepare(
				"SELECT 1 FROM task_execution WHERE work_id=? AND task_kind IS NOT NULL AND status IN ('queued','held','interrupted')",
			)
			.get(workId),
	)
}
export function productionDemand(
	workId: string,
	chapterId?: string,
): ProductionDemand {
	return {
		workId,
		kind: 'production',
		taskId: randomUUID(),
		executionId: randomUUID(),
		inputRef: { chapterId, upstreamResultRefs: [] },
	}
}
export function stopIntent(
	project: DomainProject,
	workId: string,
	reason?: string,
) {
	project.store.runInTransaction(() => {
		const db = project.database
		db.prepare(
			`UPDATE work SET manual_stop=1,status='paused',queue_reason=?,queue_revision=queue_revision+1 WHERE work_id=? AND manual_stop=0`,
		).run(reason ?? '已停止', workId)
		db.prepare(
			"UPDATE task_execution SET status='held' WHERE work_id=? AND status='queued' AND task_kind IS NOT NULL",
		).run(workId)
	})
}
export function resumeIntent(
	project: DomainProject,
	workId: string,
	chapterId?: string,
) {
	const db = project.database
	project.store.runInTransaction(() => {
		if (
			chapterId &&
			!db
				.prepare(`SELECT 1 FROM task_execution e ${productionOwnerJoin}
   WHERE e.work_id=? AND e.status='interrupted' AND owner.execution_id IS NOT NULL
   AND json_extract(e.input_ref,'$.chapterId')=?`)
				.get(workId, chapterId)
		)
			throw new DomainProjectError('conflict', '本章没有可继续的制作记录。')
		db.prepare(
			`UPDATE work SET manual_stop=0,resume_required=0,resume_chapter_id=?,queue_reason=NULL,queue_revision=queue_revision+1 WHERE work_id=?`,
		).run(chapterId ?? null, workId)
		db.prepare(
			"UPDATE task_execution SET status='queued' WHERE work_id=? AND status='held' AND task_kind IS NOT NULL",
		).run(workId)
	})
}

type DemandRow = {
	executionId: string
	taskId: string
	kind: ProductionDemand['kind']
	targetId: string | null
	status: string
	interruptReason: string | null
	inputRef: string
	dependencies: string
	retry: number
}
// 复审只挂起原制作任务。创作者刚批准的该轮返工不应再等一次全作「继续」。
function isReviewRework(
	project: DomainProject,
	workId: string,
	taskId: string,
) {
	return project.database
		.prepare(`SELECT 1 FROM rework_target t JOIN rework_batch b USING(work_id,batch_id)
			JOIN crew_item i ON i.work_id=b.work_id AND i.source_kind='review_recovery' AND i.status='open'
			JOIN session s ON s.work_id=i.work_id AND s.session_id=i.session_id
			JOIN json_each(s.progress_json,'$.reviewDownstreamProposalIds') ids ON ids.value=b.proposal_id
			WHERE t.work_id=? AND t.task_id=? AND t.status='queued'`)
		.get(workId, taskId)
}

export function assessTasks(
	project: DomainProject,
	workId: string,
	requests = pendingRequests(project, workId),
) {
	const db = project.database
	const state = intent(project, workId)
	const items = db
		.prepare(
			"SELECT item_id,source_kind,source_id,blocking_scope,blocked_ids,reason FROM crew_item WHERE work_id=? AND status='open' AND blocking_scope!='none' ORDER BY priority DESC,created_at",
		)
		.all(workId)
	const activeRequestKeys = new Set(requests.map(({ row }) => row.requestKey))
	const blocked = items
		.filter(
			(i) =>
				i.source_kind !== 'request' ||
				activeRequestKeys.has(String(i.source_id)),
		)
		.map((i) => ({
			scope: i.blocking_scope,
			ids: JSON.parse(String(i.blocked_ids)) as string[],
			reason: String(i.reason),
			itemId: String(i.item_id),
		}))
	const rows = db
		.prepare(`SELECT execution_id AS executionId,task_id AS taskId,task_kind AS kind,target_id AS targetId,status,interrupt_reason AS interruptReason,input_ref AS inputRef,dependency_ids AS dependencies,
 EXISTS (SELECT 1 FROM crew_item i JOIN model_request r ON r.request_key=i.source_id
 WHERE i.work_id=e.work_id AND i.source_kind='request' AND i.status='resolved'
 AND r.retry_approved_at IS NOT NULL AND json_extract(i.result_route,'$.resultRef.id')=e.execution_id) retry
 FROM task_execution e WHERE work_id=? AND task_kind IS NOT NULL AND status IN ('queued','running','interrupted','held')
 ORDER BY retry DESC, CASE WHEN task_kind='production' THEN 1 ELSE 0 END,rowid`)
		.all(workId) as unknown as DemandRow[]
	// 会话尾轮由 session.retry 处理。制作执行的未知凭据不因继续、插队或清空事项而消失。
	const unverified = unverifiedImageRequests(project, workId)
	const runnable: ProductionDemand[] = []
	let resumable = false
	let preempted = false
	const activeTaskIds: string[] = []
	const blockingItemIds = new Set<string>()
	let reason = state.reason
	for (const row of rows) {
		if (row.status === 'running') {
			activeTaskIds.push(row.taskId)
			continue
		}
		const inputRef = JSON.parse(row.inputRef) as InputRef
		const unknown = requests.filter(
			({ owner, row: request }) =>
				owner?.id === row.executionId ||
				(row.kind === 'asset' &&
					request.assetId === row.targetId &&
					request.targetId === row.targetId) ||
				((row.kind === 'production' || row.kind === 'visual') &&
					request.assetId === 'main_visual' &&
					request.targetId === request.assetId &&
					!request.attemptOwner),
		)
		const image =
			row.kind === 'asset' && row.targetId
				? unverified.get(row.targetId)
				: undefined
		// 抢占看制作执行，不看核对入口：在途文本中止时，子请求会遮住外层恢复点。
		if (
			row.interruptReason === 'preempted' &&
			!image &&
			unknown.every(
				({ row: r }) => r.targetId === r.sessionId && r.reason === 'aborted',
			)
		)
			preempted = true
		if (unknown.length || image) {
			if (image) blockingItemIds.add(image)
			for (const r of unknown) blockingItemIds.add(r.row.requestKey)
			reason = '模型结果不明，请先核对交付凭据。'
			continue
		}
		const deps = JSON.parse(row.dependencies) as string[]
		const needs = deps.some(
			(id) =>
				!db
					.prepare(
						"SELECT 1 FROM task_execution WHERE work_id=? AND task_id=? AND status='delivered'",
					)
					.get(workId, id),
		)
		if (needs) {
			reason = '等待所需的前序成果。'
			continue
		}
		const target = row.targetId ?? undefined
		const guards = blocked.filter((b) => {
			if (b.scope === 'work') return true
			if (b.scope === 'production') return row.kind === 'production'
			if (b.scope === 'asset')
				return Boolean(inputRef.assetId && b.ids.includes(inputRef.assetId))
			if (b.scope === 'chapter')
				return Boolean(inputRef.chapterId && b.ids.includes(inputRef.chapterId))
			return b.ids.includes(row.taskId)
		})
		if (guards.length) {
			for (const b of guards) blockingItemIds.add(b.itemId)
			reason = guards[0].reason
			continue
		}
		if (
			inputRef.chapterId &&
			db
				.prepare(
					'SELECT 1 FROM chapter WHERE work_id=? AND chapter_id=? AND participates_in_adaptation=0',
				)
				.get(workId, inputRef.chapterId)
		)
			continue
		// 全作继续会清除停机和定章限制，不会解除未核对请求、前置依赖或门禁。
		resumable = true
		if (
			row.status === 'held' ||
			state.manualStop ||
			(state.resumeRequired &&
				!row.retry &&
				!(row.kind === 'asset' && row.status === 'queued') &&
				!(
					row.kind === 'batch' &&
					row.status === 'queued' &&
					isReviewRework(project, workId, row.taskId)
				))
		)
			continue
		if (
			!row.retry &&
			state.resumeChapterId &&
			inputRef.chapterId &&
			inputRef.chapterId !== state.resumeChapterId
		)
			continue
		runnable.push({
			workId,
			kind: row.kind,
			taskId: row.taskId,
			executionId: row.executionId,
			targetId: target,
			inputRef,
		})
	}
	return {
		state,
		runnable,
		resumable,
		preempted,
		blockingItemIds: [...blockingItemIds],
		activeTaskIds,
		reason,
	}
}

export function startTask(project: DomainProject, demand: ProductionDemand) {
	const store = new ExecutionStore(project)
	return project.store.runInTransaction(() => {
		if (
			!assessTasks(project, demand.workId).runnable.some(
				(r) => r.executionId === demand.executionId,
			)
		)
			throw new DomainProjectError('conflict', '这次执行还未满足继续条件。')
		const execution = store.get(demand.executionId)
		const started =
			execution.status === 'interrupted'
				? store.resume(execution.executionId)
				: store.start(execution.executionId)
		if (execution.status === 'interrupted') {
			// 定向批准只让原执行通过继续门禁，不释放其他中断或 held 任务。
			project.database
				.prepare(`UPDATE work SET resume_required=0,queue_reason=NULL
			WHERE work_id=? AND manual_stop=0 AND resume_required=1
			AND NOT EXISTS (SELECT 1 FROM task_execution WHERE work_id=? AND task_kind IS NOT NULL AND status='interrupted')`)
				.run(demand.workId, demand.workId)
		}
		return { ...demand, executionId: started.executionId }
	})
}

// 非资产池的绘图没有 attempt 可携带原请求。批准记录只在原任务的直接接续中生效，
// 不借用同作品、同画师的其他批次或手动会话。
export function approvedPaint(
	project: DomainProject,
	workId: string,
	sessionId: string,
	assetId: string,
) {
	const executionId = currentProductionExecutionId(project, workId)
	if (!executionId) return
	const row = project.database
		.prepare(`SELECT r.request_key,e.input_ref,
		EXISTS(SELECT 1 FROM task_execution n WHERE n.resumes_execution_id=e.execution_id) consumed
	FROM task_execution p JOIN crew_item i ON p.work_id=i.work_id AND p.resumes_execution_id=json_extract(i.result_route,'$.resultRef.id')
	JOIN model_request r ON r.request_key=i.source_id JOIN task_execution e ON e.execution_id=r.execution_id AND e.work_id=p.work_id
	WHERE p.work_id=? AND p.execution_id=? AND p.status='running' AND i.source_kind='request' AND i.status='resolved'
	AND r.state='unknown' AND r.retry_approved_at IS NOT NULL AND r.target_id=? AND json_extract(e.input_ref,'$.assetId')=r.target_id
	AND e.task_kind IS NULL AND (e.session_id IS NULL OR e.session_id=?)
	ORDER BY r.retry_approved_at DESC,r.rowid DESC LIMIT 1`)
		.get(workId, executionId, assetId, sessionId)
	if (!row) return
	if (row.consumed)
		throw new DomainProjectError('conflict', '这次请求已重试，请核对本次交付。')
	return {
		requestKey: String(row.request_key),
		input: JSON.parse(String(row.input_ref)) as InputRef,
	}
}

export function resumePoints(
	project: DomainProject,
	workId: string,
	requests = pendingRequests(project, workId),
): ResumeRef[] {
	return recoveryEntries(project, workId, requests).flatMap(
		({ ref, request }) => (request && !request.retryable ? [] : [ref]),
	)
}
export function queueEntry(
	project: DomainProject,
	workId: string,
	active: boolean,
	imageLabel?: (assetId: string) => string,
): CrewQueueSnapshotDto['entries'][number] {
	const requests = pendingRequests(project, workId, imageLabel)
	const {
		state: s,
		runnable,
		resumable,
		preempted,
		activeTaskIds,
		blockingItemIds,
		reason,
	} = assessTasks(project, workId, requests)
	const eligible = Boolean(
		s.productionRequested &&
			!s.manualStop &&
			(activeTaskIds.length || runnable.length),
	)
	const resumeRefs = resumePoints(project, workId, requests)
	const unknown = requests.some(
		({ owner, ref, row }) =>
			row.state === 'unknown' && (owner || ref.requestKind !== 'text'),
	)
	const state = s.manualStop
		? 'paused'
		: active
			? 'running'
			: eligible || (preempted && !s.resumeRequired)
				? 'queued'
				: s.resumeRequired || unknown || s.status === 'needs_attention'
					? 'needs_attention'
					: blockingItemIds.length || s.status === 'waiting_confirm'
						? 'waiting_confirm'
						: 'done'
	const detail = s.manualStop
		? (s.reason ?? '已停止')
		: unknown
			? '模型结果不明，请核实或明确重试。'
			: s.resumeRequired
				? (s.reason ?? '制作中断，请继续制作。')
				: reason
	return {
		workId,
		title: s.title,
		order: s.order ?? 0,
		enqueuedAt: s.enqueuedAt ?? 0,
		priority: s.priority,
		eligible,
		manualStop: Boolean(s.manualStop),
		state,
		revision: s.revision,
		resumeRequired: Boolean(s.resumeRequired),
		...((s.manualStop || s.resumeRequired) && (!unknown || resumable)
			? { resumeAction: unknown ? 'others' : 'all' }
			: {}),
		productionRequested: Boolean(s.productionRequested),
		activeTaskIds,
		blockingItemIds,
		resumeRefs,
		...(detail && !eligible ? { reason: detail } : {}),
	}
}

export function setChapterPriority(
	project: DomainProject,
	input: {
		workId: string
		chapterId: string
		expectedRevision: number
		priority: boolean
	},
) {
	const { workId, chapterId, expectedRevision, priority } = input
	const db = project.database
	return project.store.runInTransaction(() => {
		const current = db
			.prepare(
				'SELECT revision,priority_order,participates_in_adaptation FROM chapter WHERE work_id=? AND chapter_id=?',
			)
			.get(workId, chapterId)
		if (
			!current?.participates_in_adaptation ||
			current.revision !== expectedRevision
		)
			throw new DomainProjectError(
				'conflict',
				'章节已变化或只作参考，不能更改优先级。',
			)
		const next = priority
			? current.priority_order === null
				? Number(
						db
							.prepare(
								'SELECT coalesce(max(priority_order),0)+1 AS n FROM chapter WHERE work_id=?',
							)
							.get(workId)?.n,
					)
				: Number(current.priority_order)
			: null
		db.prepare(
			'UPDATE chapter SET priority_order=? WHERE work_id=? AND chapter_id=?',
		).run(next, workId, chapterId)
		return {
			workId,
			chapterId,
			revision: expectedRevision,
			priorityOrder: next,
		}
	})
}
