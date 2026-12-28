import { projectFiles } from '@novelive/format/model'
import {
	classifyRuntimeError,
	isAbortError,
	isContentPolicyMessage,
	type RecoveredSessionInfo,
	RoleSessionRuntime,
	type RunRoleSessionResult,
	type RuntimeErrorCode,
} from '../../agent-runtime'
import { executionReturn } from '../../domain/decisions'
import {
	ExecutionStore,
	type ProductionDemand,
	stopIntent,
} from '../../domain/execution'
import { currentGate, retireStartedProposals } from '../../domain/gates'
import {
	type ChapterRecord,
	type DomainProject,
	DomainProjectError,
} from '../../domain/project'
import { currentPublicationId } from '../../domain/publication'
import { besideChain, detached } from '../../domain/script'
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
import { chapterStagingReview, type WorkflowControlHooks } from '../tools'
import { ConcurrentAssetPool } from './asset-pool'
import { continuationFor } from './continue-turn'
import { childHandoff, workflowHandoffs } from './handoff'
import {
	DEFAULT_ASSET_CONCURRENCY,
	evaluateWorkflowPlan,
	groupChaptersByVolume,
	listClearedGates,
	shouldPauseAfterStep,
} from './plan'
import {
	canReuseDirection,
	DirectDelivery,
	dispatchRole,
	phaseSteps,
	requireCapability,
} from './plan/dispatch'
import { beforeSourceEdit, currentCompletion, reviewGate } from './plan/review'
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
import { isPlainRecord } from './steps/helpers'
import { previewWriting, type WriterRequest } from './steps/write'

export type {
	CrewWorkflowSchedulerOptions,
	DirectRoleChatInput,
	DirectRoleChatResult,
	FindOrCreateAnchoredSessionInput,
	SchedulerEvent,
}
export { findOrCreateAnchoredSession, listClearedGates }

type WriteAhead = Promise<
	{ ok: true; outcome?: WorkRunOutcome } | { ok: false; error: unknown }
>

// 本章做完要等创作者看的，不抢跑下一章。
function pausesBeforeNext(
	project: DomainProject,
	workId: string,
	chapter: ChapterRecord,
) {
	const plan = evaluateWorkflowPlan(project, {
		workId,
		volumeId: chapter.volumeId,
		chapterId: chapter.chapterId,
	})
	return [
		...phaseSteps(plan, 'visual').map((s) => s.stepId),
		'chapter_publish',
	].some(
		(stepId) =>
			shouldPauseAfterStep(plan, stepId) &&
			!currentCompletion(project, workId, stepId, chapter.chapterId),
	)
}

/** 换哪一章都一样会失败，只能先停下。 */
const blocksEveryChapter = new Set<RuntimeErrorCode>([
	'auth_failed',
	'insufficient_balance',
	'rate_limited',
	'model_unsupported',
	'network_error',
	'service_unavailable',
])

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
		let unfinished = false
		const problems = new Set<string>()
		const stepCtx = this.createStepContext(project, runtime, task)
		stepCtx.executionId = task?.executionId
		stepCtx.productionTaskId = task?.taskId
		stepCtx.reuseReviewedWrite = !task || task.kind === 'production'
		const recovery =
			task && (task.kind === 'production' || task.kind === 'repair')
				? activeReviewRecovery(project, workId, task.taskId)
				: undefined
		if (recovery) stepCtx.appliedReview = appliedReview(project, recovery)
		// 仅从原稿续发时照常发界面事件，但不另请制片调用模型播报。
		if (
			!recovery &&
			(!task || task.kind === 'production' || task.kind === 'repair')
		)
			stepCtx.publicationRetry = {}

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
				const next = run?.next
				const chapter = next && project.store.getChapter(workId, next.chapterId)
				if (run && !chapter) {
					// 停在画风或造型确认时重画的候选，直接补进待确认的那张卡。
					if (
						currentGate(project, workId, 'first_chapter_visual')?.status ===
						'waiting'
					)
						reviewGate(
							stepCtx,
							workId,
							evaluateWorkflowPlan(project, {
								workId,
								volumeId: work.volumeId,
							}),
							'first_chapter_visual',
							'first_chapter_visual',
						)
					const { status, detail } = run.outcome
					if (status === 'needs_attention' && detail)
						this.emit({ type: 'work_needs_attention', workId, detail })
					return run.outcome
				}
				if (next && chapter) {
					const { haltOutcome } = await this.runChapterPhase(
						stepCtx,
						workId,
						chapter,
						'write',
						signal,
						next.done,
					)
					if (haltOutcome) return haltOutcome
					const visual = await this.runChapterDirectPaintAndPublish(
						stepCtx,
						workId,
						chapter,
						signal,
						next.done,
					)
					return (
						visual.haltOutcome ?? {
							status: visual.needsAttention ? 'needs_attention' : 'done',
							detail: visual.detail,
						}
					)
				}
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
				const halt = visualResult.haltOutcome
				if (halt) {
					if (
						!halt.imagePause ||
						task?.kind === 'visual' ||
						task?.kind === 'batch'
					)
						return halt
					// 未交付的定调不能视为确认；只推进原计划已放行的文字和分镜。
					stepCtx.initialImagePause = halt.detail
					anyNeedsAttention = true
					unfinished = true
					if (halt.detail) problems.add(halt.detail)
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
			if (chapters.length === 0 && !stepCtx.initialImagePause) {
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
						const paintOutcome = await this.runChapterVisuals(
							stepCtx,
							workId,
							chapter,
							signal,
						)
						unfinished ||= Boolean(paintOutcome.unfinished)
						if (paintOutcome.haltOutcome) {
							return paintOutcome.haltOutcome
						}
						if (paintOutcome.needsAttention) {
							anyNeedsAttention = true
							if (paintOutcome.detail) problems.add(paintOutcome.detail)
						}
					}
				}
			} else {
				// 上一章画图时先写下一章，最多领先一章。
				let ahead: { chapterId: string; done: WriteAhead } | undefined
				const stop = new AbortController()
				const aheadSignal = signal
					? AbortSignal.any([signal, stop.signal])
					: stop.signal
				try {
					for (const [index, chapter] of chapters.entries()) {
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
						if (ahead?.chapterId !== chapter.chapterId) {
							const outcome = await this.runChapterWriteAndReview(
								stepCtx,
								workId,
								chapter,
								signal,
							)
							if (outcome) return outcome
						} else {
							const written = await ahead.done
							if (!written.ok) throw written.error
							if (written.outcome) return written.outcome
						}
						const next = chapters[index + 1]
						ahead =
							next &&
							next.volumeId === chapter.volumeId &&
							!stepCtx.appliedReview &&
							!pausesBeforeNext(project, workId, chapter) &&
							!(await isChapterAlreadyPublishedAndSettled(
								stepCtx,
								workId,
								next,
							))
								? {
										chapterId: next.chapterId,
										done: besideChain(() =>
											this.runChapterWriteAndReview(
												stepCtx,
												workId,
												next,
												aheadSignal,
											),
										).then(
											(outcome) => ({ ok: true as const, outcome }),
											(error: unknown) => ({ ok: false as const, error }),
										),
									}
								: undefined
						const paintOutcome = await this.runChapterVisuals(
							stepCtx,
							workId,
							chapter,
							signal,
						)
						unfinished ||= Boolean(paintOutcome.unfinished)
						if (paintOutcome.haltOutcome) {
							return paintOutcome.haltOutcome
						}
						if (paintOutcome.needsAttention) {
							anyNeedsAttention = true
							if (paintOutcome.detail) problems.add(paintOutcome.detail)
						}
					}
				} finally {
					stop.abort()
					await ahead?.done
				}
			}

			signal?.throwIfAborted()
			const finalStatus = anyNeedsAttention ? 'needs_attention' : 'done'
			project.store.updateWorkStatus(workId, finalStatus)
			if (anyNeedsAttention) {
				const detail =
					[...problems].join('') ||
					'章节已做完并可以试玩，还有几张图暂用占位图，等你处理。'
				this.emit(
					{ type: 'work_needs_attention', workId, detail },
					stepCtx.publicationRetry?.only,
				)
				return {
					status: 'needs_attention',
					detail,
					...(unfinished ? {} : { disposition: 'awaiting_assets' as const }),
				}
			}
			this.emit(
				{
					type: 'work_completed',
					workId,
					needsAttention: false,
				},
				stepCtx.publicationRetry?.only,
			)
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
		finished: readonly string[] = [],
	) {
		const { volumeId, chapterId } = chapter
		const done = new Set(finished)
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
			// 只卡在发布、原稿和流程都没动：不要因为后续章节改变了上下文又从编剧开始。
			if (
				!finished.length &&
				ctx.publicationRetry &&
				!plan.stepMap.chapter_paint.enabled &&
				chapter.status === 'needs_attention' &&
				ctx.project.database
					.prepare(`SELECT 1 FROM workflow_step_state s JOIN work w USING(work_id)
						WHERE work_id=? AND scope_id=? AND step_id='chapter_publish' AND s.status='failed'
						AND input_revision=? AND plan_revision=? AND settings_revision=w.revision`)
					.get(workId, chapterId, chapter.revision, plan.planRevision)
			) {
				ctx.publicationRetry.only ??= true
				return {
					needsAttention: false,
					haltOutcome: undefined,
					retryPublication: true,
				}
			}
			if (ctx.publicationRetry) ctx.publicationRetry.only = false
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

	/** 后面的章只需要这一章的剧本；画面出错就记下来，先做别的章。 */
	private async runChapterVisuals(
		ctx: StepExecutionContext,
		workId: string,
		chapter: ChapterRecord,
		signal?: AbortSignal,
	): ReturnType<CrewWorkflowScheduler['runChapterDirectPaintAndPublish']> {
		try {
			const outcome = await this.runChapterDirectPaintAndPublish(
				ctx,
				workId,
				chapter,
				signal,
			)
			const halt = outcome.haltOutcome
			if (!halt?.chapterOnly) return outcome
			// 未完成的画面不能代替本章确认。除预写外，正常章循环也要在这里停下。
			if (pausesBeforeNext(ctx.project, workId, chapter)) {
				if (halt.imagePause && halt.detail) {
					ctx.project.store.updateWorkStatus(workId, 'needs_attention')
					ctx.emit({
						type: 'work_needs_attention',
						workId,
						detail: halt.detail,
					})
				}
				return outcome
			}
			ctx.project.store.updateWorkStatus(workId, 'running')
			return {
				needsAttention: true,
				unfinished: halt.disposition !== 'awaiting_assets',
				detail: halt.detail,
			}
		} catch (error) {
			const { code, message } = classifyRuntimeError(error)
			if (isAbortError(error, signal) || blocksEveryChapter.has(code))
				throw error
			console.error('Chapter visuals failed', { chapter, error })
			ctx.project.store.updateChapterStatus(
				workId,
				chapter.chapterId,
				'needs_attention',
			)
			return {
				needsAttention: true,
				unfinished: true,
				detail: `「${chapter.title}」的画面没做完：${message}`,
			}
		}
	}

	private async runChapterDirectPaintAndPublish(
		ctx: StepExecutionContext,
		workId: string,
		chapter: ChapterRecord,
		signal?: AbortSignal,
		finished?: readonly string[],
	): Promise<{
		haltOutcome?: WorkRunOutcome
		needsAttention: boolean
		detail?: string
		unfinished?: boolean
	}> {
		let chapterNeedsAttention = false

		// 重画时剧本没变、发布也还在，仍要接着配图。
		if (
			!finished &&
			currentPublicationId(ctx.project, workId, chapter.chapterId)
		) {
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
			finished,
		)
		if (visual.haltOutcome) return visual
		chapterNeedsAttention = visual.needsAttention
		if (visual.retryPublication)
			ctx = { ...ctx, emit: (event) => this.emit(event, true) }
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

		return {
			needsAttention: chapterNeedsAttention,
			detail: publishResult.detail,
		}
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
			const chapterId = input.chapterId
			let direction: DirectDelivery | undefined
			if (stepId === 'chapter_direct' && chapterId) {
				const ref = { workId, volumeId, chapterId }
				const chapter =
					detached(project, ref)?.snapshot?.chapter ??
					(await project.read(projectFiles.chapter(ref)))
				direction = new DirectDelivery(
					chapterId,
					chapter.sceneIds,
					input.stepId === 'chapter_direct',
				)
			}

			const baseToolCtx = this.options.toolContextFactory
				? await this.options.toolContextFactory({
						project,
						workId,
						volumeId,
						role: session.role,
						sessionId: session.sessionId,
					})
				: { project, workId, volumeId }

			const work =
				workDoc &&
				effectiveWork(
					workDoc,
					preferences(project, workId),
					baseToolCtx.creationDefaults,
				)
			const targetLanguage = work?.language ?? 'zh-CN'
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
					paintAssetId: input.paintAssetId,
					portraitReview: input.portraitReview,
					direction,
					imageTurnSignal: () =>
						runtime.registry.get(session.sessionId)?.imageTurn?.signal,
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
				// 编剧的创作参数里已经带着这份要求。
				requirements:
					session.role === 'writer' ? undefined : work?.settings.requirements,
				focus: input.focus,
				isPainterVariant,
			})

			const promptFor = (rolePrompt: string, tools: typeof assembled.tools) =>
				[
					input.writing?.prefix,
					input.preparation === 'excerpt'
						? '# 编剧备料（Writer notes）\n只核对所选原文中谁说了什么、称呼与指代、谁做了什么及事件先后。仅记确有歧义或易弄错之处，每处用段号和一个短语标明，不确定就保留歧义。不要逐段复述、重复同一提醒、补前后文或写剧本。没有疑点只答「无疑点」。'
						: input.preparation === 'chapter'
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

			input.verifyInput?.()
			const recoveryKey = computeStepInputHash({
				stepId,
				prompt:
					direction && typeof input.prompt !== 'string'
						? [input.inputHash, input.prompt.displaySummary]
						: input.prompt,
				systemPrompt: promptFor(assembled.systemPrompt, assembled.tools),
				tools: assembled.tools.map((tool) => tool.name),
			})
			if (
				direction &&
				input.inputHash &&
				project.store.canReuseSessionStep(session.sessionId, input.inputHash) &&
				!canReuseDirection(input, recoveryKey, direction)
			) {
				project.store.setSessionInputHash(session.sessionId, null)
			}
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
			const { deliverWith } = input
			let finishTurn = input.finishTurn
			let prompt = continuation ? undefined : input.prompt
			let completeOnResume = false
			if (
				continuation &&
				((input.preparation && !continuation.pending.length) || input.writing)
			) {
				const { messages } = continuation
				const message = messages.at(-1)
				if (message?.role === 'assistant' && message.stopReason === 'stop') {
					await input.writing?.recover(
						{
							message,
							toolResults: [],
							context: { messages },
							newMessages: [],
						},
						continuation.pending.some(({ mode }) => mode === 'next_turn'),
					)
					completeOnResume =
						!continuation.pending.length && messages.at(-1) === message
				}
			}
			const steer = (content: string) =>
				runtime.registry.steer(session.sessionId, {
					role: 'user',
					content,
					timestamp: Date.now(),
				})
			if (direction) {
				let reminded = false
				const hasSteering = () => {
					if (
						!runtime.registry.get(session.sessionId)?.agent.hasQueuedMessages()
					)
						return false
					direction.steer()
					reminded = false
					return true
				}
				const review = async () => {
					if (direction.reviewed) return
					direction.reviewed = true
					const doubts = [
						...direction.warnings.values(),
						...(await chapterStagingReview(
							project,
							{
								workId,
								volumeId,
								chapterId: direction.chapterId,
							},
							input.stepId === 'chapter_direct',
						)),
					]
					if (!doubts.length) return
					direction.revising = true
					if (!direction.automatic)
						return `只复查创作者本次要求的改动，忽略无关的整章提示。仅改声音时不得重排画面或登记新图。确需修正时按原返工要求用一次 art_direct 只交受影响的场次，否则不用再交：\n${doubts.join('\n')}`
					return `整章排完了，再看一眼这几处。该改的场次用一次 art_direct（各场 replaceScene: true）重排，没问题的不用动，不用逐条解释：\n${doubts.join('\n')}`
				}
				if (continuation) {
					direction.restore(
						continuation.messages,
						!!continuation.pending.length,
					)
					if (direction.remaining.size) {
						prompt = {
							text: direction.reminder,
							displaySummary: '继续编排尚未交付的场次',
						}
					} else if (!direction.revising) {
						const doubts = await review()
						if (doubts)
							prompt = { text: doubts, displaySummary: '复查整章演出' }
						else completeOnResume = true
					}
				}
				finishTurn = async ({ message, toolResults }) => {
					// 现场逐场写入时已经结算，不再重放整批回执。
					if (!toolResults.length) direction.afterMessage(message)
					for (const result of toolResults) direction.afterMessage(result)
					// 查阅资料和复查舞台时都可能收到插话。保留交付，等导演处理后再检查新版。
					if (hasSteering()) return
					if (
						toolResults.length &&
						!toolResults.some((r) => r.toolName === 'art_direct')
					)
						return
					if (!toolResults.length && message.stopReason !== 'stop') return
					if (direction.revising && !direction.remaining.size) return
					const doubts = direction.remaining.size ? undefined : await review()
					if (hasSteering()) return
					if (doubts) steer(doubts)
					else if (!direction.remaining.size) return { action: 'end' }
					else {
						if (
							!toolResults.length &&
							(reminded ||
								message.content.some(
									(part) =>
										part.type === 'text' && isContentPolicyMessage(part.text),
								))
						)
							return
						reminded = !toolResults.length
						steer(direction.reminder)
					}
					return { action: 'continue' }
				}
			} else if (chapterId && stepId === 'chapter_review') {
				let reminded = false
				finishTurn = ({ message, toolResults, newMessages }) => {
					if (reminded || message.stopReason !== 'stop' || toolResults.length)
						return
					const submitted = (messages: typeof newMessages) =>
						messages.some(
							(m) =>
								m.role === 'toolResult' &&
								!m.isError &&
								(m.toolName === 'review_submit' ||
									m.toolName === 'review_return_to_writer') &&
								isPlainRecord(m.details) &&
								m.details.chapterId === chapterId &&
								m.details.ok === true,
						)
					if (
						submitted(newMessages) ||
						(continuation && submitted(continuation.messages)) ||
						message.content.some(
							(part) =>
								part.type === 'text' && isContentPolicyMessage(part.text),
						)
					)
						return
					reminded = true
					steer(
						`还没收到本章（${chapterId}）的提交结果。请调用 review_submit 补交，不要重复已完成的操作。`,
					)
					return { action: 'continue' }
				}
			}
			if (deliverWith) {
				const next = finishTurn
				let reminded = false
				finishTurn = (turn, turnSignal) => {
					// 交付时创作者正好插话，就再走一轮把话接住。
					if (
						turn.toolResults.some(
							(r) =>
								deliverWith.includes(r.toolName) &&
								// 图已经画出来但没过技术检查，由流程决定重画，不在本轮重发。
								(!r.isError ||
									(isPlainRecord(r.details) && r.details.issue !== undefined)),
						) &&
						!runtime.registry.get(session.sessionId)?.agent.hasQueuedMessages()
					)
						return { action: 'end' }
					if (
						!reminded &&
						deliverWith.includes('art_inspect') &&
						turn.message.stopReason === 'stop' &&
						!turn.toolResults.length
					) {
						reminded = true
						runtime.registry.steer(session.sessionId, {
							role: 'user',
							content:
								'还没收到验收结论。请按消息里给出的资产编号和候选编号调用 art_inspect 提交。',
							timestamp: Date.now(),
						})
						return { action: 'continue' }
					}
					return next?.(turn, turnSignal)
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
				checkpoint: direction
					? () => {
							direction.verify()
							return {
								status: 'done',
								progress: {},
								inputHash: input.inputHash ?? null,
							}
						}
					: input.checkpoint,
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
				prompt,
				completeOnResume,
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
			return result
		})
	}

	private emit(event: SchedulerEvent, localOnly?: boolean): void {
		try {
			this.options.onEvent?.(event, localOnly)
		} catch {
			// Ignore event listener errors to preserve scheduler stability.
		}
	}
}
