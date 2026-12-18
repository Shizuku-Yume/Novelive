import { projectFiles } from '@novelive/format/model'
import {
	isContentPolicyMessage,
	type RecoveredSessionInfo,
	RoleSessionRuntime,
	type RunRoleSessionResult,
} from '../../agent-runtime'
import { executionReturn } from '../../domain/decisions'
import {
	ExecutionStore,
	type ProductionDemand,
	stopIntent,
} from '../../domain/execution'
import { retireStartedProposals } from '../../domain/gates'
import {
	type ChapterRecord,
	type DomainProject,
	DomainProjectError,
} from '../../domain/project'
import { currentPublicationId } from '../../domain/publication'
import { titleForAnchor } from '../../domain/session-title'
import { effectiveWork, preferences } from '../../domain/settings'
import {
	assembleRoleSession,
	delegationPrompt,
	formatMessageFocusContext,
	getRoleDefinition,
	isAnchorAllowedForRole,
	RoleBoundaryError,
} from '../roles'
import type { WorkflowControlHooks } from '../tools'
import { ConcurrentAssetPool } from './asset-pool'
import { continuationFor, retainedDirectReceipt } from './continue-turn'
import { childHandoff, workflowHandoffs } from './handoff'
import {
	DEFAULT_ASSET_CONCURRENCY,
	evaluateWorkflowPlan,
	gateDisplayLabel,
	groupChaptersByVolume,
	listClearedGates,
} from './plan'
import {
	dispatchRole,
	phaseSteps,
	requireCapability,
	verifyDirect,
} from './plan/dispatch'
import { beforeSourceEdit } from './plan/review'
import { executeProjected } from './projection'
import {
	type ProductionQueueSnapshot,
	ProductionSlotQueue,
	type QueuedWorkEntry,
	type WorkRunOutcome,
} from './queue'
import { selectableChapters } from './queue/selection'
import {
	createAbortedRuntimeError,
	handleWorkRunFailure,
	recoverWorkflowSessionsOnStartup,
	stopWorkExecution,
} from './recovery'
import {
	activeReviewRecovery,
	appliedReview,
	bindAppliedReview,
	pendingAppliedReview,
} from './review-recovery'
import { runRework } from './rework'
import {
	type CrewWorkflowSchedulerOptions,
	checkStepGate,
	computeStepInputHash,
	createDefaultStepExecutors,
	type DirectRoleChatInput,
	type DirectRoleChatResult,
	defaultAnchorForRole,
	type FindOrCreateAnchoredSessionInput,
	findOrCreateAnchoredSession,
	findStepExecutor,
	isChapterAlreadyPublishedAndSettled,
	runSingleAsset,
	type SchedulerEvent,
	type StepExecutionContext,
	type StepExecutionInput,
	type StepExecutionResult,
	type StepExecutor,
	type StepRunRoleTurnInput,
} from './steps'
import { customCheckExecutor } from './steps/check/custom'
import { getLatestEntrySeq, isPlainRecord } from './steps/helpers'
import { previewWriting, type WriterRequest } from './steps/write'

export type {
	CrewWorkflowSchedulerOptions,
	DirectRoleChatInput,
	DirectRoleChatResult,
	FindOrCreateAnchoredSessionInput,
	SchedulerEvent,
}
export {
	computeStepInputHash,
	findOrCreateAnchoredSession,
	gateDisplayLabel,
	listClearedGates,
}

export class CrewWorkflowScheduler {
	readonly project: DomainProject
	readonly queue: ProductionSlotQueue
	readonly assetPool: ConcurrentAssetPool
	readonly assetConcurrency: number
	private readonly options: CrewWorkflowSchedulerOptions
	private readonly stepExecutors: readonly StepExecutor[]
	private readonly runtimeCache = new WeakMap<
		DomainProject,
		RoleSessionRuntime
	>()

	constructor(options: CrewWorkflowSchedulerOptions) {
		this.options = options
		this.project = options.project
		if (options.runtime) {
			this.runtimeCache.set(options.project, options.runtime)
		}
		this.assetConcurrency =
			options.assetConcurrency ?? DEFAULT_ASSET_CONCURRENCY
		this.assetPool =
			options.assetPool ?? new ConcurrentAssetPool(this.assetConcurrency)
		this.stepExecutors = options.stepExecutors ?? createDefaultStepExecutors()
		this.queue = new ProductionSlotQueue({
			runner: (workId, signal, task) => this.runWork(workId, signal, task),
			resolveProject: (id) => this.getProject(id),
		})
	}

	getProject(workId?: string): DomainProject {
		if (workId !== undefined && this.options.resolveProject) {
			return this.options.resolveProject(workId)
		}
		return this.project
	}

	getRuntime(workId?: string): RoleSessionRuntime {
		const proj = this.getProject(workId)
		if (this.options.resolveRuntime && workId !== undefined) {
			return this.options.resolveRuntime(workId, proj)
		}
		if (this.options.runtime && proj === this.project) {
			return this.options.runtime
		}
		let runtime = this.runtimeCache.get(proj)
		if (!runtime) {
			runtime = new RoleSessionRuntime({ project: proj })
			this.runtimeCache.set(proj, runtime)
		}
		return runtime
	}

	listClearedGates(workId: string): Set<string> {
		return listClearedGates(this.getProject(workId), workId)
	}

	enqueueWork(
		workId: string,
		options?: {
			title?: string
			priority?: number
			autoStart?: boolean
			demand?: ProductionDemand
			front?: boolean
		},
	): QueuedWorkEntry {
		return this.queue.enqueue(workId, options)
	}

	async switchPriorityWork(
		workId: string,
		options?: { title?: string; preemptActive?: boolean },
	): Promise<void> {
		await this.queue.prioritizeAndSwitch(workId, options)
	}

	async hardStopWork(workId: string, reason?: string): Promise<boolean> {
		stopIntent(this.getProject(workId), workId, reason)
		return stopWorkExecution({
			project: this.getProject(workId),
			runtime: this.getRuntime(workId),
			queue: this.queue,
			workId,
			reason,
			emit: (event) => this.emit(event),
		})
	}

	async resumeWork(
		workId: string,
		chapterId?: string,
		signal?: AbortSignal,
	): Promise<boolean> {
		return this.queue.resume(workId, chapterId, signal)
	}

	getQueueSnapshot(): ProductionQueueSnapshot {
		return this.queue.getSnapshot()
	}

	subscribeQueue(
		listener: (snapshot: ProductionQueueSnapshot) => void,
	): () => void {
		return this.queue.subscribe(listener)
	}

	waitForIdle(workId?: string): Promise<void> {
		return this.queue.waitForIdle(workId)
	}

	async recoverOnStartup(workId?: string): Promise<RecoveredSessionInfo[]> {
		return recoverWorkflowSessionsOnStartup({
			project: this.project,
			getRuntime: (id) => this.getRuntime(id),
			workId,
		})
	}

	async chatWithRole(
		input: DirectRoleChatInput,
	): Promise<DirectRoleChatResult> {
		const project = this.getProject(input.workId)
		const runtime = this.getRuntime(input.workId)
		const work = project.store.getWork(input.workId)
		const volumeId = work?.volumeId ?? 'vol-1'

		const fallbackAnchor = defaultAnchorForRole(
			project,
			input.role,
			input.workId,
			input.focus,
		)
		const anchorKind = input.anchorKind ?? fallbackAnchor.anchorKind
		const anchorId = input.anchorId ?? fallbackAnchor.anchorId

		if (!isAnchorAllowedForRole(input.role, anchorKind)) {
			const definition = getRoleDefinition(input.role)
			const error = new RoleBoundaryError(
				input.role,
				'write_domain',
				`anchor:${anchorKind}`,
			)
			error.message = `角色「${definition.title}」不支持锚点类型「${anchorKind}」（允许：${definition.anchors.join('、')}）`
			throw error
		}
		const title =
			input.title ??
			(await titleForAnchor(
				project,
				input.workId,
				input.role,
				anchorKind,
				anchorId,
				input.focus?.label,
			))
		input.signal?.throwIfAborted()

		const session = findOrCreateAnchoredSession(project, {
			workId: input.workId,
			role: input.role,
			anchorKind,
			anchorId,
			origin: input.origin ?? 'user',
			title,
			linkedSessionId: input.linkedSessionId,
		})

		const focusText = input.focus
			? formatMessageFocusContext(input.focus)
			: undefined
		const promptText = focusText
			? `${focusText}\n\n${input.message}`
			: input.message

		if (input.proposalOnly && runtime.registry.isRunning(session.sessionId))
			throw new DomainProjectError('conflict', '制片正在处理另一个问题。')
		if (runtime.registry.isRunning(session.sessionId)) {
			await runtime.steer(session.sessionId, {
				text: promptText,
				focus: input.focus ?? null,
				displaySummary: input.message,
				...(input.images ? { images: input.images } : {}),
			})
			return {
				mode: 'steered',
				sessionId: session.sessionId,
			}
		}

		const result = await this.runRoleTurn({
			proposalOnly: input.proposalOnly,
			project,
			runtime,
			workId: input.workId,
			volumeId,
			session,
			prompt: {
				text: promptText,
				focus: input.focus ?? null,
				displaySummary: input.message,
				...(input.images ? { images: input.images } : {}),
			},
			chapterId:
				input.focus?.chapterId ??
				(anchorKind === 'chapter' ? anchorId : undefined),
			focus: input.focus ?? null,
			isPainterVariant: input.isPainterVariant,
			promptVars: input.promptVars,
			signal: input.signal,
		})

		return {
			mode: 'completed',
			sessionId: session.sessionId,
			result,
		}
	}

	async runWork(
		workId: string,
		signal?: AbortSignal,
		task?: ProductionDemand,
	): Promise<WorkRunOutcome> {
		const project = this.getProject(workId)
		const runtime = this.getRuntime(workId)
		const work = project.store.getWork(workId)

		if (!work) {
			const detail = '未找到当前作品，无法启动制作流程。'
			this.emit({ type: 'work_needs_attention', workId, detail })
			return { status: 'needs_attention', detail }
		}

		if (signal?.aborted) {
			return { status: 'paused', detail: '制作流程已取消。' }
		}

		project.store.updateWorkStatus(workId, 'running')
		let anyNeedsAttention = false
		const stepCtx = this.createStepContext(project, runtime, task)
		stepCtx.executionId = task?.executionId
		stepCtx.productionTaskId = task?.taskId
		stepCtx.reuseReviewedWrite = !task || task.kind === 'production'
		const recovery =
			task && (task.kind === 'production' || task.kind === 'repair')
				? activeReviewRecovery(project, workId, task.taskId)
				: undefined
		if (recovery) stepCtx.appliedReview = appliedReview(project, recovery)

		try {
			if (task?.kind === 'return' || task?.kind === 'visual') {
				const back = executionReturn(project, workId, task.executionId)
				if (
					!back ||
					(task.kind === 'visual' &&
						project.store.getAsset(workId, back.ref.target.id)?.revision !==
							task.inputRef.assetRevision)
				)
					return { status: 'needs_attention', disposition: 'superseded' }
			}
			if (task?.kind === 'batch') {
				const run = await runRework(stepCtx, task, signal)
				if (run) return run
			}
			if (task?.kind === 'asset')
				return await runSingleAsset(
					stepCtx,
					task,
					work.volumeId,
					(chapterId) => this.reviewPublication(workId, chapterId),
					signal,
				)
			if (
				!recovery &&
				task?.kind !== 'repair' &&
				task?.kind !== 'visual' &&
				task?.kind !== 'batch'
			) {
				// Stage A: outline (archivist)
				const outlineResult = await this.executeStep(stepCtx, {
					stepId: 'outline',
					workId,
					volumeId: work.volumeId,
					workTitle: work.title,
					signal,
				})
				if (outlineResult.haltOutcome) {
					return outlineResult.haltOutcome
				}
			}
			if (!recovery && task?.kind !== 'repair') {
				// Stage B: first_chapter_visual (painter + art_supervisor)
				const visualResult = await this.executeStep(stepCtx, {
					stepId: 'first_chapter_visual',
					workId,
					volumeId: work.volumeId,
					workTitle: work.title,
					signal,
				})
				if (visualResult.needsAttention) {
					anyNeedsAttention = true
				}
				if (visualResult.haltOutcome) {
					return visualResult.haltOutcome
				}

				if (task?.kind === 'visual' || task?.kind === 'batch')
					return { status: anyNeedsAttention ? 'needs_attention' : 'done' }
			}
			// Stage C: Chapters pipeline (obeys plan.batchingMode)
			const chapters = selectableChapters(project, workId, task)
			if (recovery) {
				const index = chapters.findIndex(
					(chapter) => chapter.chapterId === recovery.target.id,
				)
				if (index < 0)
					throw new DomainProjectError(
						'conflict',
						'本章尚未满足继续复审的条件。',
					)
				chapters.unshift(...chapters.splice(index, 1))
			}
			if (chapters.length === 0) {
				project.store.updateWorkStatus(workId, 'done')
				this.emit({
					type: 'work_completed',
					workId,
					needsAttention: false,
				})
				return {
					status: 'done',
					detail: '已完成作品前期准备，暂无待制作章节。',
				}
			}

			const plan = evaluateWorkflowPlan(project, {
				workId,
				volumeId: work.volumeId,
			})

			if (plan.batchingMode === 'write_volume_then_paint') {
				const volumeGroups = groupChaptersByVolume(chapters)
				for (const group of volumeGroups) {
					for (const chapter of group) {
						if (signal?.aborted) {
							return { status: 'paused', detail: '制作流程已中止。' }
						}
						if (
							await isChapterAlreadyPublishedAndSettled(
								stepCtx,
								workId,
								chapter,
							)
						) {
							continue
						}
						const writeOutcome = await this.runChapterWriteAndReview(
							stepCtx,
							workId,
							chapter,
							signal,
						)
						if (writeOutcome) {
							return writeOutcome
						}
					}
					for (const chapter of group) {
						if (signal?.aborted) {
							return { status: 'paused', detail: '制作流程已中止。' }
						}
						if (
							await isChapterAlreadyPublishedAndSettled(
								stepCtx,
								workId,
								chapter,
							)
						) {
							continue
						}
						const paintOutcome = await this.runChapterDirectPaintAndPublish(
							stepCtx,
							workId,
							chapter,
							signal,
						)
						if (paintOutcome.haltOutcome) {
							return paintOutcome.haltOutcome
						}
						if (paintOutcome.needsAttention) {
							anyNeedsAttention = true
						}
					}
				}
			} else {
				for (const chapter of chapters) {
					if (signal?.aborted) {
						return { status: 'paused', detail: '制作流程已中止。' }
					}
					if (
						await isChapterAlreadyPublishedAndSettled(stepCtx, workId, chapter)
					) {
						continue
					}
					const writeOutcome = await this.runChapterWriteAndReview(
						stepCtx,
						workId,
						chapter,
						signal,
					)
					if (writeOutcome) {
						return writeOutcome
					}
					const paintOutcome = await this.runChapterDirectPaintAndPublish(
						stepCtx,
						workId,
						chapter,
						signal,
					)
					if (paintOutcome.haltOutcome) {
						return paintOutcome.haltOutcome
					}
					if (paintOutcome.needsAttention) {
						anyNeedsAttention = true
					}
				}
			}

			signal?.throwIfAborted()
			const finalStatus = anyNeedsAttention ? 'needs_attention' : 'done'
			project.store.updateWorkStatus(workId, finalStatus)
			if (anyNeedsAttention) {
				const detail =
					'所有章节已处理完毕，但存在待处理的占位美术资产或需人工确认项。'
				this.emit({ type: 'work_needs_attention', workId, detail })
				return {
					status: 'needs_attention',
					detail,
					disposition: 'awaiting_assets',
				}
			}
			this.emit({
				type: 'work_completed',
				workId,
				needsAttention: false,
			})
			return { status: 'done' }
		} catch (error) {
			return handleWorkRunFailure({
				project,
				workId,
				error,
				signal,
				emit: (event) => this.emit(event),
			})
		}
	}

	beforeSourceEdit(workId: string) {
		return beforeSourceEdit(
			{ project: this.getProject(workId), emit: (event) => this.emit(event) },
			workId,
		)
	}

	reviewPublication(workId: string, chapterId: string) {
		const project = this.getProject(workId)
		const chapter = project.store.getChapter(workId, chapterId)
		if (!chapter || !currentPublicationId(project, workId, chapterId)) return
		const plan = evaluateWorkflowPlan(project, {
			workId,
			volumeId: chapter.volumeId,
			chapterId,
			chapterSeq: chapter.seq,
		})
		const ctx = this.createStepContext(project, this.getRuntime(workId))
		const outcome = checkStepGate(
			ctx,
			workId,
			plan,
			'ch1_playtest',
			'ch1_playtest',
			chapter,
		)
		this.queue.advance()
		this.queue.publish()
		return outcome
	}
	async previewWriting(chapter: ChapterRecord, request: WriterRequest) {
		const project = this.getProject(chapter.workId)
		return previewWriting(
			this.createStepContext(project, this.getRuntime(chapter.workId)),
			chapter,
			request,
		)
	}

	private createStepContext(
		project: DomainProject,
		runtime: RoleSessionRuntime,
		task?: ProductionDemand,
	): StepExecutionContext {
		const started = workflowHandoffs(project, task)
		return {
			project,
			runtime,
			assetPool: this.assetPool,
			assetConcurrency: this.assetConcurrency,
			options: this.options,
			runRoleTurn: (input) => this.runRoleTurn(input, () => started(input)),
			emit: (event) => this.emit(event),
		}
	}

	private async executeStep(
		ctx: StepExecutionContext,
		input: StepExecutionInput,
	): Promise<StepExecutionResult> {
		const executor = findStepExecutor(this.stepExecutors, input.stepId)
		if (!executor) {
			throw new Error(`未找到匹配工作流步骤「${input.stepId}」的执行器。`)
		}
		return executeProjected(ctx, executor, input)
	}

	private async runChapterWriteAndReview(
		ctx: StepExecutionContext,
		workId: string,
		chapter: ChapterRecord,
		signal?: AbortSignal,
	): Promise<WorkRunOutcome | undefined> {
		if (currentPublicationId(ctx.project, workId, chapter.chapterId)) return
		return (await this.runChapterPhase(ctx, workId, chapter, 'write', signal))
			.haltOutcome
	}

	private async runChapterPhase(
		ctx: StepExecutionContext,
		workId: string,
		chapter: ChapterRecord,
		phase: 'write' | 'visual',
		signal?: AbortSignal,
	) {
		const { volumeId, chapterId } = chapter
		const done = new Set<string>()
		let writerSession: StepExecutionInput['writerSession']
		let paintStepRan = false
		let needsAttention = false
		const accepted =
			ctx.appliedReview?.chapterId === chapterId ? ctx.appliedReview : undefined
		for (;;) {
			signal?.throwIfAborted()
			const review =
				accepted && pendingAppliedReview(ctx.project, workId, accepted)
					? accepted
					: undefined
			const plan = evaluateWorkflowPlan(ctx.project, {
				workId,
				volumeId,
				chapterId,
			})
			if (review && plan.stepMap.chapter_review?.enabled !== true)
				throw new DomainProjectError('conflict', '请先启用本章的审稿步骤。')
			const step = phaseSteps(plan, phase).find((s) => !done.has(s.stepId))
			if (!step) return { needsAttention, haltOutcome: undefined }
			const { stepId } = step
			done.add(stepId)
			const input: StepExecutionInput = {
				stepId,
				workId,
				volumeId,
				chapter,
				writerSession,
				needsAttention,
				paintStepRan,
				appliedReview:
					review && (stepId === 'chapter_write' || stepId === 'chapter_review')
						? await bindAppliedReview(ctx.project, chapter, review, signal)
						: undefined,
				signal,
			}
			const result: StepExecutionResult =
				step.options?.kind === 'custom_check'
					? await executeProjected(ctx, customCheckExecutor, input)
					: await this.executeStep(ctx, input)
			if (stepId === 'chapter_write') writerSession = result.session
			if (stepId === 'chapter_paint') paintStepRan = Boolean(result.ran)
			needsAttention ||= Boolean(result.needsAttention)
			const { haltOutcome } = result
			if (haltOutcome)
				return {
					needsAttention,
					haltOutcome:
						haltOutcome.status === 'waiting_confirm' &&
						review &&
						pendingAppliedReview(ctx.project, workId, review)
							? { ...haltOutcome, pendingReviewItemId: review.itemId }
							: haltOutcome,
				}
		}
	}

	private async runChapterDirectPaintAndPublish(
		ctx: StepExecutionContext,
		workId: string,
		chapter: ChapterRecord,
		signal?: AbortSignal,
	): Promise<{ haltOutcome?: WorkRunOutcome; needsAttention: boolean }> {
		let chapterNeedsAttention = false

		if (currentPublicationId(ctx.project, workId, chapter.chapterId)) {
			const plan = evaluateWorkflowPlan(ctx.project, {
				workId,
				volumeId: chapter.volumeId,
				chapterId: chapter.chapterId,
			})
			if (plan.stepMap.chapter_publish?.pauseAfter) {
				const result = await this.executeStep(ctx, {
					stepId: 'chapter_publish',
					workId,
					volumeId: chapter.volumeId,
					chapter,
					signal,
				})
				if (result.haltOutcome)
					return { haltOutcome: result.haltOutcome, needsAttention: false }
			}
			const result = await this.executeStep(ctx, {
				stepId: 'ch1_playtest',
				workId,
				volumeId: chapter.volumeId,
				chapter,
				signal,
			})
			return { haltOutcome: result.haltOutcome, needsAttention: false }
		}
		const visual = await this.runChapterPhase(
			ctx,
			workId,
			chapter,
			'visual',
			signal,
		)
		if (visual.haltOutcome) return visual
		chapterNeedsAttention = visual.needsAttention
		const publishResult = await this.executeStep(ctx, {
			stepId: 'chapter_publish',
			workId,
			volumeId: chapter.volumeId,
			chapter,
			needsAttention: chapterNeedsAttention,
			signal,
		})
		chapterNeedsAttention ||= Boolean(publishResult.needsAttention)
		if (publishResult.haltOutcome) {
			return {
				haltOutcome: publishResult.haltOutcome,
				needsAttention: chapterNeedsAttention,
			}
		}

		const playtestResult = await this.executeStep(ctx, {
			stepId: 'ch1_playtest',
			workId,
			volumeId: chapter.volumeId,
			chapter,
			needsAttention: chapterNeedsAttention,
			signal,
		})
		if (playtestResult.haltOutcome) {
			return {
				haltOutcome: playtestResult.haltOutcome,
				needsAttention: chapterNeedsAttention,
			}
		}

		return { needsAttention: chapterNeedsAttention }
	}

	private async runRoleTurn(
		input: StepRunRoleTurnInput,
		onStarted?: () => void,
	): Promise<RunRoleSessionResult> {
		const {
			project,
			runtime,
			workId,
			volumeId,
			session,
			isPainterVariant,
			signal,
		} = input

		return project.locks.withLock(`session:${session.sessionId}`, async () => {
			if (signal?.aborted) {
				throw createAbortedRuntimeError()
			}

			const workDoc = await project.readOptional(
				projectFiles.work(volumeId, workId),
			)
			const { step, stepId, stepBinding } = dispatchRole(input)

			const baseToolCtx = this.options.toolContextFactory
				? await this.options.toolContextFactory({
						project,
						workId,
						volumeId,
						role: session.role,
						sessionId: session.sessionId,
					})
				: { project, workId, volumeId }

			const targetLanguage = workDoc
				? effectiveWork(
						workDoc,
						preferences(project, workId),
						baseToolCtx.creationDefaults,
					).language
				: 'zh-CN'
			const mergedControlHooks: WorkflowControlHooks = {
				...baseToolCtx.controlHooks,
				onPause: async (targetWorkId, reason) => {
					await baseToolCtx.controlHooks?.onPause?.(targetWorkId, reason)
					signal?.throwIfAborted()
					// hardStopWork awaits the in-flight scheduler dispatch — which is
					// this tool's own turn — so awaiting it here deadlocks (the
					// dispatch cannot settle until this hook returns). The abort
					// lands synchronously inside hardStopWork/queue.hardStop, so
					// detach: paused bookkeeping settles once this turn unwinds.
					void this.hardStopWork(targetWorkId, reason).catch(() => {
						// The abort itself already landed; a late failure only skips
						// paused bookkeeping, which startup recovery repairs.
					})
				},
				onResume: async (targetWorkId, reason) => {
					await baseToolCtx.controlHooks?.onResume?.(targetWorkId, reason)
					signal?.throwIfAborted()
					await this.resumeWork(targetWorkId, undefined, signal)
				},
				onPriorityChange: async (targetWorkId, priority, reason) => {
					await baseToolCtx.controlHooks?.onPriorityChange?.(
						targetWorkId,
						priority,
						reason,
					)
					signal?.throwIfAborted()
					this.queue.setPriority(targetWorkId, priority)
				},
			}

			const assembled = assembleRoleSession({
				onChildStarted: childHandoff(project, runtime, session.sessionId),
				allowedTools:
					input.proposalOnly || input.finishTurn ? [] : input.allowedTools,
				role: session.role,
				anchorKind: session.anchorKind,
				anchorId: session.anchorId,
				context: {
					...baseToolCtx,
					// 只给直调的主视觉领槽。无章节的批内造型也会推断出定调步骤，但已由 runBatch 持槽。
					manualImagePool:
						input.stepId === 'first_chapter_visual'
							? this.assetPool
							: undefined,
					project,
					workId,
					volumeId,
					sessionId: session.sessionId,
					controlHooks: mergedControlHooks,
				},
				promptVars: {
					targetLanguage,
					...input.promptVars,
				},
				focus: input.focus,
				isPainterVariant,
			})

			const promptFor = (rolePrompt: string, tools: typeof assembled.tools) =>
				[
					input.writing?.prefix,
					input.preparation
						? '# 编剧备料（Writer notes）\n查阅本章原文、适用设定、规则和前文。仅输出有段落出处的工作笔记，不要撰写剧本。' +
							delegationPrompt(session.role, tools)
						: rolePrompt,
					input.systemAddendum,
				]
					.filter(Boolean)
					.join('\n\n')
			requireCapability(
				step,
				assembled.tools.map((t) => t.name),
			)
			const resolveNextModel = async () => {
				const context = {
					stepBinding,
					workId,
					sessionId: session.sessionId,
					isPainterVariant,
				}
				const model = await this.options.resolveModel(session.role, context)
				const apiKey = await this.options.resolveApiKey?.(session.role, {
					...context,
					model,
				})
				return { model, apiKey }
			}
			const { model, apiKey } = await resolveNextModel()

			const since =
				stepId === 'chapter_direct'
					? getLatestEntrySeq(project, session.sessionId)
					: 0
			input.verifyInput?.()
			const recoveryKey = computeStepInputHash({
				stepId,
				prompt: input.prompt,
				systemPrompt: promptFor(assembled.systemPrompt, assembled.tools),
				tools: assembled.tools.map((tool) => tool.name),
			})
			const continuation = await continuationFor(input, recoveryKey)
			const inputRef =
				session.role === 'painter' || session.role === 'art_supervisor'
					? input.inputRef
					: {
							chapterId: input.chapterId,
							inputChapterRevision: input.chapterId
								? project.store.getChapter(workId, input.chapterId)?.revision
								: undefined,
							upstreamResultRefs: [],
							...input.inputRef,
							workflowRecoveryKey: recoveryKey,
						}
			// 口头宣布完成不算交付。先在原会话补交，不重新派发整章。
			let finishTurn = input.finishTurn
			const chapterId = input.chapterId
			if (
				chapterId &&
				(stepId === 'chapter_direct' || stepId === 'chapter_review')
			) {
				const directing = stepId === 'chapter_direct'
				const tool = directing ? 'art_direct' : 'review_submit'
				let reminded = false
				finishTurn = ({ message, toolResults, newMessages }) => {
					if (reminded || message.stopReason !== 'stop' || toolResults.length)
						return
					const submitted = (messages: typeof newMessages) =>
						directing
							? retainedDirectReceipt(messages, chapterId)
							: messages.some(
									(m) =>
										m.role === 'toolResult' &&
										!m.isError &&
										(m.toolName === tool ||
											m.toolName === 'review_return_to_writer') &&
										isPlainRecord(m.details) &&
										m.details.chapterId === chapterId &&
										m.details.ok === true,
								)
					if (
						submitted(newMessages) ||
						(continuation && submitted(continuation.messages))
					)
						return
					if (
						message.content.some(
							(part) =>
								part.type === 'text' && isContentPolicyMessage(part.text),
						)
					)
						return
					reminded = true
					runtime.registry.steer(session.sessionId, {
						role: 'user',
						content: `还没收到本章（${chapterId}）的提交结果。请调用 ${tool} 补交，不要重复已完成的操作。`,
						timestamp: Date.now(),
					})
					return { action: 'continue' }
				}
			}
			const result = await runtime.runSession({
				onStarted: continuation
					? () => {
							const store = new ExecutionStore(project)
							for (const old of continuation.replaced) store.supersede(old)
						}
					: onStarted,
				taskId: input.taskId,
				checkpoint: input.checkpoint,
				initialMessages: continuation?.messages ?? input.initialMessages,
				pendingInput: continuation?.pending,
				replayFirst: continuation?.replayFirst,
				resumeExecutionId: continuation?.executionId,
				injectMessages: input.writing?.inject,
				sessionId: session.sessionId,
				model,
				resolveNextModel,
				systemPrompt: promptFor(assembled.systemPrompt, assembled.tools),
				refreshRole: async () => {
					const role = await assembled.refresh()
					if (!role) return
					requireCapability(
						step,
						role.tools.map((tool) => tool.name),
					)
					return {
						systemPrompt: promptFor(role.systemPrompt, role.tools),
						tools: role.tools,
					}
				},
				tools: assembled.tools,
				prompt: continuation ? undefined : input.prompt,
				apiKey,
				streamFn: this.options.streamFn,
				fetch: this.options.fetch,
				stallGuard: this.options.stallGuard,
				chapterId: input.chapterId,
				finishTurn,
				inputRef,
				inputHash: input.inputHash,
				signal,
			})
			if (session.role === 'producer' || session.role === 'archivist')
				retireStartedProposals(project, workId)
			if (
				stepId === 'chapter_direct' &&
				input.chapterId &&
				!signal?.aborted &&
				!retainedDirectReceipt(continuation?.messages ?? [], input.chapterId)
			)
				verifyDirect(
					project,
					session.sessionId,
					input.chapterId,
					result.reused ? 0 : since,
				)
			return result
		})
	}

	private emit(event: SchedulerEvent): void {
		try {
			this.options.onEvent?.(event)
		} catch {
			// Ignore event listener errors to preserve scheduler stability.
		}
	}
}
