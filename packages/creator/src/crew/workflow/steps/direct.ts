import { projectFiles } from '@novelive/format/model'
import { anchorDisplayLabel, chapterHeading } from '../../../domain/assets'
import type { ChapterRecord, DomainProject } from '../../../domain/project'
import { defaultSessionTitle } from '../../../domain/session-title'
import { effectiveWork, preferences } from '../../../domain/settings'
import { savePictureForecast } from '../../../domain/usage'
import { evaluateChapterPlan, isStepEnabled } from '../plan'
import { canReusePipelineStep } from '../recovery'
import { directBrief } from './brief'
import {
	checkStepGate,
	computeWorkflowStepHash,
	emitStepResult,
	findOrCreateAnchoredSession,
	isPlainRecord,
} from './helpers'
import type {
	StepExecutionContext,
	StepExecutionInput,
	StepExecutionResult,
	StepExecutor,
} from './types'

const densityGuide = {
	loose: '演出从简：表情只在情绪转折处换，不画新 CG。',
	standard:
		'演出适中：先用现有表情接住人物反应。只有立绘表现不了的关键画面才安排 CG。',
	aggressive:
		'演出饱满：突出对话双方的反应和动作转折，重要场面可用 CG，给安静的段落留白。',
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
	const progress = project.store.findSessionByAnchor(
		workId,
		'writer',
		'chapter',
		chapterId,
	)?.progress
	const output = progress?.validatedOutputRef
	const notes = progress?.stageNotes
	const current =
		Array.isArray(notes) &&
		notes.length > 0 &&
		isPlainRecord(output) &&
		output.chapterId === chapterId &&
		output.revision === project.store.getChapter(workId, chapterId)?.revision
	return [
		request
			? `创作者要求重排章节「${title}」（${chapterId}）的演出：${request}\n只改指定部分，不重审无关旧镜头。未改场次只交 sceneId 和 directives: []。只改声音时另填指定声路，不替换画面、不登记新图。重排画面的场次用 replaceScene: true 交完整调度，按新画面重交本场全部审稿回应 decisions、画外声明 offscreen 和事件去向 aftermath，仍适用的旧交接也要列出。`
			: `请完成章节「${title}」（${chapterId}）的舞台分镜调度。保留已有调度，只补缺少的演出与素材，不整场替换。逐句核对具名说话人和明确登场者：本人当句可见，或按句标 offscreen。登场者不提前入画。每次切入事件 CG 或关键姿势都在切入场交 aftermath。运镜只可用 performances 的 focus 推近已画好的反应，下一句恢复。`,
		'剧本、角色造型、地点和已有素材都附在下面。直接调用一次 art_direct，在 scenes 里按顺序交齐全部场次，不重复读取清单和剧本。资料缺失、确需核对实图或局部改图选区时才按需查阅。沿用原舞台也交 directives: []。补交只交失败、遗漏或明确重开的场次；已交场次等整章复查或创作者要求修改时再动。不另发总结。',
		densityGuide[density],
		current &&
			`### 编剧留给导演的提示（原文段号，仅供参考，以现稿和创作者要求为准）\n${notes.join('\n')}`,
		await directBrief(project, { workId, volumeId, chapterId }, !request),
	]
		.filter(Boolean)
		.join('\n\n')
}

const directionTools = [
	'art_direct',
	'script_read_chapter',
	'script_read_context',
	'script_search',
	'bible_read',
	'bible_search',
	'assets_read',
	'craft_read',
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
			stepId: 'chapter_direct',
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

		await savePictureForecast(
			ctx.project,
			workId,
			'direction',
			chapter.chapterId,
			signal,
		)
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
