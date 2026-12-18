import { projectFiles } from '@novelive/format/model'
import {
	adoptFormalAssetCandidate,
	assetCardLabel,
	getAssetCandidate,
	listAssetCandidates,
	primaryStyle,
	registerInspectionFailure,
} from '../../../domain/assets'
import { executionReturn, reviewContent } from '../../../domain/decisions'
import {
	currentGate,
	gateParts,
	importArchivistScreening,
} from '../../../domain/gates'
import { outlineEntries, outlineRevision } from '../../../domain/outline'
import type { DomainProject } from '../../../domain/project'
import { defaultSessionTitle } from '../../../domain/session-title'
import { sourceImportId } from '../../../domain/source'
import {
	evaluateChapterPlan,
	evaluateWorkflowPlan,
	getStepRetryCap,
	isStepEnabled,
} from '../plan'
import { manualChecks, revisionOf } from '../plan/policy'
import { currentCompletion, reviewGate, visualAssets } from '../plan/review'
import {
	checkStepGate,
	collectPendingInitialVisualTasks,
	computeWorkflowStepHash,
	emitStepResult,
	findOrCreateAnchoredSession,
} from './helpers'
import { runStyleVisualInspection } from './inspect'
import { executeAssetBatch, runStyleVisualPaint } from './paint'
import type {
	StepExecutionContext,
	StepExecutionInput,
	StepExecutionResult,
	StepExecutor,
} from './types'

export function buildOutlinePrompt(
	workId: string,
	volumeId: string,
	title: string,
): string {
	return `请对作品「${title}」（${workId}，卷 ${volumeId}）执行卷大纲与资料整理。按初次导入流程读取本卷正文，先保存分卷大纲，再保存后续制作所需的核心设定。保存后调用进展汇报工具同步一次并结束本轮；汇报摘要写给创作者，只陈述已整理与未完成的内容，不写给其他角色或系统的指令，不提卡片、步骤或工具。`
}

/** 大纲骨架和分卷摘要均已落盘且非空，才能打开目录确认卡。 */
export async function hasPersistedOutline(
	project: DomainProject,
	volumeId: string,
): Promise<boolean> {
	const [skeleton, digest] = await Promise.all([
		project.readOptional(projectFiles.skeleton(volumeId)),
		project.readOptional(projectFiles.digest(volumeId)),
	])
	return Boolean(
		skeleton &&
			digest?.summary.trim() &&
			(skeleton.overview.trim() || skeleton.chapters.length > 0),
	)
}

async function executeOutlineStep(
	ctx: StepExecutionContext,
	input: StepExecutionInput,
): Promise<StepExecutionResult> {
	const { workId, volumeId, signal } = input
	const workTitle =
		input.workTitle ?? ctx.project.store.getWork(workId)?.title ?? '当前作品'

	let plan = evaluateWorkflowPlan(ctx.project, { workId, volumeId })
	if (!isStepEnabled(plan, 'outline')) {
		return { ran: false }
	}

	const back = executionReturn(ctx.project, workId, ctx.executionId)
	const screening = back?.ref.decisionKind === 'screen_illustrations'
	const prior = currentGate(ctx.project, workId, 'outline')
	if (
		!back &&
		prior &&
		gateParts(ctx.project, prior).some(
			(p) => p.kind === 'outline' && p.status === 'accepted',
		) &&
		(await hasPersistedOutline(ctx.project, volumeId))
	) {
		signal?.throwIfAborted()
		await importArchivistScreening(ctx.project, workId, volumeId, signal)
		signal?.throwIfAborted()
		const haltOutcome = checkStepGate(ctx, workId, plan, 'outline', 'outline')
		return { ran: false, haltOutcome }
	}
	const archivistSession = findOrCreateAnchoredSession(ctx.project, {
		workId,
		role: 'archivist',
		anchorKind: 'import',
		anchorId: sourceImportId(ctx.project.database, workId),
		origin: 'pipeline',
		title: defaultSessionTitle('archivist', 'import'),
	})
	const inputHash = await computeWorkflowStepHash(ctx, {
		stepId: 'outline',
		workId,
		volumeId,
		role: 'archivist',
		plan,
		extra: back && {
			decisionId: back.input.decisionId,
			executionId: ctx.executionId,
		},
	})
	signal?.throwIfAborted()
	ctx.emit({
		type: 'step_started',
		workId,
		stepId: 'outline',
		role: 'archivist',
		sessionId: archivistSession.sessionId,
		origin: archivistSession.origin,
	})
	const target = screening ? '原书插图取舍' : '目录'
	const prompt = back
		? {
				text: [
					`请返修「${workTitle}」的${target}。本次创作者退回意见：${back.input.reason}`,
					screening
						? '请用 source_screen_illustrations 读取当前原图清单，按原图编号重新筛选并保存取舍，不改已确认的目录。'
						: `当前目录（章节编号、标题与改编范围）：\n${outlineEntries(
								ctx.project,
								workId,
							)
								.map(
									(c) =>
										`${c.chapterId} ${c.title}（${c.participatesInAdaptation ? '参与' : '不参与'}）`,
								)
								.join(
									'\n',
								)}\n请核对当前原文，用 source_edit_volumes 实际修订目录；要求删除的章节只排除出改编范围，保留原文，不得并入其他章节。按新目录同步分卷大纲。`,
					'只处理本次意见，汇报实际修改；未能修改时说明原因，不要重交旧成果。',
				].join('\n'),
				displaySummary: `返修${target}：${back.input.reason}`,
			}
		: {
				text: buildOutlinePrompt(workId, volumeId, workTitle),
				displaySummary: `整理「${workTitle}」原文，保存分卷大纲与核心设定`,
			}
	const outlineResult = await ctx.runRoleTurn({
		project: ctx.project,
		runtime: ctx.runtime,
		workId,
		volumeId,
		session: archivistSession,
		prompt,
		inputHash,
		signal,
	})
	signal?.throwIfAborted()

	// 目录确认卡代表「卷大纲与资料整理」步骤完成：开卡前必须确认
	// 大纲骨架和分卷摘要均已落盘。轮次正常结束但产物缺失（包括中断续跑命中
	// input_hash 复用而直接跳过模型）时，在同一会话补派一次定向
	// 整理——不另传 inputHash，避免再次命中复用而空跑；仍缺则按
	// 既有 needs_attention 路径汇报。不设补派次数上限：每次恢复
	// 制作进入本步时都会重新校验并再补派一次。读取产物是异步的：
	// 每次读取返回后、补派 step_started、写 needs_attention 或开
	// 确认卡之前都先核对中止信号，保证硬停止后不再写入也不推进。
	let outlineReused = outlineResult.reused
	let outlinePersisted = await hasPersistedOutline(ctx.project, volumeId)
	signal?.throwIfAborted()
	if (!back && !outlinePersisted) {
		ctx.emit({
			type: 'step_started',
			workId,
			stepId: 'outline',
			role: 'archivist',
			sessionId: archivistSession.sessionId,
			origin: archivistSession.origin,
		})
		const retryResult = await ctx.runRoleTurn({
			project: ctx.project,
			runtime: ctx.runtime,
			workId,
			volumeId,
			session: archivistSession,
			prompt: {
				text: `上一轮整理结束后，设定集中仍没有作品「${workTitle}」本卷（${volumeId}）的分卷大纲。请立即调用大纲写入工具一次性补齐本卷大纲（overview、chapters 与 summary），随后按初次导入职责写入后续制作所需的核心设定，调用进展汇报工具（摘要写给创作者，只陈述整理结果，不写指令）后结束。`,
				displaySummary: `补存「${workTitle}」分卷大纲与核心设定`,
			},
			signal,
		})
		signal?.throwIfAborted()
		outlineReused = retryResult.reused
	}
	if (signal?.aborted) {
		return {
			haltOutcome: { status: 'paused', detail: '制作流程已中止。' },
			ran: true,
			session: archivistSession,
		}
	}
	outlinePersisted = await hasPersistedOutline(ctx.project, volumeId)
	signal?.throwIfAborted()
	if (!outlinePersisted) {
		const detail =
			'资料员整理已结束，但设定集中仍没有本卷分卷大纲；请打开资料员会话核对工具报错后继续制作。'
		ctx.project.store.updateWorkStatus(workId, 'needs_attention')
		ctx.emit({ type: 'work_needs_attention', workId, detail })
		return {
			haltOutcome: { status: 'needs_attention', detail },
			needsAttention: true,
			ran: true,
			session: archivistSession,
		}
	}
	plan = evaluateWorkflowPlan(ctx.project, { workId, volumeId })
	await importArchivistScreening(ctx.project, workId, volumeId, signal)
	signal?.throwIfAborted()
	if (
		back &&
		(reviewContent(ctx.project, workId, back.ref.target.kind) ===
			back.effect.returnedContent ||
			(!screening &&
				outlineRevision(ctx.project, workId) === back.ref.target.revision))
	) {
		const detail = `${target}未发生变化，请在资料员会话核对退回意见后继续制作。`
		ctx.project.store.updateWorkStatus(workId, 'needs_attention')
		ctx.emit({ type: 'work_needs_attention', workId, detail })
		return {
			ran: true,
			needsAttention: true,
			session: archivistSession,
			haltOutcome: { status: 'needs_attention', detail },
		}
	}
	emitStepResult(
		ctx,
		workId,
		'outline',
		'archivist',
		archivistSession.sessionId,
		undefined,
		outlineReused,
	)
	const gateOutcome = reviewGate(
		ctx,
		workId,
		plan,
		'outline',
		'outline',
		undefined,
		back?.ref,
	)
	return {
		...(gateOutcome ? { haltOutcome: gateOutcome } : {}),
		ran: true,
		session: archivistSession,
	}
}

async function executeFirstChapterVisualStep(
	ctx: StepExecutionContext,
	input: StepExecutionInput,
): Promise<StepExecutionResult> {
	const { workId, volumeId, signal } = input
	const workTitle =
		input.workTitle ?? ctx.project.store.getWork(workId)?.title ?? '当前作品'

	let plan = evaluateWorkflowPlan(ctx.project, { workId, volumeId })
	if (!isStepEnabled(plan, 'first_chapter_visual')) {
		return { ran: false }
	}

	if (currentCompletion(ctx.project, workId, 'first_chapter_visual'))
		return { ran: false }
	let needsAttention = false
	const skipInspection = !isStepEnabled(plan, 'chapter_inspect')
	const manual = manualChecks(plan)
	const { project } = ctx
	const back = executionReturn(project, workId, ctx.executionId)
	const feedback = back && `创作者本次退回意见：${back.input.reason}`
	const pending = (id: string) =>
		listAssetCandidates(project, workId, id).filter(
			(c) =>
				c.state === 'pending' &&
				c.targetRevision === project.store.getAsset(workId, id)?.revision &&
				(!skipInspection ? Boolean(c.inspectionSummary) : true),
		)
	const styleReady = () => {
		const current = primaryStyle(project, workId)
		return Boolean(
			current &&
				((current.currentContent && current.status === 'drawn') ||
					pending(current.assetId).length > 0),
		)
	}
	if (!styleReady()) {
		const maxRetries = getStepRetryCap(plan, 'first_chapter_visual')
		const maxAttempts = Math.max(1, 1 + maxRetries)
		let retryFeedback: string | undefined
		let lastFailureDetail =
			'主视觉未能通过美术验收，请核对画师与美术监修反馈后继续制作。'
		let lastPainterSessionId: string | undefined
		let lastCandidateId: string | undefined
		let lastGroupId: string | undefined
		let skipFailureRecord = false

		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			const existingStyle = primaryStyle(project, workId)
			const rejectedCount = existingStyle
				? listAssetCandidates(project, workId, existingStyle.assetId).filter(
						(c) => c.state === 'rejected',
					).length
				: 0
			const painted = await runStyleVisualPaint(ctx, {
				workId,
				volumeId,
				workTitle,
				plan,
				attempt,
				maxAttempts,
				rejectedCount,
				retryFeedback:
					back?.ref.target.id === existingStyle?.assetId && feedback
						? [feedback, retryFeedback].filter(Boolean).join('\n')
						: retryFeedback,
				signal,
			})
			lastPainterSessionId = painted.painterSessionId
			if (painted.haltOutcome)
				return { haltOutcome: painted.haltOutcome, ran: true }

			if (
				painted.unsupported ||
				painted.requestUncertain ||
				painted.retryExhausted ||
				painted.localDeliveryPending ||
				painted.desensitizationRequired
			) {
				lastFailureDetail =
					painted.errorMessage ??
					(painted.unsupported
						? '当前出图模型不支持主视觉生成规格。'
						: painted.requestUncertain
							? '主视觉图片请求结果尚未核实，请在确认后再处理。'
							: painted.localDeliveryPending
								? '主视觉结果已保留，请继续本地交付。'
								: painted.retryExhausted
									? '主视觉请求未能完成，请核对失败原因后继续。'
									: '主视觉绘制触发内容安全策略拦截，需要确认降敏方案。')
				if (painted.requestUncertain || painted.localDeliveryPending)
					skipFailureRecord = true
				break
			}

			if (styleReady()) break

			const currentStyle = primaryStyle(project, workId)
			const uninspected = currentStyle
				? listAssetCandidates(project, workId, currentStyle.assetId).filter(
						(c) =>
							c.state === 'pending' &&
							c.targetRevision === currentStyle.revision &&
							!c.inspectionSummary,
					)
				: []
			if (uninspected.length === 0) {
				lastFailureDetail =
					painted.errorMessage ??
					'原画师未生成有效的主视觉候选图，请调整画面描述后重试。'
				retryFeedback = lastFailureDetail
				continue
			}

			if (!skipInspection) {
				const inspected = await runStyleVisualInspection(ctx, {
					workId,
					volumeId,
					workTitle,
					plan,
					painterSessionId: painted.painterSessionId,
					painterInputHash: painted.painterInputHash,
					attempt,
					maxAttempts,
					signal,
				})
				if (inspected.haltOutcome)
					return { haltOutcome: inspected.haltOutcome, ran: true }
				if (inspected.versionId) {
					const candidate = getAssetCandidate(project, inspected.versionId)
					if (candidate) {
						lastCandidateId = candidate.candidateId
						lastGroupId = candidate.groupId
					}
				}
				if (styleReady()) break
				if (inspected.verdict === 'desensitize_proposal') {
					lastFailureDetail =
						inspected.feedback || '主视觉需要创作者确认降敏方案后再继续绘制。'
					skipFailureRecord = true
					break
				}
				if (inspected.verdict !== 'reject') {
					const candidate = uninspected.at(-1)
					lastCandidateId = candidate?.candidateId
					lastGroupId = candidate?.groupId
					lastFailureDetail =
						inspected.feedback ||
						'主视觉未收到正式验收结论，请重新验收同一候选。'
					break
				}
				lastFailureDetail =
					inspected.feedback ||
					'主视觉候选图未通过美术验收，请根据设定集锚点调整后重绘。'
				retryFeedback = lastFailureDetail
			}
		}

		signal?.throwIfAborted()
		if (!styleReady()) {
			const failedStyle = primaryStyle(project, workId)
			const latestRejected = failedStyle
				? listAssetCandidates(project, workId, failedStyle.assetId)
						.filter((c) => c.state === 'rejected')
						.at(-1)
				: undefined
			const candidateId = lastCandidateId ?? latestRejected?.candidateId
			const groupId = lastGroupId ?? latestRejected?.groupId
			if (!skipFailureRecord && lastPainterSessionId) {
				registerInspectionFailure(project, {
					workId,
					assetId: failedStyle?.assetId ?? 'main_visual',
					sessionId: lastPainterSessionId,
					reason: lastFailureDetail,
					visual:
						latestRejected?.promptSummary ??
						(typeof failedStyle?.metadata.description === 'string'
							? failedStyle.metadata.description
							: `作品「${workTitle}」主视觉`),
					candidateId,
					groupId,
					planRevision: revisionOf(
						plan.stepMap.first_chapter_visual ?? {
							stepId: 'first_chapter_visual',
						},
					),
				})
			}
			ctx.project.store.updateWorkStatus(workId, 'needs_attention')
			ctx.emit({
				type: 'work_needs_attention',
				workId,
				detail: lastFailureDetail,
			})
			return {
				haltOutcome: { status: 'needs_attention', detail: lastFailureDetail },
				needsAttention: true,
				ran: true,
			}
		}
	}
	signal?.throwIfAborted()
	const offered = visualAssets(project, workId)
	const adopt = async (assetId: string, styleId?: string) => {
		const best = pending(assetId).find((c) => c.styleRef?.contentId === styleId)
		if (best)
			await adoptFormalAssetCandidate(project, {
				workId,
				volumeId,
				assetId,
				candidateId: best.candidateId,
				targetRevision: best.targetRevision,
				signal,
				actor: 'pipeline',
			})
	}
	if (offered.style && !manual.style) await adopt(offered.style.assetId)
	const first = checkStepGate(
		ctx,
		workId,
		plan,
		'first_chapter_visual',
		'first_chapter_visual',
	)
	const gate = currentGate(project, workId, 'first_chapter_visual')
	if (
		!gate ||
		!gateParts(project, gate).some(
			(p) => p.kind === 'style' && p.status === 'accepted',
		)
	)
		return { haltOutcome: first, ran: true }
	const selected = primaryStyle(project, workId)?.currentContent
	if (!manual.characters) {
		for (const outfit of offered.outfits)
			await adopt(outfit.assetId, selected?.contentId)
	}
	const requested = ctx.options.collectInitialVisualTasks
		? await ctx.options.collectInitialVisualTasks({
				project,
				workId,
				volumeId,
				plan,
			})
		: collectPendingInitialVisualTasks(project, workId, skipInspection)
	const initialTasks = requested
		.filter(
			(t) =>
				(!back || t.assetId === back.ref.target.id) &&
				t.kind !== 'illustration' &&
				t.kind !== 'style' &&
				!pending(t.assetId).some(
					(c) => c.styleRef?.contentId === selected?.contentId,
				),
		)
		.map((task) =>
			task.kind === 'character' && !task.baseAssetId
				? {
						...task,
						...(feedback
							? {
									promptSummary: [task.promptSummary, feedback]
										.filter(Boolean)
										.join('\n'),
								}
							: {}),
						metadata: {
							...task.metadata,
							initialVisual: true,
							confirmOutfit: manual.characters,
						},
					}
				: task,
		)
	signal?.throwIfAborted()
	if (initialTasks.length > 0) {
		const batch = await executeAssetBatch(ctx, {
			workId,
			volumeId,
			tasks: initialTasks,
			maxRetries: getStepRetryCap(plan, 'first_chapter_visual'),
			inspectEnabled: !skipInspection,
			signal,
		})
		if (signal?.aborted) {
			return {
				haltOutcome: { status: 'paused', detail: '首章视觉定调已中止。' },
				ran: true,
			}
		}
		if (batch.unsupportedAssetIds.length > 0) {
			const detail = `以下初始视觉资产不受当前出图模型支持：${batch.unsupportedAssetIds.map((id) => assetCardLabel(id)).join('、')}。`
			ctx.project.store.updateWorkStatus(workId, 'needs_attention')
			ctx.emit({ type: 'work_needs_attention', workId, detail })
			return {
				haltOutcome: { status: 'needs_attention', detail },
				needsAttention: true,
				ran: true,
			}
		}
		if (batch.needsAttention) {
			needsAttention = true
		}
	}
	plan = evaluateWorkflowPlan(ctx.project, { workId, volumeId })
	const gateOutcome = checkStepGate(
		ctx,
		workId,
		plan,
		'first_chapter_visual',
		'first_chapter_visual',
	)
	return {
		...(gateOutcome ? { haltOutcome: gateOutcome } : {}),
		needsAttention,
		ran: true,
	}
}

function executeChapter1PlaytestGate(
	ctx: StepExecutionContext,
	input: StepExecutionInput,
): StepExecutionResult {
	const { chapter, workId } = input
	const chapterNeedsAttention = Boolean(input.needsAttention)
	if (!chapter) {
		return { ran: false, needsAttention: chapterNeedsAttention }
	}
	const chapterPlan = evaluateChapterPlan(ctx.project, workId, chapter)
	const outcome = checkStepGate(
		ctx,
		workId,
		chapterPlan,
		'ch1_playtest',
		'ch1_playtest',
		chapter,
	)
	if (outcome)
		return {
			haltOutcome: outcome,
			needsAttention: chapterNeedsAttention,
			ran: true,
		}
	return { needsAttention: chapterNeedsAttention, ran: true }
}

export const checkStepExecutor: StepExecutor = {
	id: 'check',

	matches(stepId: string): boolean {
		return (
			stepId === 'outline' ||
			stepId === 'first_chapter_visual' ||
			stepId === 'ch1_playtest'
		)
	},

	async execute(
		ctx: StepExecutionContext,
		input: StepExecutionInput,
	): Promise<StepExecutionResult> {
		switch (input.stepId) {
			case 'outline':
				return executeOutlineStep(ctx, input)
			case 'first_chapter_visual':
				return executeFirstChapterVisualStep(ctx, input)
			default:
				return executeChapter1PlaytestGate(ctx, input)
		}
	},
}
