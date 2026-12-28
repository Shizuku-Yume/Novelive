/** Crew app assembly: instantiates crew domain services, registers crew capability handler modules, and manages crew work lifecycle/shutdown (host runtime assembly lives in `./host/runtime.ts`). */

import {
	AgentRuntimeError,
	CrewStreamBus,
	RoleSessionRuntime,
} from '../agent-runtime'
import type { CommandOutput } from '../contract'
import {
	ConcurrentAssetPool,
	CrewWorkflowScheduler,
	recoverProduction,
} from '../crew'
import {
	bindWorkStyleLoader,
	type DomainProject,
	DomainProjectError,
} from '../domain'
import { boardDelta, projectionSeq } from '../domain/board'
import { intent } from '../domain/execution'
import { itemSequence } from '../domain/items'
import { bindRoleDefaults, preferences } from '../domain/settings'
import { toCrewCommandError } from './command-errors'
import {
	type CrewAppDependencies,
	type CrewCommandHandlers,
	type CrewCommandName,
	type CrewCommandRegistryLike,
	type CrewHandlerContext,
	type CrewResolvedModelTarget,
	collectCrewHandlers,
	publishItems,
	recoverDecisions,
	recoverPlaceholderPublications,
	recoverUndispatchedSessionTurns,
	refreshQueueReceipts,
	recordExternalAssetReplaced as runRecordExternalAssetReplaced,
	recordManualChapterSave as runRecordManualChapterSave,
	toCrewQueueSnapshotDto,
	type WorkTurn,
} from './handlers'
import {
	type CrewAssetCache,
	type CrewEventProjector,
	type CrewSchedulerEventService,
	createCrewAssetCache,
	createCrewEventProjector,
	createProducerVoice,
	createSchedulerEventService,
	createWorkProjectRegistry,
	type WorkProjectRegistry,
} from './services'

export type {
	CrewAppDependencies,
	CrewCommandHandlers,
	CrewCommandRegistryLike,
	CrewResolvedModelTarget,
}

export class CrewAppRuntime {
	private readonly deps: CrewAppDependencies
	private readonly streamBus: CrewStreamBus
	private readonly projectRegistry: WorkProjectRegistry
	private readonly assetCache: CrewAssetCache
	private readonly eventProjector: CrewEventProjector
	private readonly schedulerEvents: CrewSchedulerEventService
	private readonly producerVoice: ReturnType<typeof createProducerVoice>
	private readonly runtimes = new Map<string, RoleSessionRuntime>()
	private readonly subscribedSessions = new Map<
		string,
		{ workId: string; unsubscribe: () => void }
	>()
	private readonly activeSessionTurns = new Map<string, AbortController>()
	private scheduler: CrewWorkflowScheduler | null = null
	private readonly manuallyStoppedWorks = new Set<string>()
	private readonly workTurns = new Map<string, Set<WorkTurn>>()
	private readonly workStops = new Map<
		string,
		Promise<CommandOutput<'crew.stop'>>
	>()
	private unsubSummary: (() => void) | null = null
	private closed = false
	private readonly handlerContext: CrewHandlerContext
	private startup?: Promise<void>
	private readonly restored = new Map<string, Promise<void>>()
	private readonly projectionSequences = new Map<string, number>()
	private readonly itemSequences = new Map<string, number>()

	constructor(deps: CrewAppDependencies) {
		this.deps = deps
		this.streamBus = new CrewStreamBus({
			summaryIntervalMs: 200,
			deltaIntervalMs: 50,
		})
		this.projectRegistry = createWorkProjectRegistry({
			resolveProjectDir: (workId) => this.deps.resolveProjectDir(workId),
			isClosed: () => this.closed,
		})
		this.assetCache = createCrewAssetCache(this.deps.cacheDir)
		this.eventProjector = createCrewEventProjector({
			publishEvent: (envelope) => this.deps.publishEvent(envelope),
			getOpenProject: (workId) => this.projectRegistry.getOpen(workId),
		})
		this.schedulerEvents = createSchedulerEventService({
			assetCache: this.assetCache,
			eventProjector: this.eventProjector,
			getRuntime: (workId) => this.runtimes.get(workId),
			getOpenProject: (workId) => this.projectRegistry.getOpen(workId),
		})
		this.producerVoice = createProducerVoice(this.deps)
		this.unsubSummary = this.streamBus.subscribeSummary((event) => {
			this.eventProjector.publishSummaryEvent(event)
		})
		this.handlerContext = {
			deps: this.deps,
			streamBus: this.streamBus,
			runtimes: this.runtimes,
			subscribedSessions: this.subscribedSessions,
			activeSessionTurns: this.activeSessionTurns,
			sessionDeltaTail: this.eventProjector.sessionDeltaTail,
			manuallyStoppedWorks: this.manuallyStoppedWorks,
			workTurns: this.workTurns,
			workStops: this.workStops,
			isClosed: () => this.closed,
			getScheduler: () => this.scheduler,
			ensureRecovered: () => this.ensureRecovered(),
			openProjectForWork: async (workId) => {
				await this.ensureRecovered()
				const project = await this.projectRegistry.openForWork(workId)
				bindWorkStyleLoader(project, this.deps.loadWorkStyle)
				bindRoleDefaults(
					project,
					(await this.deps.readCrewConfig?.())?.production?.roleSettings,
				)
				if (project.store.getWork(workId) && !this.restored.has(workId)) {
					this.ensureScheduler(workId, project).queue.restore(workId)
					await this.restoreWork(workId, project)
				} else await this.restored.get(workId)
				return project
			},
			getRoleRuntime: (workId, project) => this.getRoleRuntime(workId, project),
			ensureScheduler: (workId, project) =>
				this.ensureScheduler(workId, project),
			publishWorkEvent: (workId, event) =>
				this.eventProjector.publishWorkEvent(workId, event),
			publishSessionDeltaEvent: (delta) =>
				this.eventProjector.publishSessionDeltaEvent(delta),
			publishAlert: (workId, payload) =>
				this.eventProjector.publishAlert(workId, payload),
			copyProjectImageToCache: (project, relativePath) =>
				this.assetCache.copyProjectImageToCache(project, relativePath),
			withWorkTurn: (workId, fn) => this.withWorkTurn(workId, fn),
			runWrapped: (fn) => this.runWrapped(fn),
		}
	}

	private restoreWork(workId: string, project: DomainProject) {
		const pending = this.restored.get(workId)
		if (pending) return pending
		const task = (async () => {
			this.itemSequences.set(workId, itemSequence(project, workId))
			this.projectionSequences.set(workId, projectionSeq(project, workId))
			const runtime = this.getRoleRuntime(workId, project)
			if (intent(project, workId).manualStop)
				this.manuallyStoppedWorks.add(workId)
			const scheduler = this.ensureScheduler(workId, project)
			await recoverProduction(
				project,
				workId,
				runtime,
				this.deps.verifyModelRequest,
			)
			scheduler.queue.restore(workId)
			await recoverPlaceholderPublications(this.handlerContext, project, workId)
			await recoverDecisions(this.handlerContext, project, workId)
			if (!this.manuallyStoppedWorks.has(workId))
				await recoverUndispatchedSessionTurns(
					this.handlerContext,
					project,
					workId,
				)
		})()
		this.restored.set(workId, task)
		return task
	}

	private ensureRecovered() {
		this.startup ??= (async () => {
			const ids = (await this.deps.listBoundWorkIds?.()) ?? []
			const bound = new Map<string, DomainProject>()
			// 先还原所有作品的全局次序，再允许任一决定回队，最后才可取槽。
			// 文件夹被删、移走或读不了的作品只跳过它自己，书库会提示重新定位。
			const skip = (id: string) => (error: unknown) => {
				console.warn('Could not restore a work', { workId: id, error })
				return undefined
			}
			for (const id of new Set(ids)) {
				const project = await this.projectRegistry
					.openForWork(id)
					.catch(skip(id))
				if (!project) continue
				bindWorkStyleLoader(project, this.deps.loadWorkStyle)
				bindRoleDefaults(
					project,
					(await this.deps.readCrewConfig?.())?.production?.roleSettings,
				)
				if (!project.store.getWork(id)) continue
				this.ensureScheduler(id, project).queue.restore(id)
				bound.set(id, project)
			}
			for (const [workId, project] of bound)
				await this.restoreWork(workId, project).catch(skip(workId))
			if (this.deps.resolveModel) this.scheduler?.queue.advance()
			this.scheduler?.queue.publish()
		})()
		return this.startup
	}

	private emitItemDeltas() {
		for (const [id, seq] of this.itemSequences) {
			const project = this.projectRegistry.getOpen(id)
			if (!project) continue
			const delta = boardDelta(
				project,
				id,
				this.projectionSequences.get(id) ?? 0,
			)
			if (delta) {
				this.projectionSequences.set(id, delta.seq)
				this.handlerContext.publishWorkEvent(id, {
					type: 'crew.boardChanged',
					payload: delta,
				})
			}
			const next = itemSequence(project, id)
			if (next !== seq) {
				this.itemSequences.set(id, next)
				publishItems(this.handlerContext, project, id, seq)
			}
		}
	}

	private getRoleRuntime(
		workId: string,
		project: DomainProject,
	): RoleSessionRuntime {
		let runtime = this.runtimes.get(workId)
		if (!runtime) {
			runtime = new RoleSessionRuntime({
				project,
				streamBus: this.streamBus,
			})
			this.runtimes.set(workId, runtime)
		}
		return runtime
	}

	openStyleProject(workId: string) {
		return this.handlerContext.openProjectForWork(workId)
	}
	private resolveProject(targetWorkId: string): DomainProject {
		const project =
			this.projectRegistry.getOpen(targetWorkId) ??
			this.runtimes.get(targetWorkId)?.project
		if (!project) {
			throw new DomainProjectError(
				'not_found',
				'未找到对应的作品工程',
				targetWorkId,
			)
		}
		return project
	}

	private ensureScheduler(
		workId: string,
		project: DomainProject,
	): CrewWorkflowScheduler {
		this.projectRegistry.registerOpen(workId, project)
		this.getRoleRuntime(workId, project)
		if (this.scheduler) {
			const snapshot = this.scheduler.getQueueSnapshot()
			if (
				!this.projectRegistry.isTrackedOpen(this.scheduler.project) &&
				snapshot.entries.length === 0 &&
				snapshot.activeWorkId === null
			) {
				this.scheduler = null
			} else {
				return this.scheduler
			}
		}
		const customPaintAsset = this.deps.paintAsset
		const resolveTarget: NonNullable<CrewAppDependencies['resolveModel']> = (
			role,
			context,
		) => {
			if (!this.deps.resolveModel) {
				throw new AgentRuntimeError({
					code: 'invalid_state',
					title: '模型解析未就绪',
					message: '当前运行时尚未配置模型解析器，请在设置中完成模型配置。',
					suggestion: '前往设置页配置文本与图像模型。',
					actions: ['open_settings'],
					retryable: false,
				})
			}
			const current = preferences(
				this.resolveProject(context.workId),
				context.workId,
			)
			return this.deps.resolveModel(role, {
				...context,
				workOverrides: current.memberModelOverrides,
			})
		}
		this.scheduler = new CrewWorkflowScheduler({
			assetPool: new ConcurrentAssetPool({
				readConcurrency: async () =>
					(await this.deps.readCrewConfig?.())?.models?.image?.concurrency,
			}),
			readWriterCatalog: this.deps.writerCatalog?.readWriterCatalog,
			readImagePause: this.deps.readImagePause,
			project,
			resolveProject: (targetWorkId) => this.resolveProject(targetWorkId),
			resolveRuntime: (targetWorkId, targetProject) =>
				this.getRoleRuntime(targetWorkId, targetProject),
			resolveModel: async (role, context) =>
				(await resolveTarget(role, context)).model,
			resolveApiKey: async (role, context) =>
				(await resolveTarget(role, context)).apiKey,
			toolContextFactory: async (ctxInput) => {
				const base = this.deps.toolContextFactory
					? await this.deps.toolContextFactory(ctxInput)
					: {
							project: ctxInput.project,
							workId: ctxInput.workId,
							volumeId: ctxInput.volumeId,
						}
				return base
			},
			streamFn: this.deps.streamFn,
			fetch: this.deps.fetch,
			paintAsset: customPaintAsset
				? this.schedulerEvents.wrapPaintAsset(customPaintAsset)
				: undefined,
			inspectAsset: this.deps.inspectAsset,
			onRework: (batch) =>
				this.handlerContext.publishWorkEvent(batch.workId, {
					type: 'crew.reworkChanged',
					payload: batch,
				}),
			onEvent: (event, localOnly) => {
				this.schedulerEvents.handleEvent(event)
				if (!localOnly)
					this.producerVoice.handle(this.runtimes.get(event.workId), event)
				this.emitItemDeltas()
			},
		})
		this.scheduler.subscribeQueue((snapshot) => {
			const queue = toCrewQueueSnapshotDto(snapshot)
			for (const entry of queue.entries) {
				const current = this.resolveProject(entry.workId)
				refreshQueueReceipts(this.handlerContext, current, entry.workId, queue)
			}
			this.emitItemDeltas()
			this.handlerContext.publishWorkEvent(
				queue.activeWorkId ?? queue.entries[0]?.workId ?? workId,
				{ type: 'crew.queueChanged', payload: queue },
			)
		})
		return this.scheduler
	}

	private async withWorkTurn<T>(
		workId: string,
		fn: (turn: WorkTurn) => Promise<T>,
	): Promise<T> {
		return this.runWrapped(async () => {
			if (this.workStops.has(workId)) {
				throw new AgentRuntimeError({
					code: 'aborted',
					title: '会话已取消',
					message: '作品已停止制作，当前启动已取消。',
					suggestion: '如需继续，请重新发起执行。',
					actions: ['retry'],
					retryable: true,
				})
			}
			const controller = new AbortController()
			const { promise: settled, resolve } = Promise.withResolvers<void>()
			const turn: WorkTurn = { controller, settled }
			let turns = this.workTurns.get(workId)
			if (!turns) {
				turns = new Set()
				this.workTurns.set(workId, turns)
			}
			turns.add(turn)
			const finish = () => {
				turns.delete(turn)
				if (turns.size === 0) this.workTurns.delete(workId)
				resolve()
			}
			try {
				return await fn(turn)
			} catch (error) {
				if (turn.controller.signal.aborted) {
					throw new AgentRuntimeError(
						{
							code: 'aborted',
							title: '会话已取消',
							message: '作品已停止制作，当前启动已取消。',
							suggestion: '如需继续，请重新发起执行。',
							actions: ['retry'],
							retryable: true,
						},
						error,
					)
				}
				throw error
			} finally {
				if (turn.run) void turn.run.then(finish, finish)
				else finish()
			}
		})
	}

	private async runWrapped<T>(fn: () => Promise<T>): Promise<T> {
		try {
			return await fn()
		} catch (error) {
			throw toCrewCommandError(error)
		} finally {
			this.emitItemDeltas()
		}
	}

	getHandlers(): CrewCommandHandlers {
		return collectCrewHandlers(this.handlerContext)
	}

	register(registry: CrewCommandRegistryLike): void {
		const handlers = collectCrewHandlers(this.handlerContext)
		for (const [name, handler] of Object.entries(handlers)) {
			registry.register(
				name as CrewCommandName,
				handler as CrewCommandHandlers[CrewCommandName],
			)
		}
	}

	async rewriteScene(
		workId: string,
		chapterId: string,
		request: Parameters<CrewWorkflowScheduler['previewWriting']>[1],
	) {
		const project = await this.handlerContext.openProjectForWork(workId)
		const chapter = project.store.getChapter(workId, chapterId)
		if (!chapter)
			throw new DomainProjectError(
				'not_found',
				'找不到要改写的章节。',
				chapterId,
			)
		return this.ensureScheduler(workId, project).previewWriting(
			chapter,
			request,
		)
	}

	async recordManualChapterSave(input: {
		workId: string
		chapterId: string
		reason: 'edit' | 'rewrite'
		sceneId?: string
		summaryText?: string
	}): Promise<{
		chapterRevision?: number
		publicationId?: string
		syncEntryIds: string[]
		conflictProposalId?: string
	}> {
		return runRecordManualChapterSave(this.handlerContext, input)
	}

	async recordExternalAssetReplaced(
		workId: string,
		assetId: string,
	): Promise<{ revision?: number; cachePath?: string }> {
		return runRecordExternalAssetReplaced(this.handlerContext, workId, assetId)
	}

	async evictWork(workId: string): Promise<void> {
		this.restored.delete(workId)
		this.itemSequences.delete(workId)
		this.projectionSequences.delete(workId)
		this.manuallyStoppedWorks.delete(workId)
		for (const [sessionId, sub] of this.subscribedSessions) {
			if (sub.workId === workId) {
				sub.unsubscribe()
				this.eventProjector.clearSessionTail(sessionId)
				this.subscribedSessions.delete(sessionId)
			}
		}
		for (const [sessionId, controller] of this.activeSessionTurns) {
			const runtime = this.runtimes.get(workId)
			if (runtime?.registry.get(sessionId)) {
				controller.abort()
			}
		}
		if (this.scheduler) {
			if (this.projectRegistry.getOpen(workId) || this.runtimes.has(workId)) {
				await this.scheduler.hardStopWork(workId, '作品工程已释放')
			}
			await this.scheduler.queue.remove(workId)
		}
		await this.producerVoice.clear(workId)
		const runtime = this.runtimes.get(workId)
		if (runtime) {
			runtime.abortWork(workId)
			await Promise.allSettled(
				runtime.registry.listActive(workId).map((entry) => entry.runPromise),
			)
			this.runtimes.delete(workId)
		}
		try {
			await this.schedulerEvents.clearWork(workId)
		} finally {
			await this.projectRegistry.evictWork(workId)
		}
		if (this.scheduler) {
			const snapshot = this.scheduler.getQueueSnapshot()
			if (
				!this.projectRegistry.isTrackedOpen(this.scheduler.project) &&
				snapshot.entries.length === 0 &&
				snapshot.activeWorkId === null
			) {
				this.scheduler = null
			}
		}
	}

	async shutdown(): Promise<void> {
		if (this.closed) return
		this.closed = true
		this.manuallyStoppedWorks.clear()
		for (const sub of this.subscribedSessions.values()) {
			sub.unsubscribe()
		}
		this.subscribedSessions.clear()
		for (const controller of this.activeSessionTurns.values()) {
			controller.abort()
		}
		this.activeSessionTurns.clear()
		for (const [workId, runtime] of this.runtimes) {
			runtime.abortWork(workId)
		}
		// 直聊与子助手的中止也要写回会话和计量，不能先释放项目数据库。
		await Promise.allSettled(
			[...this.runtimes.values()].flatMap((runtime) =>
				runtime.registry.listActive().map((entry) => entry.runPromise),
			),
		)
		await this.producerVoice.clear()
		this.streamBus.flushNow()
		this.unsubSummary?.()
		this.unsubSummary = null
		this.streamBus.dispose()
		this.eventProjector.clearAllTails()

		if (this.scheduler) {
			await this.scheduler.queue.shutdown()
			this.scheduler = null
		}

		try {
			await this.schedulerEvents.clearAll()
		} finally {
			this.assetCache.clear()
			this.runtimes.clear()
			await this.projectRegistry.closeAll()
		}
	}
}

export function createCrewAppRuntime(
	deps: CrewAppDependencies,
): CrewAppRuntime {
	return new CrewAppRuntime(deps)
}
