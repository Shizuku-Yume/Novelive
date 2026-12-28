import type { CommandOutput } from '../../contract'
import { requestExplicitRetry } from '../../crew'
import {
	intent,
	resumeIntent,
	setChapterPriority,
	stopIntent,
} from '../../domain/execution'
import { type DomainProject, DomainProjectError } from '../../domain/project'
import { requestFailedRetries } from './assets'
import { toCrewQueueSnapshotDto } from './dto'
import { readPreflight, requireProductionReady } from './preflight'
import { retrySessionTail } from './sessions'
import type { CapabilityHandlerModule, CrewHandlerContext } from './types'

export const queueHandlerModule: CapabilityHandlerModule<CrewHandlerContext> = {
	capability: 'queue',
	register(registry, ctx) {
		registry.register('config.preflight', (input) =>
			ctx.runWrapped(() => readPreflight(ctx, input)),
		)
		registry.register('crew.start', async (input) =>
			ctx.withWorkTurn(input.workId, async ({ controller }) => {
				const project = await ctx.openProjectForWork(input.workId)
				controller.signal.throwIfAborted()
				const work = project.store.getWork(input.workId)
				if (!work) {
					throw new DomainProjectError('not_found', '找不到作品', input.workId)
				}
				const saved = intent(project, input.workId)
				if (saved.resumeRequired)
					throw new DomainProjectError('conflict', '请从制作中断处继续。')
				await requireProductionReady(ctx, project, { workId: input.workId })
				controller.signal.throwIfAborted()
				if (saved.manualStop) resumeIntent(project, input.workId)
				ctx.manuallyStoppedWorks.delete(input.workId)
				const scheduler = ctx.ensureScheduler(input.workId, project)
				scheduler.enqueueWork(input.workId, {
					title: work.title,
					...(input.priority !== undefined ? { priority: input.priority } : {}),
					...(input.autoStart !== undefined
						? { autoStart: input.autoStart }
						: {}),
				})
				const updated = project.store.getWork(input.workId) ?? work
				ctx
					.getRoleRuntime(input.workId, project)
					.publishWorkRoleSummary(input.workId)
				return {
					queued: true,
					workStatus: updated.status,
					queue: toCrewQueueSnapshotDto(scheduler.getQueueSnapshot()),
				}
			}),
		)

		registry.register('crew.stop', async (input) =>
			ctx.runWrapped(async () => {
				const { workId, reason } = input
				const inProgress = ctx.workStops.get(workId)
				if (inProgress) return inProgress
				ctx.manuallyStoppedWorks.add(workId)
				// Invalidate every turn in this work generation, including turns
				// awaiting model, tool context, attachments or history setup.
				const turns = [...(ctx.workTurns.get(workId) ?? [])]
				const existingRuntime = ctx.runtimes.get(workId)
				const activeRuns = existingRuntime?.registry.listActive(workId) ?? []
				const stop = (async () => {
					let halted: Promise<boolean>
					let project: DomainProject
					try {
						project = await ctx.openProjectForWork(workId)
						stopIntent(project, workId, reason)
						// 先停制作流程，再停各成员：流程要知道是整部停下，不是某一步没做成。
						halted = ctx
							.ensureScheduler(workId, project)
							.hardStopWork(workId, reason)
					} finally {
						for (const turn of turns) turn.controller.abort()
						existingRuntime?.abortWork(workId)
					}
					const scheduler = ctx.ensureScheduler(workId, project)
					const runtime = ctx.getRoleRuntime(workId, project)
					const [stoppedQueue] = await Promise.all([
						halted,
						Promise.allSettled([
							...turns.map((turn) => turn.settled),
							...activeRuns.map((entry) => entry.runPromise),
						]),
					])
					for (const turn of turns) {
						if (!turn.sessionId) continue
						const session = project.store.getSession(turn.sessionId)
						if (session?.status === 'running' || session?.status === 'idle') {
							project.store.updateSessionStatus(turn.sessionId, 'interrupted')
						}
					}
					runtime.publishWorkRoleSummary(workId)
					return {
						stopped: stoppedQueue || turns.length > 0 || activeRuns.length > 0,
						workStatus: project.store.getWork(workId)?.status ?? 'paused',
						queue: toCrewQueueSnapshotDto(scheduler.getQueueSnapshot()),
					} satisfies CommandOutput<'crew.stop'>
				})()
				ctx.workStops.set(workId, stop)
				try {
					return await stop
				} finally {
					ctx.workStops.delete(workId)
				}
			}),
		)

		registry.register('crew.resume', async (input) =>
			ctx.withWorkTurn(input.workId, async ({ controller }) => {
				const project = await ctx.openProjectForWork(input.workId)
				controller.signal.throwIfAborted()
				const work = project.store.getWork(input.workId)
				if (!work) {
					throw new DomainProjectError('not_found', '找不到作品', input.workId)
				}
				// 指定章节只决定优先顺序，不限制这轮制作的其他章节。
				await requireProductionReady(ctx, project, input, { wholeWork: true })
				controller.signal.throwIfAborted()
				// 只在创作者点继续时放行；调度器内部接续、切换作品都不解除暂停。
				await ctx.deps.resumeImageQuota?.()
				controller.signal.throwIfAborted()
				const scheduler = ctx.ensureScheduler(input.workId, project)
				if (input.retryFailed) requestFailedRetries(ctx, project, input.workId)
				const resumed = await scheduler.resumeWork(
					input.workId,
					input.chapterId,
					controller.signal,
				)
				controller.signal.throwIfAborted()
				if (resumed) ctx.manuallyStoppedWorks.delete(input.workId)
				const updated = project.store.getWork(input.workId) ?? work
				ctx
					.getRoleRuntime(input.workId, project)
					.publishWorkRoleSummary(input.workId)
				return {
					resumed,
					workStatus: updated.status,
					queue: toCrewQueueSnapshotDto(scheduler.getQueueSnapshot()),
				}
			}),
		)

		registry.register('crew.queue', async () =>
			ctx.runWrapped(async () => {
				await ctx.ensureRecovered()
				const scheduler = ctx.getScheduler()
				if (!scheduler) {
					return {
						slotState: 'idle' as const,
						activeWorkId: null,
						entries: [],
					}
				}
				return toCrewQueueSnapshotDto(scheduler.getQueueSnapshot())
			}),
		)

		registry.register('crew.prioritize', async (input) =>
			ctx.runWrapped(async () => {
				const project = await ctx.openProjectForWork(input.workId)
				const work = project.store.getWork(input.workId)
				await requireProductionReady(ctx, project, { workId: input.workId })
				const scheduler = ctx.ensureScheduler(input.workId, project)
				await scheduler.switchPriorityWork(input.workId, {
					...(work ? { title: work.title } : {}),
					...(input.preemptActive !== undefined
						? { preemptActive: input.preemptActive }
						: {}),
				})
				return toCrewQueueSnapshotDto(scheduler.getQueueSnapshot())
			}),
		)

		registry.register('crew.queue.reorder', async (input) =>
			ctx.runWrapped(async () => {
				const project = await ctx.openProjectForWork(input.workId)
				const scheduler = ctx.ensureScheduler(input.workId, project)
				scheduler.queue.reorder(input)
				return toCrewQueueSnapshotDto(scheduler.getQueueSnapshot())
			}),
		)
		registry.register('workflow.chapter.setPriority', async (input) =>
			ctx.runWrapped(async () => {
				const project = await ctx.openProjectForWork(input.workId)
				const scheduler = ctx.ensureScheduler(input.workId, project)
				const change = setChapterPriority(project, input)
				scheduler.queue.publish()
				return {
					...change,
					queue: toCrewQueueSnapshotDto(scheduler.getQueueSnapshot()),
				}
			}),
		)
		registry.register('crew.request.retry', async (input) =>
			ctx.runWrapped(async () => {
				const { workId } = input
				const project = await ctx.openProjectForWork(workId)
				const scheduler = ctx.ensureScheduler(workId, project)
				const standalone = project.database
					.prepare(`SELECT e.session_id,e.tail_entry_id FROM model_request r
					JOIN task_execution e USING(execution_id)
					WHERE r.execution_id=? AND r.request_key=? AND r.target_id=e.session_id
					AND r.state='unknown' AND e.work_id=? AND e.status='interrupted' AND e.task_kind IS NULL
					AND json_extract(e.input_ref,'$.productionExecutionId') IS NULL AND e.session_id NOT GLOB 'child:*'
					AND e.tail_entry_id IS NOT NULL`)
					.get(input.executionId, input.requestKey, workId)
				if (standalone) {
					await retrySessionTail(ctx, {
						workId,
						sessionId: String(standalone.session_id),
						tailEntryId: String(standalone.tail_entry_id),
						interruptedExecutionId: input.executionId,
					})
					return toCrewQueueSnapshotDto(scheduler.getQueueSnapshot())
				}
				const result = await requestExplicitRetry(
					project,
					input,
					ctx.deps.verifyModelRequest,
				)
				if (result === 'retry') {
					if (
						project.database
							.prepare(`SELECT 1 FROM model_request r JOIN task_execution e USING(execution_id)
								WHERE r.request_key=? AND json_extract(e.input_ref,'$.assetId')=r.target_id`)
							.get(input.requestKey)
					)
						await ctx.deps.resumeImageQuota?.()
					scheduler.queue.restore(workId)
					if (!intent(project, workId).manualStop) scheduler.queue.advance()
				}
				scheduler.queue.publish()
				return toCrewQueueSnapshotDto(scheduler.getQueueSnapshot())
			}),
		)
	},
}
