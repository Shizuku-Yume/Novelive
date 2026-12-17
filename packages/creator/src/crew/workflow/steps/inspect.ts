import type { ImageContent } from '@earendil-works/pi-ai'
import { sanitizeUserFacingError } from '../../../agent-runtime'
import {
	assetCardLabel,
	getAssetCandidate,
	listAssetCandidates,
	primaryStyle,
} from '../../../domain/assets'
import { ExecutionStore } from '../../../domain/execution'
import { defaultSessionTitle } from '../../../domain/session-title'
import type {
	AssetPoolInspectInput,
	AssetPoolInspectVerdict,
} from '../asset-pool'
import {
	type EffectiveWorkflowPlan,
	evaluateChapterPlan,
	isStepEnabled,
} from '../plan'
import type { WorkRunOutcome } from '../queue'
import { isAbortError } from '../recovery'
import {
	checkStepGate,
	computeWorkflowStepHash,
	emitStepResult,
	extractTextFromAssistantMessage,
	findOrCreateAnchoredSession,
	getLatestEntrySeq,
	isPlainRecord,
} from './helpers'
import { preparePortraitReview } from './portrait-review'
import type {
	StepExecutionContext,
	StepExecutionInput,
	StepExecutionResult,
	StepExecutor,
} from './types'

export async function defaultInspectAsset(
	ctx: StepExecutionContext,
	workId: string,
	volumeId: string,
	input: AssetPoolInspectInput,
): Promise<AssetPoolInspectVerdict> {
	const { project, runtime } = ctx
	if (input.signal?.aborted) {
		return { approved: false, feedback: '美术验收已取消。' }
	}

	const expression =
		input.task.kind === 'expression' ||
		input.task.kind === 'character_expression'
	let images: ImageContent[] = []
	let portraitNote: string | undefined
	if (
		expression ||
		input.task.kind === 'character' ||
		input.task.kind === 'character_base'
	) {
		const base = expression
			? getAssetCandidate(project, input.versionId)?.baseRef
			: undefined
		const review = await preparePortraitReview(
			await project.readFile(input.filePath),
			base ? await project.readFile(base.path) : undefined,
		)
		images = review.images
		portraitNote = review.note
	} else {
		try {
			if (
				input.task.metadata?.initialVisual === true ||
				(await project.exists(input.filePath))
			) {
				const bytes = await project.readFile(input.filePath)
				images.push({
					type: 'image',
					data: bytes.toString('base64'),
					mimeType: input.filePath.endsWith('.png')
						? 'image/png'
						: 'image/webp',
				})
			}
		} catch (error) {
			if (input.task.metadata?.initialVisual === true) throw error
		}
	}

	const executions = new ExecutionStore(project)
	const priorInterruptedTurn = executions.interruptedTurn(
		input.supervisorSession.sessionId,
	)
	const turnNeedsReconciliation = () => {
		const current = executions.interruptedTurn(
			input.supervisorSession.sessionId,
		)
		return current !== undefined && current !== priorInterruptedTurn
	}
	const sinceSeq = getLatestEntrySeq(project, input.supervisorSession.sessionId)
	const promptText = [
		`请验收资产「${input.task.assetId}」的候选版本「${input.versionId}」（第 ${input.attempt}/${input.maxAttempts} 次验收）。`,
		input.task.promptSummary
			? `预期画面说明：${input.task.promptSummary}`
			: undefined,
		portraitNote,
		'请对照设定集与候选图像，调用 art_inspect 提交验收结论：',
		'- 符合要求则 verdict 设为 pass；',
		'- 存在偏差需重绘则 verdict 设为 reject，并将 retriesExhausted 设为 false（由调度池统一控制重试与占位回退）；',
		'- 如需内容降敏调整则 verdict 设为 desensitize_proposal。',
	]
		.filter(Boolean)
		.join('\n')

	try {
		const result = await ctx.runRoleTurn({
			project,
			runtime,
			workId,
			volumeId,
			session: input.supervisorSession,
			handoffFrom: input.painterSession.sessionId,
			prompt: {
				text: promptText,
				displaySummary: `验收美术资产「${assetCardLabel(input.task.assetId)}」候选版本`,
				...(images.length ? { images } : {}),
			},
			chapterId: input.task.chapterId,
			signal: input.signal,
		})

		if (input.signal?.aborted) {
			return { approved: false, feedback: '美术验收已取消。' }
		}

		const newEntries = project.store
			.listSessionEntries(input.supervisorSession.sessionId)
			.filter((entry) => entry.seq > sinceSeq)

		for (let i = newEntries.length - 1; i >= 0; i--) {
			const entry = newEntries[i]
			if (entry.kind !== 'tool' || !isPlainRecord(entry.content.message)) {
				continue
			}
			const rawMsg = entry.content.message
			if (
				rawMsg.role !== 'toolResult' ||
				rawMsg.toolName !== 'art_inspect' ||
				rawMsg.isError === true ||
				!isPlainRecord(rawMsg.details)
			) {
				continue
			}
			const details = rawMsg.details
			if (details.assetId !== input.task.assetId) {
				continue
			}
			const feedback =
				typeof details.feedback === 'string' &&
				details.feedback.trim().length > 0
					? details.feedback
					: '视觉验收已给出结论。'
			if (details.verdict === 'pass') {
				return { approved: true, feedback }
			}
			if (details.verdict === 'desensitize_proposal') {
				return {
					approved: false,
					feedback,
					contentPolicyRevisionRequired: true,
				}
			}
			return { approved: false, feedback }
		}

		if (turnNeedsReconciliation()) {
			return {
				approved: false,
				requestUncertain: true,
				feedback: '美术验收请求结果尚未核实。',
			}
		}
		const assistantText = extractTextFromAssistantMessage(
			result.lastAssistantMessage,
		)
		return {
			approved: false,
			feedback:
				assistantText ||
				'美术总监未调用 art_inspect 提交结构化验收结论，需重新验收。',
		}
	} catch (error) {
		if (isAbortError(error, input.signal)) {
			return { approved: false, feedback: '美术验收已取消。' }
		}
		if (turnNeedsReconciliation()) {
			return {
				approved: false,
				requestUncertain: true,
				feedback: '美术验收请求结果尚未核实。',
			}
		}
		return {
			approved: false,
			feedback: sanitizeUserFacingError(
				error,
				'美术验收过程发生异常，请调整后重试。',
			),
		}
	}
}

export interface StyleVisualInspectionResult {
	supervisorSessionId: string
	haltOutcome?: WorkRunOutcome
	verdict?: 'pass' | 'reject' | 'desensitize_proposal'
	feedback?: string
	versionId?: string
}

export async function runStyleVisualInspection(
	ctx: StepExecutionContext,
	input: {
		workId: string
		volumeId: string
		workTitle: string
		plan: EffectiveWorkflowPlan
		painterSessionId: string
		painterInputHash: string
		attempt?: number
		maxAttempts?: number
		signal?: AbortSignal
	},
): Promise<StyleVisualInspectionResult> {
	const {
		workId,
		volumeId,
		workTitle,
		plan,
		painterSessionId,
		painterInputHash,
		signal,
	} = input
	const attempt = input.attempt ?? 1
	const maxAttempts = input.maxAttempts ?? 1
	const supervisorSession = findOrCreateAnchoredSession(ctx.project, {
		workId,
		role: 'art_supervisor',
		anchorKind: 'style',
		anchorId: workId,
		origin: 'pipeline',
		title: defaultSessionTitle('art_supervisor', 'style'),
		linkedSessionId: painterSessionId,
	})
	const styleAsset = primaryStyle(ctx.project, workId)
	const pendingCandidates = styleAsset
		? listAssetCandidates(ctx.project, workId, styleAsset.assetId).filter(
				(candidate) =>
					candidate.state === 'pending' &&
					candidate.targetRevision === styleAsset.revision &&
					!candidate.inspectionSummary,
			)
		: []
	const inspectHash = await computeWorkflowStepHash(ctx, {
		stepId: 'first_chapter_visual:inspect',
		workId,
		volumeId,
		role: 'art_supervisor',
		plan,
		extra: {
			painterInputHash,
			...(attempt > 1 ? { attempt } : {}),
		},
	})
	signal?.throwIfAborted()
	const sinceSeq = getLatestEntrySeq(ctx.project, supervisorSession.sessionId)
	ctx.emit({
		type: 'step_started',
		workId,
		stepId: 'first_chapter_visual',
		role: 'art_supervisor',
		sessionId: supervisorSession.sessionId,
		origin: supervisorSession.origin,
	})
	const images: ImageContent[] = []
	for (const candidate of pendingCandidates) {
		const bytes = await ctx.project.readFile(candidate.filePath)
		images.push({
			type: 'image',
			data: bytes.toString('base64'),
			mimeType: candidate.filePath.endsWith('.png')
				? 'image/png'
				: 'image/webp',
		})
	}
	const isRetry = attempt > 1
	const multiCandidateNote =
		pendingCandidates.length > 1
			? `当前共有 ${pendingCandidates.length} 张未审候选（${pendingCandidates.map((c) => c.candidateId).join('、')}），请逐张对照后对通过的候选判 pass 或对不达标的候选判 reject。`
			: undefined
	const retryNote = isRetry
		? `（第 ${attempt}/${maxAttempts} 次验收；若仍需重绘请将 retriesExhausted 设为 false，由流程统一控制重试次数）`
		: undefined
	const promptText = [
		`请验收作品「${workTitle}」的主视觉与首章视觉定调候选资产${styleAsset ? `（${styleAsset.assetId}）` : ''}，调用 assets_read 查看待核对候选版本，对照画风设定与候选图通过 art_inspect 提交验收结论。${retryNote ?? ''}`,
		multiCandidateNote,
	]
		.filter(Boolean)
		.join('\n')
	const inspectResult = await ctx.runRoleTurn({
		project: ctx.project,
		runtime: ctx.runtime,
		workId,
		volumeId,
		session: supervisorSession,
		handoffFrom: painterSessionId,
		prompt: {
			text: promptText,
			displaySummary: isRetry
				? `验收「${workTitle}」主视觉重绘候选（第 ${attempt}/${maxAttempts} 次）`
				: `验收「${workTitle}」主视觉与首章视觉定调候选资产`,
			...(images.length > 0 ? { images } : {}),
		},
		inputHash: inspectHash,
		signal,
	})
	signal?.throwIfAborted()
	emitStepResult(
		ctx,
		workId,
		'first_chapter_visual',
		'art_supervisor',
		supervisorSession.sessionId,
		undefined,
		inspectResult.reused,
	)
	if (signal?.aborted) {
		return {
			supervisorSessionId: supervisorSession.sessionId,
			haltOutcome: { status: 'paused', detail: '首章视觉验收已中止。' },
		}
	}

	const newEntries = ctx.project.store
		.listSessionEntries(supervisorSession.sessionId)
		.filter((entry) => entry.seq > (inspectResult.reused ? 0 : sinceSeq))
	for (let i = newEntries.length - 1; i >= 0; i--) {
		const entry = newEntries[i]
		if (entry.kind !== 'tool' || !isPlainRecord(entry.content.message)) continue
		const rawMsg = entry.content.message
		if (
			rawMsg.role !== 'toolResult' ||
			rawMsg.toolName !== 'art_inspect' ||
			rawMsg.isError === true ||
			!isPlainRecord(rawMsg.details)
		)
			continue
		const details = rawMsg.details
		if (styleAsset && details.assetId !== styleAsset.assetId) continue
		const verdict =
			details.verdict === 'pass' ||
			details.verdict === 'reject' ||
			details.verdict === 'desensitize_proposal'
				? details.verdict
				: undefined
		if (!verdict) continue
		const feedback =
			typeof details.feedback === 'string' && details.feedback.trim().length > 0
				? details.feedback.trim()
				: undefined
		const versionId =
			typeof details.versionId === 'string' ? details.versionId : undefined
		return {
			supervisorSessionId: supervisorSession.sessionId,
			verdict,
			...(feedback ? { feedback } : {}),
			...(versionId ? { versionId } : {}),
		}
	}

	const latestStyle = primaryStyle(ctx.project, workId)
	const latestRejected = latestStyle
		? listAssetCandidates(ctx.project, workId, latestStyle.assetId)
				.filter((candidate) => candidate.state === 'rejected')
				.at(-1)
		: undefined
	const fallbackFeedback =
		latestRejected?.inspectionSummary?.trim() ||
		(typeof latestStyle?.metadata.inspectionSummary === 'string'
			? latestStyle.metadata.inspectionSummary.trim()
			: '') ||
		extractTextFromAssistantMessage(inspectResult.lastAssistantMessage).trim()
	return {
		supervisorSessionId: supervisorSession.sessionId,
		...(latestRejected
			? { verdict: 'reject' as const, versionId: latestRejected.candidateId }
			: {}),
		...(fallbackFeedback ? { feedback: fallbackFeedback } : {}),
	}
}

export const inspectStepExecutor: StepExecutor = {
	id: 'chapter_inspect',

	matches(stepId: string): boolean {
		return stepId === 'chapter_inspect'
	},

	async execute(
		ctx: StepExecutionContext,
		input: StepExecutionInput,
	): Promise<StepExecutionResult> {
		const { chapter, workId } = input
		if (!chapter) {
			return { ran: false, needsAttention: input.needsAttention }
		}

		if (input.paintStepRan === false) {
			return { ran: false, needsAttention: input.needsAttention }
		}

		const chapterPlan = evaluateChapterPlan(ctx.project, workId, chapter)
		if (
			input.paintStepRan === undefined &&
			!isStepEnabled(chapterPlan, 'chapter_paint')
		) {
			return { ran: false, needsAttention: input.needsAttention }
		}

		const inspectGate = checkStepGate(
			ctx,
			workId,
			chapterPlan,
			'chapter_inspect',
			`chapter_inspect:${chapter.chapterId}`,
			chapter,
		)
		return {
			...(inspectGate ? { haltOutcome: inspectGate } : {}),
			needsAttention: input.needsAttention,
			ran: true,
		}
	},
}
