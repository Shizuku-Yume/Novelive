import { anchorDisplayLabel } from '../../../domain/assets'
import { defaultSessionTitle } from '../../../domain/session-title'
import { ROLE_TOOL_NAMES } from '../../roles'
import { evaluateChapterPlan, isStepEnabled } from '../plan'
import { canReusePipelineStep } from '../recovery'
import {
	checkStepGate,
	computeWorkflowStepHash,
	emitStepResult,
	findOrCreateAnchoredSession,
} from './helpers'
import type {
	StepExecutionContext,
	StepExecutionInput,
	StepExecutionResult,
	StepExecutor,
} from './types'

const directionTools = ROLE_TOOL_NAMES.director.filter(
	(name) => name !== 'crew_propose_downstream',
)

export const directStepExecutor: StepExecutor = {
	id: 'chapter_direct',

	matches(stepId: string): boolean {
		return stepId === 'chapter_direct'
	},

	async execute(
		ctx: StepExecutionContext,
		input: StepExecutionInput,
	): Promise<StepExecutionResult> {
		const { chapter, workId, signal } = input
		if (!chapter) {
			return { ran: false }
		}

		signal?.throwIfAborted()
		let chapterPlan = evaluateChapterPlan(ctx.project, workId, chapter)
		if (!isStepEnabled(chapterPlan, 'chapter_direct')) {
			return { ran: false }
		}

		const directorAnchorLabel = await anchorDisplayLabel(
			ctx.project,
			workId,
			'chapter',
			chapter.chapterId,
		)
		signal?.throwIfAborted()
		const directorSession = findOrCreateAnchoredSession(ctx.project, {
			workId,
			role: 'director',
			anchorKind: 'chapter',
			anchorId: chapter.chapterId,
			origin: 'pipeline',
			title: defaultSessionTitle('director', 'chapter', directorAnchorLabel),
		})
		const directHash = await computeWorkflowStepHash(ctx, {
			stepId: 'chapter_direct',
			workId,
			volumeId: chapter.volumeId,
			chapterId: chapter.chapterId,
			role: 'director',
			plan: chapterPlan,
		})
		signal?.throwIfAborted()

		const willReuse = canReusePipelineStep(
			ctx.project,
			directorSession,
			directHash,
		)
		if (!willReuse && chapter.status !== 'published') {
			ctx.project.store.updateChapterStatus(
				workId,
				chapter.chapterId,
				'directing',
			)
		}

		ctx.emit({
			type: 'step_started',
			workId,
			stepId: 'chapter_direct',
			role: 'director',
			sessionId: directorSession.sessionId,
			chapterId: chapter.chapterId,
			origin: directorSession.origin,
		})

		const directResult = await ctx.runRoleTurn({
			project: ctx.project,
			runtime: ctx.runtime,
			workId,
			volumeId: chapter.volumeId,
			session: directorSession,
			allowedTools: directionTools,
			prompt: {
				text: `请完成章节「${chapter.title}」（${chapter.chapterId}）的舞台分镜调度：先调用 script_read_chapter 与 assets_read 了解现有剧本与美术资源，再调用 art_direct 为各场景编排背景、立绘站位、表情切换与 CG 指令并登记待绘制的新资产。重排已有场景时用 replaceScene: true 一次提交完整指令，不要重复追加。`,
				displaySummary: `编排第 ${chapter.seq} 章「${chapter.title}」舞台分镜与图清单`,
			},
			chapterId: chapter.chapterId,
			inputHash: directHash,
			signal,
		})
		signal?.throwIfAborted()

		emitStepResult(
			ctx,
			workId,
			'chapter_direct',
			'director',
			directorSession.sessionId,
			chapter.chapterId,
			directResult.reused,
		)

		if (signal?.aborted) {
			return {
				haltOutcome: { status: 'paused', detail: '章节导演调度已中止。' },
				needsAttention: false,
				ran: true,
				session: directorSession,
			}
		}

		chapterPlan = evaluateChapterPlan(ctx.project, workId, chapter)
		const directGate = checkStepGate(
			ctx,
			workId,
			chapterPlan,
			'chapter_direct',
			`chapter_direct:${chapter.chapterId}`,
			chapter,
		)
		return {
			...(directGate ? { haltOutcome: directGate, needsAttention: false } : {}),
			ran: true,
			session: directorSession,
		}
	},
}
