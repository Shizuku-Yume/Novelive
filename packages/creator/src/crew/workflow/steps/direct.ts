import { projectFiles } from '@novelive/format/model'
import { anchorDisplayLabel, chapterHeading } from '../../../domain/assets'
import type { ChapterRecord, DomainProject } from '../../../domain/project'
import { defaultSessionTitle } from '../../../domain/session-title'
import { effectiveWork, preferences } from '../../../domain/settings'
import { evaluateChapterPlan, isStepEnabled } from '../plan'
import { canReusePipelineStep } from '../recovery'
import { directBrief } from './brief'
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

const densityGuide = {
	loose: '演出从简：表情只在情绪转折处换，不画新 CG。',
	standard: '演出适中：在场的主要角色每场换两三次表情，全章一张 CG 左右。',
	aggressive: '演出饱满：表情每隔几句就跟着情绪换，全章两到三张 CG。',
}

/** 首次编排与返工重排用同一份资料，返工时再附上创作者的要求。 */
export async function directPrompt(
	project: DomainProject,
	{ workId, volumeId, chapterId, title }: ChapterRecord,
	request?: string,
) {
	const work = await project.readOptional(projectFiles.work(volumeId, workId))
	const density = work
		? effectiveWork(work, preferences(project, workId)).settings.stagingDensity
		: 'standard'
	return [
		request
			? `创作者要求重排章节「${title}」（${chapterId}）的演出：${request}\n台词不动。剧本、角色造型、地点和已有素材都附在下面，直接调用一次 art_direct，在 scenes 里交齐全部场次，每场 replaceScene: true 并给出完整指令；缺的背景、造型和表情登记成新素材。`
			: `请完成章节「${title}」（${chapterId}）的舞台分镜调度。剧本、角色造型、地点和已有素材都附在下面，直接调用一次 art_direct，在 scenes 里交齐全部场次，编排背景、立绘站位、表情切换与 CG，并登记要新画的素材。已有调度的场次用 replaceScene: true 给出完整指令。`,
		`全部提交后用一两句话说明本章的演出重点即可。\n${densityGuide[density]}`,
		await directBrief(project, { workId, volumeId, chapterId }),
	].join('\n\n')
}

const directionTools = [
	'art_direct',
	'script_read_chapter',
	'script_read_context',
	'script_search',
	'bible_read',
	'bible_search',
	'assets_read',
	'rules_list',
] as const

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
				text: await directPrompt(ctx.project, chapter),
				displaySummary: `编排${chapterHeading(chapter)}舞台分镜与图清单`,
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
