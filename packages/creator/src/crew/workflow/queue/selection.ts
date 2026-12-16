import type { ProductionDemand } from '../../../domain/execution'
import { intent } from '../../../domain/execution'
import { adaptationChapters, orderedChapters } from '../../../domain/outline'
import type { DomainProject } from '../../../domain/project'

import { evaluateChapterPlan, manualChecks } from '../plan'
import { currentCompletion } from '../plan/review'

export function selectableChapters(
	project: DomainProject,
	workId: string,
	task?: ProductionDemand,
) {
	const participating = adaptationChapters(project, workId)
	if (task?.kind === 'repair')
		return participating.filter((c) => c.chapterId === task.inputRef.chapterId)
	const first = participating[0]
	if (
		first &&
		manualChecks(evaluateChapterPlan(project, workId, first)).firstChapter &&
		!currentCompletion(project, workId, 'ch1_playtest', first.chapterId)
	)
		return [first]
	const chapters = orderedChapters(project, workId, participating)
	const target = intent(project, workId).resumeChapterId
	if (target)
		chapters.sort(
			(a, b) => Number(b.chapterId === target) - Number(a.chapterId === target),
		)
	return chapters
}
