import { sanitizeUserFacingError } from '../../agent-runtime'
import type { CrewQueueSnapshotDto } from '../../contract/queue'
import { supersedeAssetTask, workAssetLabel } from '../../domain/assets'
import {
	assessTasks,
	duringProduction,
	ExecutionStore,
	hasPendingDemand,
	intent,
	type ProductionDemand,
	pendingRequests,
	productionDemand,
	queueEntry,
	requestTask,
	resumeIntent,
	resumePoints,
	startTask,
	stopIntent,
} from '../../domain/execution'
import { type DomainProject, DomainProjectError } from '../../domain/project'
import { duringChain } from '../../domain/script'
import { indexInterruptions, requestExplicitRetry } from './recovery/requests'
import {
	carryAppliedReview,
	openReviewRecovery,
	resumeAppliedReview,
} from './review-recovery'

export type ProductionSlotState = CrewQueueSnapshotDto['slotState']
export type QueuedWorkEntry = CrewQueueSnapshotDto['entries'][number]
export type QueuedWorkState = QueuedWorkEntry['state']
export interface ProductionQueueSnapshot extends CrewQueueSnapshotDto {
	queued: QueuedWorkEntry[]
	paused: QueuedWorkEntry[]
	waitingConfirm: QueuedWorkEntry[]
}
export interface WorkRunOutcome {
	status:
		| 'done'
		| 'waiting_confirm'
		| 'paused'
		| 'needs_attention'
		| 'preempted'
	detail?: string
	pendingReviewItemId?: string
	disposition?: 'awaiting_assets' | 'not_dispatched' | 'superseded'
	/** 只有这一章没做完，不妨碍做别的章。 */
	chapterOnly?: boolean
	imagePause?: boolean
}
export type WorkRunnerFn = (
	workId: string,
	signal: AbortSignal,
	demand: ProductionDemand,
) => Promise<WorkRunOutcome>
export interface ProductionSlotQueueOptions {
	runner: WorkRunnerFn
	resolveProject: (workId: string) => DomainProject
}
type Active = {
	workId: string
	controller: AbortController
	settled: Promise<void>
	reason?: 'preempted' | 'stopped' | 'shutdown'
}
type Waiter = { workId?: string; resolve: () => void }

export class ProductionSlotQueue {
	private readonly works = new Set<string>()
	private readonly listeners = new Set<
		(snapshot: ProductionQueueSnapshot) => void
	>()
	private readonly idleWaiters = new Set<Waiter>()
	private readonly reviewResumes = new Set<{
		workId: string
		controller: AbortController
	}>()
	private active: Active | null = null
	private sequence = 0
	private closing = false
	constructor(private readonly options: ProductionSlotQueueOptions) {}

	private project(id: string) {
		return this.options.resolveProject(id)
	}
	restore(workId: string) {
		const p = this.project(workId)
		const s = intent(p, workId)
		if (
			s.order === null &&
			!s.productionRequested &&
			!s.manualStop &&
			!s.resumeRequired &&
			!pendingRequests(p, workId).some(({ ref }) => ref.requestKind === 'image')
		)
			return
		this.works.add(workId)
		this.sequence = Math.max(this.sequence, s.order ?? 0)
	}
	private bind(workId: string) {
		this.works.add(workId)
		const p = this.project(workId)
		const s = intent(p, workId)
		if (s.order === null)
			p.database
				.prepare(
					'UPDATE work SET queue_order=?,queue_time=?,queue_revision=queue_revision+1 WHERE work_id=?',
				)
				.run(++this.sequence, Date.now(), workId)
		else this.sequence = Math.max(this.sequence, s.order)
		return p
	}
	private rank(workId: string, priority: number, order?: number) {
		this.project(workId)
			.database.prepare(`UPDATE work SET queue_priority=?,queue_order=coalesce(?,queue_order),queue_revision=queue_revision+1
  WHERE work_id=? AND (queue_priority!=? OR (? IS NOT NULL AND queue_order IS NOT ?))`)
			.run(
				priority,
				order ?? null,
				workId,
				priority,
				order ?? null,
				order ?? null,
			)
	}
	private boost(id: string) {
		const priorities = this.getSnapshot()
			.entries.filter(
				(e) => e.workId !== id && !e.manualStop && e.state !== 'done',
			)
			.map((e) => e.priority)
		this.rank(
			id,
			Math.max(
				intent(this.project(id), id).priority,
				1 + Math.max(0, ...priorities),
			),
		)
	}
	private projectStatus(id: string) {
		const p = this.project(id)
		const entry = queueEntry(p, id, this.isActive(id), (assetId) =>
			workAssetLabel(p, id, assetId),
		)
		if (p.store.getWork(id)?.status !== entry.state)
			p.store.updateWorkStatus(id, entry.state)
		return entry
	}
	enqueue(
		workId: string,
		options?: {
			title?: string
			priority?: number
			autoStart?: boolean
			demand?: ProductionDemand
			front?: boolean
			silent?: boolean
		},
	): QueuedWorkEntry {
		const p = this.bind(workId)
		requestTask(p, options?.demand ?? productionDemand(workId))
		if (options?.priority !== undefined) this.rank(workId, options.priority)
		let entry = this.projectStatus(workId)
		if (options?.front && entry.eligible) this.boost(workId)
		if (options?.autoStart !== false) this.advance()
		entry = this.projectStatus(workId)
		if (!options?.silent) this.publish()
		return entry
	}
	setPriority(workId: string, priority: number) {
		if (!this.works.has(workId)) return
		this.rank(workId, priority)
		this.publish()
		return this.getEntry(workId)
	}
	reorder({
		workId,
		afterWorkId,
		expectedRevision,
	}: {
		workId: string
		afterWorkId: string | null
		expectedRevision: number
	}) {
		const rows = this.getSnapshot().entries.filter(
			(e) => !e.manualStop && e.state !== 'done' && e.state !== 'running',
		)
		const index = rows.findIndex((r) => r.workId === workId)
		if (index < 0 || rows[index].revision !== expectedRevision)
			throw new DomainProjectError('conflict', '等待队列已变化，请重新调整。')
		const [entry] = rows.splice(index, 1)
		const dest =
			afterWorkId === null
				? 0
				: rows.findIndex((e) => e.workId === afterWorkId) + 1
		if (afterWorkId !== null && !dest)
			throw new DomainProjectError('conflict', '请选择队列中的另一部等待作品。')
		rows.splice(dest, 0, entry)
		if (index !== dest)
			for (const row of rows) this.rank(row.workId, 0, ++this.sequence)
		this.publish()
	}
	async prioritizeAndSwitch(
		workId: string,
		options?: { title?: string; preemptActive?: boolean },
	) {
		const p = this.bind(workId)
		const saved = intent(p, workId)
		if (
			!saved.productionRequested &&
			!saved.manualStop &&
			!saved.resumeRequired &&
			!resumePoints(p, workId).some((ref) => ref.resultUnknown)
		)
			requestTask(p, productionDemand(workId))
		this.boost(workId)
		const target = this.projectStatus(workId)
		const current = this.active
		if (
			current &&
			current.workId !== workId &&
			options?.preemptActive !== false &&
			target.eligible &&
			!current.reason
		) {
			current.reason = 'preempted'
			current.controller.abort(new Error('立即切换作品'))
			await current.settled
		}
		this.advance()
		this.publish()
	}
	async hardStop(workId: string, reason?: string) {
		const existed = this.works.has(workId)
		for (const waiting of this.reviewResumes)
			if (waiting.workId === workId) waiting.controller.abort()
		const p = this.bind(workId)
		stopIntent(p, workId, reason)
		const active = this.active
		if (active?.workId === workId) {
			active.reason = 'stopped'
			active.controller.abort(new Error(reason ?? '已停止制作'))
			this.publish()
			await active.settled
		}
		this.publish()
		return existed
	}
	async resume(workId: string, chapterId?: string, signal?: AbortSignal) {
		signal?.throwIfAborted()
		const p = this.project(workId)
		// 文字回复可随制作继续；结果不明的付费绘图必须逐张确认。
		for (const { row, owner, retryable, ref } of pendingRequests(p, workId))
			if (
				retryable &&
				row.state === 'unknown' &&
				ref.requestKind !== 'image' &&
				(owner || ref.requestKind !== 'text')
			)
				await requestExplicitRetry(p, {
					workId,
					requestKey: row.requestKey,
					executionId: row.executionId,
				})
		signal?.throwIfAborted()
		this.bind(workId)
		const review = openReviewRecovery(p, workId, chapterId)
		if (review) {
			const waiting = { workId, controller: new AbortController() }
			this.reviewResumes.add(waiting)
			const recoverySignal = signal
				? AbortSignal.any([signal, waiting.controller.signal])
				: waiting.controller.signal
			let resumed: boolean
			try {
				resumed = await resumeAppliedReview(p, review, recoverySignal)
				recoverySignal.throwIfAborted()
			} finally {
				this.reviewResumes.delete(waiting)
			}
			if (!resumed) {
				// The blocked chapter cannot run. A separately queued action can
				// still proceed through the ordinary work-wide continue control.
				if (chapterId || !assessTasks(p, workId).resumable) return false
				resumeIntent(p, workId)
			}
		} else resumeIntent(p, workId, chapterId)
		const remaining = assessTasks(p, workId)
		if (
			!remaining.runnable.length &&
			!remaining.activeTaskIds.length &&
			!remaining.blockingItemIds.length &&
			!pendingRequests(p, workId).some(({ ref }) => ref.requestKind === 'image')
		)
			requestTask(p, productionDemand(workId, chapterId))
		this.projectStatus(workId)
		this.advance()
		this.publish()
		return true
	}
	async remove(workId: string) {
		if (this.active?.workId === workId)
			await this.hardStop(workId, '作品工程已释放')
		const removed = this.works.delete(workId)
		this.publish()
		return removed
	}
	async shutdown() {
		this.closing = true
		const active = this.active
		if (active) {
			active.reason = 'shutdown'
			active.controller.abort(new Error('创作端正在关闭'))
			await active.settled
		}
		this.listeners.clear()
	}
	isActive(workId: string) {
		return this.active?.workId === workId && this.active.reason !== 'stopped'
	}
	getActiveWorkId() {
		return this.active?.workId ?? null
	}
	getActiveSignal(workId: string) {
		return this.active?.workId === workId
			? this.active.controller.signal
			: undefined
	}
	getEntry(workId: string) {
		if (!this.works.has(workId)) return
		const project = this.project(workId)
		return queueEntry(project, workId, this.isActive(workId), (assetId) =>
			workAssetLabel(project, workId, assetId),
		)
	}
	getSnapshot(): ProductionQueueSnapshot {
		const entries = [...this.works]
			.flatMap((id) => this.getEntry(id) ?? [])
			.sort(
				(a, b) =>
					Number(a.manualStop) - Number(b.manualStop) ||
					b.priority - a.priority ||
					a.order - b.order,
			)
		return {
			slotState: this.active ? 'running' : 'idle',
			activeWorkId: this.getActiveWorkId(),
			entries,
			queued: entries.filter((e) => e.state === 'queued'),
			paused: entries.filter((e) => e.manualStop),
			waitingConfirm: entries.filter((e) => e.state === 'waiting_confirm'),
		}
	}
	subscribe(listener: (snapshot: ProductionQueueSnapshot) => void) {
		this.listeners.add(listener)
		return () => {
			this.listeners.delete(listener)
		}
	}
	private idle(workId?: string) {
		return (
			!this.active ||
			(workId !== undefined &&
				this.active.workId !== workId &&
				!this.getEntry(workId)?.eligible)
		)
	}
	waitForIdle(workId?: string) {
		if (this.idle(workId)) return Promise.resolve()
		const { promise, resolve } = Promise.withResolvers<void>()
		this.idleWaiters.add({ workId, resolve })
		return promise
	}
	publish() {
		if (!this.closing && this.listeners.size) {
			const snapshot = this.getSnapshot()
			for (const listener of this.listeners) listener(snapshot)
		}
		for (const waiter of this.idleWaiters)
			if (this.idle(waiter.workId)) {
				waiter.resolve()
				this.idleWaiters.delete(waiter)
			}
	}
	advance() {
		if (this.active || this.closing) return
		const entry = this.getSnapshot().entries.find((e) => e.eligible)
		if (!entry) return
		const { workId } = entry
		const controller = new AbortController()
		const { promise, resolve } = Promise.withResolvers<void>()
		const run: Active = { workId, controller, settled: promise }
		this.active = run
		void this.consume(run).finally(() => {
			this.active = null
			this.projectStatus(workId)
			this.advance()
			this.publish()
			resolve()
		})
	}
	// 同作仍有退稿或修复可执行时直接续用当前槽；绝不以“待确认”三个字决定是否让槽。
	private async consume(run: Active) {
		const { workId, controller } = run
		const project = this.project(workId)
		const db = project.database
		const store = new ExecutionStore(project)
		while (!controller.signal.aborted) {
			const demand = assessTasks(project, workId).runnable[0]
			if (!demand) break
			const task = startTask(project, demand)
			// 接上了，上次留下的中断提示就该消失。
			indexInterruptions(project, workId)
			project.store.updateWorkStatus(workId, 'running')
			this.publish()
			let result: WorkRunOutcome
			try {
				result = await duringProduction(project, task, () =>
					duringChain<WorkRunOutcome>(
						project,
						task,
						controller.signal,
						(s) => this.options.runner(workId, s, task),
						{ status: 'needs_attention', disposition: 'superseded' },
					),
				)
			} catch (error) {
				result = {
					status: 'needs_attention',
					detail: sanitizeUserFacingError(error, '制作中断，请查看本次任务。'),
				}
			}
			project.store.runInTransaction(() => {
				if (
					controller.signal.aborted ||
					result.status === 'paused' ||
					result.status === 'preempted'
				) {
					store.interrupt(task.executionId, run.reason ?? 'interrupted')
					indexInterruptions(project, workId)
					if (run.reason === 'shutdown')
						db.prepare('UPDATE work SET resume_required=1 WHERE work_id=?').run(
							workId,
						)
					if (!run.reason)
						db.prepare(
							'UPDATE work SET resume_required=1,queue_reason=? WHERE work_id=?',
						).run(result.detail ?? null, workId)
					return
				}
				if (result.disposition === 'superseded') {
					store.supersede(task.executionId)
					if (task.kind === 'asset') supersedeAssetTask(project, task)
				} else if (
					result.status === 'needs_attention' &&
					result.disposition !== 'awaiting_assets'
				) {
					store.interrupt(task.executionId, 'needs_attention')
					indexInterruptions(project, workId)
					// 单图仍要等原请求获准才能接续，不要把排在后面的制作也停下。
					if (
						task.kind === 'asset' &&
						pendingRequests(project, workId).some(
							({ ref, row }) =>
								ref.requestKind === 'image' && row.targetId === task.targetId,
						)
					)
						return
					db.prepare(
						"UPDATE work SET status='needs_attention',resume_required=1,queue_reason=? WHERE work_id=?",
					).run(result.detail ?? null, workId)
					return
				} else store.deliver(task.executionId, result.status)
				indexInterruptions(project, workId)
				db.prepare(
					'UPDATE work SET resume_chapter_id=NULL,queue_reason=? WHERE work_id=?',
				).run(result.detail ?? null, workId)
				if (result.status === 'waiting_confirm') {
					const continuation = requestTask(project, productionDemand(workId))
					if (result.pendingReviewItemId)
						carryAppliedReview(
							project,
							workId,
							result.pendingReviewItemId,
							task.taskId,
							store.get(continuation).taskId,
						)
					if (!assessTasks(project, workId).blockingItemIds.length) {
						// 未生成可识别事项时不能空转，也不能假定已经获准越过该步骤。
						db.prepare(
							"UPDATE work SET resume_required=1,status='needs_attention' WHERE work_id=?",
						).run(workId)
					}
				}
				if (!hasPendingDemand(project, workId))
					db.prepare(
						'UPDATE work SET production_requested=0,status=? WHERE work_id=?',
					).run(
						result.status === 'needs_attention' ? 'needs_attention' : 'done',
						workId,
					)
			})
			if (result.status === 'paused' || result.status === 'preempted') break
		}
	}
}
