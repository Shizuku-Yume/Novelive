import { chapterDisplayLabel } from '../../../domain/assets'
import { adaptationChapters } from '../../../domain/outline'
import type { ChapterRecord } from '../../../domain/project'
import {
	currentPublicationId,
	publishChapter,
} from '../../../domain/publication'
import { evaluateChapterPlan } from '../plan'
import { currentCompletion } from '../plan/review'
import { checkStepGate } from './helpers'
import type { StepExecutionContext, StepExecutor } from './types'

export async function isChapterAlreadyPublishedAndSettled(
	ctx: StepExecutionContext,
	workId: string,
	chapter: ChapterRecord,
) {
	const { project } = ctx
	if (!currentPublicationId(project, workId, chapter.chapterId)) return false
	const plan = evaluateChapterPlan(project, workId, chapter)
	if (
		plan.stepMap.chapter_publish?.pauseAfter &&
		!currentCompletion(project, workId, 'chapter_publish', chapter.chapterId)
	)
		return false
	if (
		plan.stepMap.ch1_playtest.enabled &&
		plan.stepMap.ch1_playtest.gate === 'manual' &&
		adaptationChapters(project, workId)[0]?.chapterId === chapter.chapterId
	)
		return currentCompletion(project, workId, 'ch1_playtest', chapter.chapterId)
	return true
}
export const publishStepExecutor: StepExecutor = {
	id: 'chapter_publish',
	matches: (stepId) => stepId === 'chapter_publish',
	async execute(ctx, input) {
		const { chapter, workId, signal } = input
		if (!chapter) return { ran: false }
		signal?.throwIfAborted()
		const { project } = ctx
		const result = await publishChapter(
			project,
			chapter,
			'production',
			chapter.revision,
			signal,
		)
		if (result.changed)
			ctx.emit({
				type: 'chapter_published',
				workId,
				chapterId: chapter.chapterId,
				seq: chapter.seq,
				publication: result.publication,
			})
		if (!currentPublicationId(project, workId, chapter.chapterId)) {
			if (
				project.store.getChapter(workId, chapter.chapterId)?.revision ===
				chapter.revision
			)
				project.store.updateChapterStatus(
					workId,
					chapter.chapterId,
					'needs_attention',
				)
			return {
				needsAttention: true,
				ran: true,
				...(!result.changed && result.problem
					? {
							detail: `${chapterDisplayLabel(project, workId, chapter.chapterId)}还不能发布，${result.problem}。`,
						}
					: {}),
			}
		}
		const plan = evaluateChapterPlan(project, workId, chapter)
		if (
			plan.stepMap.chapter_publish?.enabled &&
			plan.stepMap.chapter_publish.pauseAfter
		) {
			const haltOutcome = checkStepGate(
				ctx,
				workId,
				plan,
				'chapter_publish',
				`chapter_publish:${chapter.chapterId}`,
				chapter,
			)
			if (haltOutcome) return { haltOutcome, needsAttention: false, ran: true }
		}
		return { needsAttention: false, ran: true }
	},
}
