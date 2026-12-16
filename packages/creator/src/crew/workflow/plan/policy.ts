import { createHash } from 'node:crypto'
import type { WorkflowStep } from '../../../domain/project'

export const revisionOf = (input: unknown) =>
	createHash('sha256').update(JSON.stringify(input)).digest('hex')
export function manualChecks(plan: { stepMap: Record<string, WorkflowStep> }) {
	const outline = plan.stepMap.outline
	const visual = plan.stepMap.first_chapter_visual
	const playtest = plan.stepMap.ch1_playtest
	return {
		outline: outline.enabled && outline.gate === 'manual',
		illustrations:
			outline.enabled &&
			Boolean(
				outline.options?.confirmIllustrations ?? outline.gate === 'manual',
			),
		style: visual.enabled && visual.gate === 'manual',
		characters:
			visual.enabled &&
			Boolean(visual.options?.confirmCharacters ?? visual.gate === 'manual'),
		firstChapter: playtest.enabled && playtest.gate === 'manual',
	}
}
