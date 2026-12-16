import { randomUUID } from 'node:crypto'
import type { CrewQueueSnapshotDto, ResumeRef } from '../../contract/queue'
import type { InputRef } from '../../contract/refs'
import { type DomainProject, DomainProjectError } from '../project'
import { ExecutionStore } from './executions'
import { productionOwnerJoin, unverifiedImageRequests } from './requests'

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
	inputRef: string
	dependencies: string
}
export function assessTasks(project: DomainProject, workId: string) {
	const db = project.database
	const state = intent(project, workId)
	const items = db
		.prepare(
			"SELECT item_id,blocking_scope,blocked_ids,reason FROM crew_item WHERE work_id=? AND status='open' AND blocking_scope!='none' ORDER BY priority DESC,created_at",
		)
		.all(workId)
	const blocked = items.map((i) => ({
		scope: i.blocking_scope,
		ids: JSON.parse(String(i.blocked_ids)) as string[],
		reason: String(i.reason),
		itemId: String(i.item_id),
	}))
	const rows = db
		.prepare(`SELECT execution_id AS executionId,task_id AS taskId,task_kind AS kind,target_id AS targetId,status,input_ref AS inputRef,dependency_ids AS dependencies
 FROM task_execution WHERE work_id=? AND task_kind IS NOT NULL AND status IN ('queued','running','interrupted','held')
 ORDER BY CASE WHEN task_kind='production' THEN 1 ELSE 0 END,rowid`)
		.all(workId) as unknown as DemandRow[]
	// 会话尾轮由 session.retry 处理。制作执行的未知凭据不因继续、插队或清空事项而消失。
	const unresolved = db
		.prepare(`SELECT owner.task_id,owner.task_kind,r.request_key,r.target_id FROM model_request r JOIN task_execution e USING(execution_id)
 ${productionOwnerJoin} WHERE e.work_id=? AND e.status='interrupted'
 AND owner.execution_id IS NOT NULL
 AND r.state IN ('unknown','requested','accepted') AND r.retry_approved_at IS NULL`)
		.all(workId)
	const unverified = unverifiedImageRequests(project, workId)
	const runnable: ProductionDemand[] = []
	let resumable = false
	const activeTaskIds: string[] = []
	const blockingItemIds = new Set<string>()
	let reason = state.reason
	for (const row of rows) {
		if (row.status === 'running') {
			activeTaskIds.push(row.taskId)
			continue
		}
		const inputRef = JSON.parse(row.inputRef) as InputRef
		const unknown = unresolved.filter(
			(r) =>
				r.task_id === row.taskId ||
				(row.kind === 'production' && r.task_kind === 'production') ||
				(row.kind === 'asset' && r.target_id === row.targetId),
		)
		const image =
			row.kind === 'asset' && row.targetId
				? unverified.get(row.targetId)
				: undefined
		if (unknown.length || image) {
			if (image) blockingItemIds.add(image)
			for (const r of unknown) blockingItemIds.add(String(r.request_key))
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
				!(row.kind === 'asset' && row.status === 'queued'))
		)
			continue
		if (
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
		return { ...demand, executionId: started.executionId }
	})
}

export function resumePoints(
	project: DomainProject,
	workId: string,
): ResumeRef[] {
	// 和恢复、显式重试使用同一制作归属。独立对话的中断只属于会话，不是本作的恢复点。
	const points =
		project.database.prepare(`SELECT json_extract(e.input_ref,'$.chapterId') chapter_id,
 r.request_key,coalesce(c.title,s.title) request_label
 FROM task_execution e ${productionOwnerJoin}
 LEFT JOIN model_request r ON r.execution_id=e.execution_id AND r.state='unknown' AND r.retry_approved_at IS NULL
 LEFT JOIN chapter c ON c.work_id=e.work_id AND c.chapter_id=json_extract(e.input_ref,'$.chapterId')
 LEFT JOIN session s ON s.work_id=e.work_id AND s.session_id=e.session_id
 WHERE e.execution_id=? AND owner.execution_id IS NOT NULL ORDER BY r.rowid`)
	return new ExecutionStore(project).listResumeRefs(workId).flatMap((ref) =>
		points.all(ref.executionId).map((row) => ({
			...ref,
			...(row.chapter_id ? { chapterId: String(row.chapter_id) } : {}),
			...(row.request_key
				? {
						requestKey: String(row.request_key),
						resultUnknown: true,
						...(row.request_label
							? { requestLabel: String(row.request_label) }
							: {}),
					}
				: {}),
		})),
	)
}
export function queueEntry(
	project: DomainProject,
	workId: string,
	active: boolean,
): CrewQueueSnapshotDto['entries'][number] {
	const {
		state: s,
		runnable,
		resumable,
		activeTaskIds,
		blockingItemIds,
		reason,
	} = assessTasks(project, workId)
	const eligible = Boolean(
		s.productionRequested &&
			!s.manualStop &&
			(!s.resumeRequired || runnable.some((r) => r.kind === 'asset')) &&
			(activeTaskIds.length || runnable.length),
	)
	const resumeRefs = resumePoints(project, workId)
	const unknown = resumeRefs.some((r) => r.resultUnknown)
	const state = s.manualStop
		? 'paused'
		: active
			? 'running'
			: eligible ||
					(resumeRefs.some((r) => r.reason === 'preempted') &&
						!s.resumeRequired)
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
