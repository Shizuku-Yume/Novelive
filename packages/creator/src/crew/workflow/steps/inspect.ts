import type { ImageContent } from '@earendil-works/pi-ai'
import { isAbortError, sanitizeUserFacingError } from '../../../agent-runtime'
import {
	contentRefForBytes,
	getAssetCandidate,
	listAssetCandidates,
	primaryStyle,
	workAssetLabel,
} from '../../../domain/assets'
import { resolveInheritedBible } from '../../../domain/bible'
import { ExecutionStore } from '../../../domain/execution'
import { originalFigure, readOriginal } from '../../../domain/illustrations'
import { defaultSessionTitle } from '../../../domain/session-title'
import {
	depictedCharacters,
	designReference,
	withDrawnGuests,
	wornOutfit,
} from '../../tools'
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
import { createAbortedRuntimeError } from '../recovery'
import { assetBrief, mainVisualBrief } from './brief'
import {
	checkStepGate,
	computeWorkflowStepHash,
	emitStepResult,
	extractTextFromAssistantMessage,
	findOrCreateAnchoredSession,
	getLatestEntrySeq,
	isPlainRecord,
} from './helpers'
import { portraitPreview, preparePortraitReview } from './portrait-review'
import type {
	StepExecutionContext,
	StepExecutionInput,
	StepExecutionResult,
	StepExecutor,
	StepRunRoleTurnInput,
} from './types'

const inspectTools = [
	'art_inspect',
	'assets_read',
	'bible_read',
	'craft_read',
] as const

export async function defaultInspectAsset(
	ctx: StepExecutionContext,
	workId: string,
	volumeId: string,
	input: AssetPoolInspectInput,
): Promise<AssetPoolInspectVerdict> {
	const { project, runtime } = ctx
	if (input.signal?.aborted) {
		throw createAbortedRuntimeError()
	}

	const expression =
		input.task.kind === 'expression' ||
		input.task.kind === 'character_expression'
	let images: ImageContent[] = []
	let portraitNote: string | undefined
	let portraitReview: StepRunRoleTurnInput['portraitReview']
	if (
		expression ||
		input.task.kind === 'character' ||
		input.task.kind === 'character_base'
	) {
		const base = expression
			? getAssetCandidate(project, input.versionId)?.baseRef
			: undefined
		const bytes = await project.readFile(input.filePath)
		const review = await preparePortraitReview(
			bytes,
			base ? await project.readFile(base.path) : undefined,
			input.task.metadata?.pose === true,
		)
		images = review.images
		portraitNote = review.note
		if (!expression) {
			portraitReview = {
				assetId: input.task.assetId,
				candidateId: input.versionId,
				contentId: contentRefForBytes(input.filePath, bytes).contentId,
			}
			portraitNote +=
				'\n只看图 1 的实际立绘，不要根据描述或参考图推断。请在 art_inspect 的 portrait 中填写 direction：脸朝画面左侧 left、正面 front、画面右侧 right，看不清用 unknown。单侧伤疤、武器、饰边、文字等左右不对称细节记 asymmetric: true，确定没有记 false，看不清省略该项。朝向和非对称本身不作为驳回理由。'
		}
		// 首张立绘对着原书插图验收，换脸换发色当场能看出来。
		const original =
			!base &&
			(await originalFigure(project, workId, input.task.assetId.split('/')[0]))
		if (original) {
			images.push({
				type: 'image',
				mimeType: 'image/webp',
				data: (
					await readOriginal(project, original.path, original.box)
				).toString('base64'),
			})
			portraitNote = [
				portraitNote,
				`最后一张附图是原书插图里的同一角色${original.color ? '' : '（黑白，颜色以设定为准）'}，发型、五官和服装要对得上；画法、姿势和取景不必相同。`,
			].join('\n')
		}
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
		if (input.task.kind === 'cg' && images.length) {
			// 没有定稿立绘对照，监修只能凭文字猜谁是谁。
			const { character } = await resolveInheritedBible(project, {
				level: 'work',
				volumeId,
				workId,
			})
			const names: string[] = []
			for (const person of depictedCharacters(
				withDrawnGuests(project, workId, character),
				input.task.depicts?.characters,
				input.task.promptSummary ?? '',
			)) {
				const look = await designReference(project, workId, person, {
					outfitId: wornOutfit(input.task.metadata, person.id),
				})
				if (!look?.bytes) continue
				images.push(await portraitPreview(look.bytes))
				names.push(`图 ${images.length} 为「${person.name}」的参考图`)
			}
			if (names.length)
				portraitNote = `图 1 为本次候选，${names.join('，')}。只核对画面里露出来的部分，动作和取景以画面说明为准。`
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
			? `预期画面说明（色调和笔法以下面的画风为准，样貌和服装以设定为准）：${input.task.promptSummary}`
			: undefined,
		portraitNote,
		'候选图已附上，画风与设定附在下面。看图后直接调用 art_inspect 提交验收结论：',
		'- 观众一眼能看出不对才判 reject，会按你的意见重画；其余偏差判 pass，写进 feedback；',
		'- 如需内容降敏调整则 verdict 设为 desensitize_proposal。',
		await assetBrief(project, { workId, volumeId }, input.task),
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
			portraitReview,
			allowedTools: inspectTools,
			deliverWith: ['art_inspect'],
			handoffFrom: input.painterSession.sessionId,
			prompt: {
				text: promptText,
				displaySummary: `验收美术资产「${workAssetLabel(project, workId, input.task.assetId)}」候选版本`,
				...(images.length ? { images } : {}),
			},
			chapterId: input.task.chapterId,
			signal: input.signal,
		})

		if (input.signal?.aborted) {
			throw createAbortedRuntimeError()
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
			if (
				details.assetId !== input.task.assetId ||
				(details.versionId && details.versionId !== input.versionId)
			) {
				continue
			}
			const feedback =
				typeof details.feedback === 'string' &&
				details.feedback.trim().length > 0
					? details.feedback
					: '没有发现需要修改的地方。'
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
			if (details.verdict === 'reject') return { approved: false, feedback }
		}

		if (turnNeedsReconciliation()) {
			return {
				approved: false,
				requestUncertain: true,
				feedback: '美术监修的回复中断了。',
			}
		}
		const assistantText = extractTextFromAssistantMessage(
			result.lastAssistantMessage,
		)
		return {
			approved: false,
			needsReinspection: true,
			feedback:
				assistantText ||
				'美术总监未调用 art_inspect 提交结构化验收结论，需重新验收。',
		}
	} catch (error) {
		if (isAbortError(error, input.signal)) {
			throw createAbortedRuntimeError()
		}
		if (turnNeedsReconciliation()) {
			return {
				approved: false,
				requestUncertain: true,
				feedback: '美术监修的回复中断了。',
			}
		}
		return {
			approved: false,
			needsReinspection: true,
			feedback: sanitizeUserFacingError(
				error,
				'美术验收过程发生异常，请重新验收同一候选。',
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
			candidateIds: pendingCandidates.map((candidate) => candidate.candidateId),
			// 同一候选没有正式验收时，下次显式继续不能复播上次的尾句。
			executionId: ctx.executionId,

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
			? `当前共有 ${pendingCandidates.length} 张未审候选，请在同一轮里逐张提交结论，通过的判 pass，不达标的判 reject。`
			: undefined
	const retryNote = isRetry
		? `（第 ${attempt}/${maxAttempts} 次验收）`
		: undefined
	const promptText = [
		`请验收作品「${workTitle}」的主视觉与首章视觉定调候选资产${styleAsset ? `（${styleAsset.assetId}）` : ''}。候选图已附上，编号：${pendingCandidates.map((c) => c.candidateId).join('、')}。看图后直接调用 art_inspect 提交验收结论。${retryNote ?? ''}`,
		'这是交给创作者挑选画风的样张。只在画错人物、肢体或五官崩坏、出现文字水印、明显不合画风时退回；饰品、服装细节的颜色偏差写进 feedback 供创作者参考，仍判通过。',
		multiCandidateNote,
		await mainVisualBrief(ctx.project, { workId, volumeId }),
	]
		.filter(Boolean)
		.join('\n')
	const inspectResult = await ctx.runRoleTurn({
		project: ctx.project,
		runtime: ctx.runtime,
		workId,
		volumeId,
		session: supervisorSession,
		allowedTools: inspectTools,
		deliverWith: ['art_inspect'],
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
		if (
			versionId
				? !pendingCandidates.some(
						(candidate) => candidate.candidateId === versionId,
					)
				: verdict !== 'desensitize_proposal' || inspectResult.reused
		)
			continue
		return {
			supervisorSessionId: supervisorSession.sessionId,
			verdict,
			...(feedback ? { feedback } : {}),
			...(versionId ? { versionId } : {}),
		}
	}

	const feedback = extractTextFromAssistantMessage(
		inspectResult.lastAssistantMessage,
	).trim()
	return {
		supervisorSessionId: supervisorSession.sessionId,
		feedback: feedback || '主视觉未收到正式验收结论，请重新验收同一候选。',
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
