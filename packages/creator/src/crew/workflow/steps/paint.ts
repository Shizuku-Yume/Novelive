import { isAbortError, sanitizeUserFacingError } from '../../../agent-runtime'
import {
	assetInputChanged,
	attemptForTask,
	attemptIsCurrent,
	failAttempt,
	getAssetCandidate,
	getAttempt,
	listAssetCandidates,
	primaryStyle,
	workAssetLabel,
} from '../../../domain/assets'
import type { ResolvedBible } from '../../../domain/bible'
import {
	ExecutionStore,
	hasPendingDemand,
	type ProductionDemand,
	pendingSessionImage,
	unverifiedImageRequests,
} from '../../../domain/execution'
import { adaptationChapters } from '../../../domain/outline'
import { type ChapterRecord, DomainProjectError } from '../../../domain/project'
import {
	currentPublicationId,
	publishChapter,
} from '../../../domain/publication'
import { defaultSessionTitle } from '../../../domain/session-title'
import {
	chaptersUsingPicture,
	resumablePicture,
	usageStep,
} from '../../../domain/usage'
import type {
	AssetPoolBatchResult,
	AssetPoolInspectInput,
	AssetPoolPaintInput,
	AssetPoolPaintOutcome,
	AssetPoolTask,
} from '../asset-pool'
import {
	type EffectiveWorkflowPlan,
	evaluateChapterPlan,
	evaluateWorkflowPlan,
	getStepRetryCap,
	isStepEnabled,
} from '../plan'
import type { WorkRunOutcome } from '../queue'
import { createAbortedRuntimeError } from '../recovery'
import {
	assetBrief,
	distinctLook,
	type ExpressionPreparation,
	mainVisualBrief,
} from './brief'
import {
	assetRecordToPoolTask,
	availableImageTasks,
	checkStepGate,
	collectPendingChapterAssets,
	computeWorkflowStepHash,
	emitStepResult,
	findOrCreateAnchoredSession,
	getLatestEntrySeq,
	isPlainRecord,
} from './helpers'
import { defaultInspectAsset } from './inspect'
import type {
	StepExecutionContext,
	StepExecutionInput,
	StepExecutionResult,
	StepExecutor,
} from './types'

function paintReason(details: Record<string, unknown>) {
	return (
		sanitizeUserFacingError(details.errorMessage, '') ||
		sanitizeUserFacingError(details.issue, '') ||
		undefined
	)
}

function pausedDetails(details: Record<string, unknown>) {
	return details.imagePause === 'quota' || details.imagePause === 'rate_limit'
}

function pausedImage(detail: string): WorkRunOutcome {
	return {
		status: 'needs_attention',
		detail,
		imagePause: true,
		chapterOnly: true,
	}
}

export function batchPause(batch: AssetPoolBatchResult) {
	const blocked = batch.orderedResults.find((result) => result.imagePause)
	if (blocked)
		return pausedImage(blocked.lastFeedback ?? '出图已暂停，请稍后继续。')
}

const paintTools = [
	'art_paint',
	'assets_read',
	'bible_read',
	'craft_read',
] as const

export async function defaultPaintAsset(
	ctx: StepExecutionContext,
	workId: string,
	volumeId: string,
	input: AssetPoolPaintInput,
	expressionBibles?: Map<string, Promise<ResolvedBible>>,
): Promise<AssetPoolPaintOutcome> {
	const { project, runtime } = ctx
	if (input.signal?.aborted) {
		throw createAbortedRuntimeError()
	}

	const isVariant =
		input.task.kind === 'expression' ||
		input.task.kind === 'variant' ||
		input.task.kind === 'character_expression' ||
		input.task.kind === 'location_variant'

	const versions = listAssetCandidates(project, workId, input.task.assetId)
	let preparation: ExpressionPreparation | undefined
	// 绘制已经落盘、监修尚未完成时，恢复同一候选，不重复发图像请求。
	if (input.attempt === 1 && !input.fresh) {
		const asset = project.store.getAsset(workId, input.task.assetId)
		const style = primaryStyle(project, workId)?.currentContent
		const baseAsset = input.task.baseAssetId
			? project.store.getAsset(workId, input.task.baseAssetId)
			: undefined
		const base = baseAsset?.currentContent
		// 只认流程为同一画面要求画的那张；对话里另画的由创作者定，点了重试的就真的重画。
		const candidate =
			asset &&
			resumablePicture(
				project,
				asset,
				versions,
				style?.contentId,
				base?.contentId,
				input.task,
			)
		if (candidate)
			return {
				ok: true,
				versionId: candidate.candidateId,
				filePath: candidate.filePath,
				promptSummary: candidate.promptSummary ?? input.task.promptSummary,
			}
		if (
			expressionBibles &&
			baseAsset &&
			!input.retryFeedback &&
			!input.task.requestedAttemptId
		)
			preparation = {
				reads: expressionBibles,
				base: baseAsset,
				styleId: style?.contentId,
			}
	}
	// 返工批次直接调用画师，不经过素材池。
	if (input.fresh) {
		const pause = await ctx.options.readImagePause?.()
		if (pause) return { ok: false, imagePause: true, errorMessage: pause }
	}
	const existingVersionsBefore = new Set(versions.map((c) => c.candidateId))
	const executions = new ExecutionStore(project)
	const priorInterruptedTurn = executions.interruptedTurn(
		input.painterSession.sessionId,
	)
	const turnNeedsReconciliation = () => {
		const current = executions.interruptedTurn(input.painterSession.sessionId)
		return current !== undefined && current !== priorInterruptedTurn
	}

	const sinceSeq = getLatestEntrySeq(project, input.painterSession.sessionId)

	const promptLines = [
		`请调用 art_paint 工具绘制美术资产「${input.task.assetId}」（类型：${input.task.kind}，第 ${input.attempt}/${input.maxAttempts} 次尝试）。`,
		input.task.metadata?.initialVisual === true
			? '画风已确认。本轮只按指定角色和造型绘制这一张中性表情基准立绘，assetId 须与任务完全一致；不要重画主视觉或其他造型。'
			: undefined,
		input.task.baseAssetId
			? `基准参考资产：${input.task.baseAssetId}`
			: undefined,
		input.task.promptSummary
			? `画面描述要点（色调和笔法以下面的画风为准，样貌和服装以设定为准）：${input.task.promptSummary}`
			: undefined,
		input.retryFeedback
			? `上次验收/校验反馈（请务必针对性修正）：${input.retryFeedback}`
			: undefined,
		'画风与设定附在下面，参考图由工具自动带上。直接调用 art_paint 画这一张。',
		await assetBrief(project, { workId, volumeId }, input.task, preparation),
		(input.task.kind === 'character' || input.task.kind === 'character_base') &&
			(await distinctLook(project, { workId, volumeId }, input.task.assetId)),
	].filter(Boolean)

	try {
		await ctx.runRoleTurn({
			project,
			runtime,
			workId,
			volumeId,
			session: input.painterSession,
			allowedTools: paintTools,
			deliverWith: ['art_paint'],
			paintAssetId: input.task.assetId,
			prompt: {
				text: promptLines.join('\n'),
				displaySummary: `绘制美术资产「${workAssetLabel(ctx.project, workId, input.task.assetId)}」`,
			},
			chapterId: input.task.chapterId,
			isPainterVariant: isVariant,
			signal: input.signal,
		})

		if (input.signal?.aborted) {
			throw createAbortedRuntimeError()
		}

		// Inspect newly created session entries for art_paint tool results
		const newEntries = project.store
			.listSessionEntries(input.painterSession.sessionId)
			.filter((entry) => entry.seq > sinceSeq)

		let lastIssue: string | undefined
		let failedVersion: string | undefined
		for (let i = newEntries.length - 1; i >= 0; i--) {
			const entry = newEntries[i]
			if (entry.kind !== 'tool' || !isPlainRecord(entry.content.message)) {
				continue
			}
			const rawMsg = entry.content.message
			if (
				rawMsg.role !== 'toolResult' ||
				rawMsg.toolName !== 'art_paint' ||
				!isPlainRecord(rawMsg.details)
			) {
				continue
			}
			const details = rawMsg.details
			if (details.assetId !== input.task.assetId) {
				continue
			}
			if (
				rawMsg.isError !== true &&
				details.checkPassed === true &&
				typeof details.versionId === 'string'
			) {
				const ver = getAssetCandidate(project, details.versionId)
				if (ver) {
					return {
						ok: true,
						versionId: ver.candidateId,
						filePath: ver.filePath,
						promptSummary: ver.promptSummary ?? input.task.promptSummary,
					}
				}
			}
			if (details.requestUncertain === true) {
				return {
					ok: false,
					requestUncertain: true,
					errorMessage: paintReason(details) ?? '没有拿到绘制结果。',
				}
			}
			if (
				details.retryExhausted === true ||
				details.localDeliveryPending === true
			)
				return {
					ok: false,
					retryExhausted: true,
					imagePause: pausedDetails(details),
					invalidImage: details.invalidImage === true,
					errorMessage: paintReason(details),
				}
			if (details.unsupported === true) {
				return {
					ok: false,
					unsupported: true,
					errorMessage:
						typeof details.issue === 'string'
							? details.issue
							: '当前模型不支持透明通道或该出图规格。',
				}
			}
			if (details.desensitizationRequired === true) {
				return {
					ok: false,
					contentPolicyRevisionRequired: true,
					errorMessage:
						typeof details.issue === 'string'
							? details.issue
							: '画面描述触发内容合规审核，需要调整描述后重绘。',
				}
			}
			lastIssue ??= paintReason(details)
			if (typeof details.versionId === 'string')
				failedVersion = details.versionId
		}

		// Fallback check: recover the actual new candidate if the tool response is absent.
		const latestVersions = listAssetCandidates(
			project,
			workId,
			input.task.assetId,
		)
		const createdVersion = latestVersions.find(
			(v) =>
				v.state === 'pending' &&
				v.sessionId === input.painterSession.sessionId &&
				!existingVersionsBefore.has(v.candidateId),
		)
		if (createdVersion) {
			return {
				ok: true,
				versionId: createdVersion.candidateId,
				filePath: createdVersion.filePath,
				promptSummary: createdVersion.promptSummary ?? input.task.promptSummary,
			}
		}

		if (turnNeedsReconciliation()) {
			return {
				ok: false,
				requestUncertain: true,
				errorMessage: '画师的回复中断了。',
			}
		}

		return {
			ok: false,
			errorMessage:
				lastIssue ?? '原画师未生成有效的候选图像，请调整提示词后重试。',
			...(failedVersion ? { versionId: failedVersion } : {}),
		}
	} catch (error) {
		if (isAbortError(error, input.signal)) {
			throw createAbortedRuntimeError()
		}
		if (turnNeedsReconciliation()) {
			return {
				ok: false,
				requestUncertain: true,
				errorMessage: '画师的回复中断了。',
			}
		}
		return {
			ok: false,
			errorMessage: sanitizeUserFacingError(
				error,
				'原画师出图过程发生异常，准备重试。',
			),
		}
	}
}

export async function executeAssetBatch(
	ctx: StepExecutionContext,
	input: {
		workId: string
		volumeId: string
		tasks: readonly AssetPoolTask[]
		maxRetries: number
		inspectEnabled: boolean
		signal?: AbortSignal
	},
): Promise<AssetPoolBatchResult> {
	// 自定义收集器与单图也使用相同的目标校验。
	const tasks = availableImageTasks(ctx.project, input.workId, input.tasks)
	const expressionBibles =
		tasks.length > 1 && !ctx.options.paintAsset
			? new Map<string, Promise<ResolvedBible>>()
			: undefined
	const paintAsset =
		ctx.options.paintAsset ??
		((paintInput: AssetPoolPaintInput) =>
			defaultPaintAsset(
				ctx,
				input.workId,
				input.volumeId,
				paintInput,
				expressionBibles,
			))

	const inspectAsset = !input.inspectEnabled
		? undefined
		: (ctx.options.inspectAsset ??
			((inspectInput: AssetPoolInspectInput) =>
				defaultInspectAsset(ctx, input.workId, input.volumeId, inspectInput)))

	return ctx.assetPool.runBatch(tasks, {
		readImagePause: ctx.options.readImagePause,
		project: ctx.project,
		workId: input.workId,
		volumeId: input.volumeId,
		concurrency: ctx.options.assetConcurrency,
		executionId: ctx.executionId,
		onImageEvent: ctx.emit,
		planRevision: (task) =>
			evaluateWorkflowPlan(ctx.project, {
				workId: input.workId,
				volumeId: input.volumeId,
				chapterId: task.chapterId,
				chapterSeq: task.chapterId
					? ctx.project.store.getChapter(input.workId, task.chapterId)?.seq
					: undefined,
			}).planRevision,
		maxRetries: input.maxRetries,
		signal: input.signal,
		paintAsset,
		// 逐张验收与绘制并发，不能等到整章绘制结束才切换用量归属。
		inspectAsset:
			inspectAsset &&
			((request) =>
				usageStep.run({ stepId: 'chapter_inspect', customLabel: null }, () =>
					inspectAsset(request),
				)),
	})
}

async function publishAfterPainting(
	ctx: StepExecutionContext,
	chapter: ChapterRecord,
	revision: number,
	signal?: AbortSignal,
) {
	const result = await publishChapter(
		ctx.project,
		chapter,
		'asset',
		revision,
		signal,
	)
	if (result.changed)
		ctx.emit({
			type: 'chapter_published',
			workId: chapter.workId,
			chapterId: chapter.chapterId,
			seq: chapter.seq,
			publication: result.publication,
		})
	return result
}

// 后面的章画好了共用素材，只更新仍对应当前稿的占位发布。未发稿、改稿和待确认的章走自己的流程。
async function refreshSharedPictures(
	ctx: StepExecutionContext,
	chapter: ChapterRecord,
	approved: string[],
	signal?: AbortSignal,
) {
	if (!approved.length) return
	const { project } = ctx
	const { workId, chapterId } = chapter
	const targets = project.database
		.prepare(`SELECT DISTINCT c.chapter_id, c.revision FROM chapter_asset_ref r
			JOIN chapter c USING(work_id,chapter_id)
			JOIN chapter_publication p ON p.publication_id=c.publication_id
			WHERE r.work_id=? AND r.chapter_id<>? AND r.asset_id IN (SELECT value FROM json_each(?))
			AND c.published=1 AND c.participates_in_adaptation=1 AND c.status IN ('published','needs_attention')
			AND p.chapter_revision=c.revision AND r.chapter_revision=c.revision
			AND r.asset_id IN (SELECT value FROM json_each(p.placeholder_ids))
			AND NOT EXISTS (SELECT 1 FROM crew_item i WHERE i.work_id=c.work_id
				AND i.chapter_id=c.chapter_id AND i.source_kind='review_recovery' AND i.status IN ('open','in_progress'))
			AND NOT EXISTS (SELECT 1 FROM workflow_gate g WHERE g.work_id=c.work_id
				AND g.scope_id=c.chapter_id AND g.status='waiting')`)
		.all(workId, chapterId, JSON.stringify(approved))
	for (const target of targets) {
		const previous = project.store.getChapter(workId, String(target.chapter_id))
		if (previous)
			await publishAfterPainting(ctx, previous, Number(target.revision), signal)
	}
}

// 每次领单只运行一个目标；不从章序重启制作，也不重试结果不明的调用。
export async function runSingleAsset(
	ctx: StepExecutionContext,
	demand: ProductionDemand,
	volumeId: string,
	reviewPublication: (chapterId: string) => WorkRunOutcome | undefined,
	signal?: AbortSignal,
): Promise<WorkRunOutcome> {
	const { workId, taskId } = demand
	const { project } = ctx
	const a = attemptForTask(project, workId, taskId)
	if (!a || a.assetId !== demand.targetId)
		throw new DomainProjectError('conflict', '绘制与本次任务不符。')
	const { assetId, input } = a
	const asset = project.store.getAsset(workId, assetId)
	const resume =
		['interrupted', 'painting', 'inspecting'].includes(a.status) &&
		project.database
			.prepare(`SELECT 1 FROM task_execution e
 WHERE e.execution_id=? AND e.work_id=? AND e.task_id=? AND e.resumes_execution_id=? AND e.status='running'
 AND (? IS NULL OR EXISTS(SELECT 1 FROM model_request WHERE request_key=? AND (state='rejected' OR retry_approved_at IS NOT NULL OR result_ref='local-image-delivery' OR (state='delivered' AND EXISTS(SELECT 1 FROM asset_candidate WHERE candidate_id=? AND state='pending')))))`)
			.get(
				demand.executionId,
				workId,
				taskId,
				a.executionId,
				a.requestKey,
				a.requestKey,
				a.candidateId,
			)
	if (!asset || !attemptIsCurrent(project, a) || a.status === 'superseded') {
		return {
			status: 'needs_attention',
			disposition: 'superseded',
			detail: assetInputChanged,
		}
	}
	if (a.status !== 'queued' && !resume) {
		if (a.status === 'painting' || a.status === 'inspecting')
			failAttempt(project, a, '没有拿到绘制结果。', 'unknown')
		return {
			status: 'needs_attention',
			disposition: 'not_dispatched',
			detail: '请核对这张图的最新结果。',
		}
	}
	const task = {
		...assetRecordToPoolTask(asset, input.chapterId, input.skipInspection),
		promptSummary: input.description,
		requestedAttemptId: a.attemptId,
		maxRetries: 0,
	}
	const batch = await executeAssetBatch(ctx, {
		workId,
		volumeId,
		tasks: [task],
		maxRetries: 0,
		inspectEnabled: !input.skipInspection,
		signal,
	})
	signal?.throwIfAborted()
	if (!batch.approvedAssetIds.includes(assetId)) {
		const detail =
			batch.orderedResults[0]?.lastFeedback ?? '这次绘制没有可交付成果。'
		ctx.emit({ type: 'work_needs_attention', workId, detail })
		// 明确给出失败或占位成果的单图已执行；未派发、未知或提前退出都不能空交付。
		const final = getAttempt(project, workId, a.attemptId)
		return {
			status: 'needs_attention',
			detail,
			disposition:
				final.status === 'superseded'
					? 'superseded'
					: final.status === 'failed' || final.status === 'placeholder'
						? 'awaiting_assets'
						: 'not_dispatched',
		}
	}
	let gate: WorkRunOutcome | undefined
	let missingRequired = false
	for (const chapterId of await chaptersUsingPicture(
		project,
		workId,
		assetId,
	)) {
		const chapter = project.store.getChapter(workId, chapterId)
		if (!chapter)
			throw new DomainProjectError('conflict', '绘制期间章节已移除。')
		const revision =
			chapterId === input.chapterId
				? Number(input.inputChapterRevision)
				: chapter.revision
		const result = await publishAfterPainting(ctx, chapter, revision, signal)
		if (result.publication.missingRefs.length) missingRequired = true
		if (result.changed) gate = reviewPublication(chapterId) ?? gate
	}
	if (gate) return gate
	// 单图只交付本目标。门禁、尚未发布的章和其余制作需求独立于这张图。
	if (
		missingRequired ||
		adaptationChapters(project, workId).some(
			(chapter) => !currentPublicationId(project, workId, chapter.chapterId),
		) ||
		project.database
			.prepare(
				"SELECT 1 FROM crew_item WHERE work_id=? AND status='open' AND blocking_scope='asset'",
			)
			.get(workId)
	)
		return { status: 'needs_attention', disposition: 'awaiting_assets' }
	if (!hasPendingDemand(project, workId))
		ctx.emit({ type: 'work_completed', workId, needsAttention: false })
	return { status: 'done' }
}

export interface StyleVisualPaintResult {
	painterSessionId: string
	painterInputHash: string
	haltOutcome?: WorkRunOutcome
	unsupported?: boolean
	desensitizationRequired?: boolean
	requestUncertain?: boolean
	retryExhausted?: boolean
	localDeliveryPending?: boolean
	errorMessage?: string
}

export async function runStyleVisualPaint(
	ctx: StepExecutionContext,
	input: {
		workId: string
		volumeId: string
		workTitle: string
		plan: EffectiveWorkflowPlan
		attempt?: number
		maxAttempts?: number
		rejectedCount?: number
		retryFeedback?: string
		signal?: AbortSignal
	},
): Promise<StyleVisualPaintResult> {
	const { workId, volumeId, workTitle, plan, signal } = input
	const attempt = input.attempt ?? 1
	const maxAttempts = input.maxAttempts ?? 1
	const rejectedCount = input.rejectedCount ?? 0
	const isRetry =
		attempt > 1 || rejectedCount > 0 || Boolean(input.retryFeedback)
	const painterSession = findOrCreateAnchoredSession(ctx.project, {
		workId,
		role: 'painter',
		anchorKind: 'style',
		anchorId: workId,
		origin: 'pipeline',
		title: defaultSessionTitle('painter', 'style'),
	})
	const painterHash = await computeWorkflowStepHash(ctx, {
		stepId: 'first_chapter_visual',
		workId,
		volumeId,
		role: 'painter',
		plan,
		...(isRetry
			? {
					extra: {
						attempt,
						rejectedCount,
						retryFeedback: input.retryFeedback ?? '',
					},
				}
			: {}),
	})
	signal?.throwIfAborted()
	const style = primaryStyle(ctx.project, workId)
	if (
		attempt === 1 &&
		style &&
		listAssetCandidates(ctx.project, workId, style.assetId).some(
			(c) =>
				c.state === 'pending' &&
				c.targetRevision === style.revision &&
				!c.inspectionSummary,
		)
	) {
		return {
			painterSessionId: painterSession.sessionId,
			painterInputHash: painterHash,
		}
	}
	if (
		ctx.options.readImagePause &&
		!pendingSessionImage(
			ctx.project,
			workId,
			painterSession.sessionId,
			style?.assetId ?? 'main_visual',
			style?.revision ?? 0,
		)
	) {
		const pause = await ctx.options.readImagePause()
		if (pause)
			return {
				painterSessionId: painterSession.sessionId,
				painterInputHash: painterHash,
				haltOutcome: pausedImage(pause),
			}
	}
	const sinceSeq = getLatestEntrySeq(ctx.project, painterSession.sessionId)
	ctx.emit({
		type: 'step_started',
		workId,
		stepId: 'first_chapter_visual',
		role: 'painter',
		sessionId: painterSession.sessionId,
		origin: painterSession.origin,
	})
	const brief = await mainVisualBrief(ctx.project, { workId, volumeId })
	signal?.throwIfAborted()
	const promptText = isRetry
		? [
				`请继续完成作品「${workTitle}」的首章视觉定调与主视觉重绘（第 ${attempt}/${maxAttempts} 次尝试）：调用 art_paint 重新绘制主视觉样张（assetId 固定填 "main_visual"，kind 填 "main-visual"）。角色立绘、地点背景与章节 CG 须待画风确认后按正式画风统一绘制，本轮只绘制主视觉。`,
				input.retryFeedback
					? `上次美术验收/校验反馈（请务必针对性修正，保留已通过的构图与配色要素）：\n${input.retryFeedback}`
					: undefined,
				brief,
			]
				.filter(Boolean)
				.join('\n')
		: `请为作品「${workTitle}」完成首章视觉定调，画一张主视觉样张：调用 art_paint（assetId 固定填 "main_visual"，kind 填 "main-visual"）。画风、本卷概要和角色设定附在下面，参考图由工具自动带上。画面以最重要的一到三位角色为主，不要画全员群像。本轮只画这一张，立绘、背景与 CG 等画风确认后再画。\n\n${brief}`
	const painterResult = await ctx.runRoleTurn({
		stepId: 'first_chapter_visual',
		project: ctx.project,
		runtime: ctx.runtime,
		workId,
		volumeId,
		session: painterSession,
		allowedTools: paintTools,
		deliverWith: ['art_paint'],
		paintAssetId: 'main_visual',
		prompt: {
			text: promptText,
			displaySummary: isRetry
				? `重绘「${workTitle}」主视觉（第 ${attempt}/${maxAttempts} 次尝试）`
				: `绘制「${workTitle}」主视觉与首章视觉定调资产`,
		},
		inputHash: painterHash,
		signal,
	})
	signal?.throwIfAborted()
	if (signal?.aborted) {
		return {
			painterSessionId: painterSession.sessionId,
			painterInputHash: painterHash,
			haltOutcome: { status: 'paused', detail: '首章视觉定调已中止。' },
		}
	}

	const styleId = primaryStyle(ctx.project, workId)?.assetId ?? 'main_visual'
	let unsupported = false
	let desensitizationRequired = false
	let requestUncertain = false
	let retryExhausted = false
	let localDeliveryPending = false
	let errorMessage: string | undefined
	if (!painterResult.reused) {
		const newEntries = ctx.project.store
			.listSessionEntries(painterSession.sessionId)
			.filter((entry) => entry.seq > sinceSeq)
		for (let i = newEntries.length - 1; i >= 0; i--) {
			const entry = newEntries[i]
			if (entry.kind !== 'tool' || !isPlainRecord(entry.content.message))
				continue
			const rawMsg = entry.content.message
			if (
				rawMsg.role !== 'toolResult' ||
				rawMsg.toolName !== 'art_paint' ||
				!isPlainRecord(rawMsg.details)
			)
				continue
			const details = rawMsg.details
			if (details.assetId !== styleId) continue
			if (rawMsg.isError !== true && details.checkPassed === true) break
			if (pausedDetails(details)) {
				// 失败的画师回合不是主视觉交付，下次必须能从原要求再次绘制。
				ctx.project.store.setSessionInputHash(painterSession.sessionId, null)
				return {
					painterSessionId: painterSession.sessionId,
					painterInputHash: painterHash,
					haltOutcome: pausedImage(
						paintReason(details) ?? '出图已暂停，请稍后继续。',
					),
				}
			}
			const uncertain = details.requestUncertain === true
			const exhausted =
				details.retryExhausted === true || details.localDeliveryPending === true
			if (
				uncertain ||
				exhausted ||
				details.unsupported === true ||
				details.desensitizationRequired === true
			) {
				requestUncertain = uncertain
				retryExhausted = details.retryExhausted === true
				localDeliveryPending = details.localDeliveryPending === true
				unsupported = details.unsupported === true
				desensitizationRequired = details.desensitizationRequired === true
				errorMessage = paintReason(details) ?? errorMessage
				break
			}
			errorMessage ??= paintReason(details)
		}
	}

	if (painterResult.session.status !== 'error')
		emitStepResult(
			ctx,
			workId,
			'first_chapter_visual',
			'painter',
			painterSession.sessionId,
			undefined,
			painterResult.reused,
		)
	if (unverifiedImageRequests(ctx.project, workId).has(styleId)) {
		requestUncertain = true
		errorMessage ??= '主视觉还没收到结果，请单独核对，重试可能再次收费。'
	}

	return {
		painterSessionId: painterSession.sessionId,
		painterInputHash: painterHash,
		...(unsupported ? { unsupported } : {}),
		...(desensitizationRequired ? { desensitizationRequired } : {}),
		...(requestUncertain ? { requestUncertain } : {}),
		...(retryExhausted ? { retryExhausted } : {}),
		...(localDeliveryPending ? { localDeliveryPending } : {}),
		...(errorMessage ? { errorMessage } : {}),
	}
}

export const paintStepExecutor: StepExecutor = {
	id: 'chapter_paint',

	matches(stepId: string): boolean {
		return stepId === 'chapter_paint'
	},

	async execute(
		ctx: StepExecutionContext,
		input: StepExecutionInput,
	): Promise<StepExecutionResult> {
		const { chapter, workId, signal } = input
		if (!chapter) {
			return { ran: false }
		}

		const pauseChapter = (haltOutcome: WorkRunOutcome) => {
			ctx.project.store.updateChapterStatus(
				workId,
				chapter.chapterId,
				'needs_attention',
			)
			return { haltOutcome, needsAttention: true, ran: true }
		}
		if (ctx.initialImagePause)
			return pauseChapter(pausedImage(ctx.initialImagePause))
		let chapterNeedsAttention = false
		let chapterPlan = evaluateChapterPlan(ctx.project, workId, chapter)
		if (!isStepEnabled(chapterPlan, 'chapter_paint')) {
			return { ran: false }
		}

		const inspectEnabled = isStepEnabled(chapterPlan, 'chapter_inspect')
		const collected = ctx.options.collectChapterAssets
			? await ctx.options.collectChapterAssets({
					project: ctx.project,
					workId,
					volumeId: chapter.volumeId,
					chapter,
					plan: chapterPlan,
				})
			: await collectPendingChapterAssets(
					ctx.project,
					workId,
					chapter,
					!inspectEnabled,
				)
		signal?.throwIfAborted()

		const { repaintIds } = ctx
		const tasks = repaintIds
			? collected.filter((task) => repaintIds.has(task.assetId))
			: collected
		if (tasks.length > 0) {
			if (chapter.status !== 'published') {
				ctx.project.store.updateChapterStatus(
					workId,
					chapter.chapterId,
					'illustrating',
				)
			}
			const configuredPolicy =
				chapterPlan.stepMap.chapter_paint.options?.failurePolicy
			const failurePolicy = configuredPolicy ?? 'use_placeholder'
			const batch = await executeAssetBatch(ctx, {
				workId,
				volumeId: chapter.volumeId,
				tasks: tasks.map((task) => ({
					...task,
					failurePolicy:
						failurePolicy === 'use_placeholder'
							? 'use_placeholder'
							: failurePolicy === 'keep_valid'
								? 'keep_valid'
								: 'stop_and_wait',
				})),
				maxRetries: getStepRetryCap(chapterPlan, 'chapter_paint'),
				inspectEnabled,
				signal,
			})

			if (signal?.aborted) {
				return {
					haltOutcome: { status: 'paused', detail: '章节美术绘制已中止。' },
					needsAttention: false,
					ran: true,
				}
			}

			if (!repaintIds)
				await refreshSharedPictures(
					ctx,
					chapter,
					batch.approvedAssetIds,
					signal,
				)
			const pause = batchPause(batch)
			if (pause) return pauseChapter(pause)

			if (batch.unsupportedAssetIds.length > 0) {
				const detail = `章节「${chapter.title}」存在当前出图模型不支持的资产：${batch.unsupportedAssetIds.map((id) => workAssetLabel(ctx.project, workId, id)).join('、')}。`
				ctx.project.store.updateChapterStatus(
					workId,
					chapter.chapterId,
					'needs_attention',
				)
				ctx.project.store.updateWorkStatus(workId, 'needs_attention')
				ctx.emit({ type: 'work_needs_attention', workId, detail })
				return {
					haltOutcome: { status: 'needs_attention', detail },
					needsAttention: true,
					ran: true,
				}
			}

			if (batch.needsAttention) {
				const unverified = unverifiedImageRequests(ctx.project, workId)
				let waitingForRequest: string | undefined
				const stopForImage = (
					detail: string,
					alreadyBlocked: boolean,
				): StepExecutionResult => {
					ctx.project.store.updateChapterStatus(
						workId,
						chapter.chapterId,
						'needs_attention',
					)
					ctx.project.store.updateWorkStatus(workId, 'needs_attention')
					ctx.emit({ type: 'work_needs_attention', workId, detail })
					return {
						haltOutcome: {
							status: 'needs_attention',
							detail,
							chapterOnly: failurePolicy !== 'stop_and_wait',
							...(alreadyBlocked
								? { disposition: 'awaiting_assets' as const }
								: {}),
						},
						needsAttention: true,
						ran: true,
					}
				}
				for (const task of tasks) {
					const delivery = batch.results.get(task.assetId)
					if (delivery?.status === 'approved') continue
					// 未配置失败策略的既有流程中，合规事项交由创作者裁决。保留
					// needsAttention，让发布核验登记缺件；它不是可自动占位的普通失败。
					if (!configuredPolicy && delivery?.contentPolicyRevisionRequired)
						continue
					const asset = ctx.project.store.getAsset(workId, task.assetId)
					const ref = asset?.currentContent
					const committed = ctx.project.database
						.prepare(
							"SELECT json_extract(placeholder_ref,'$.contentId') id FROM asset WHERE work_id=? AND asset_id=?",
						)
						.get(workId, task.assetId)?.id
					if (
						failurePolicy === 'use_placeholder' &&
						delivery?.status === 'placeholder' &&
						ref &&
						committed === ref.contentId &&
						(await ctx.project.exists(ref.path))
					)
						continue
					const detail =
						delivery?.lastFeedback ?? '未交付合格图片，请处理后再试。'
					if (unverified.has(task.assetId)) {
						// 该图已有唯一的请求级续办入口；保留缺件阻断，不再中断整章执行。
						waitingForRequest ??= detail
						continue
					}
					return stopForImage(detail, false)
				}
				if (waitingForRequest !== undefined)
					return stopForImage(waitingForRequest, true)
				chapterNeedsAttention = true
			}
		}

		chapterPlan = evaluateChapterPlan(ctx.project, workId, chapter)
		const paintGate = checkStepGate(
			ctx,
			workId,
			chapterPlan,
			'chapter_paint',
			`chapter_paint:${chapter.chapterId}`,
			chapter,
		)
		return {
			...(paintGate ? { haltOutcome: paintGate } : {}),
			needsAttention: chapterNeedsAttention,
			ran: true,
		}
	},
}
