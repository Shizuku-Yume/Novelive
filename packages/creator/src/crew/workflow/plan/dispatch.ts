import type { RoleModelBinding } from '../../../contract/settings'
import {
	type ChapterRecord,
	type DomainProject,
	DomainProjectError,
} from '../../../domain/project'
import { readChapterScripts } from '../../../domain/script'
import { contracts, stepKind } from '../../../domain/settings'
import { type EffectiveWorkflowPlan, evaluateWorkflowPlan } from '../plan'
import { isPlainRecord } from '../steps/helpers'
import type { StepRunRoleTurnInput } from '../steps/types'

// A volume-first run still has a write phase and a visual phase. Within either
// phase the current plan, not the executor registry, controls dispatch order.
export function phaseSteps(
	plan: EffectiveWorkflowPlan,
	phase: 'write' | 'visual',
) {
	const split = plan.steps.findIndex((s) => s.stepId === 'chapter_direct')
	return plan.steps.filter(
		(s, index) =>
			(s.options?.kind === 'custom_check' ||
				[
					'chapter_write',
					'chapter_review',
					'chapter_direct',
					'chapter_paint',
					'chapter_inspect',
				].includes(s.stepId)) &&
			(phase === 'write' ? index < split : index >= split),
	)
}
export async function requireInput(
	project: DomainProject,
	chapter: ChapterRecord,
	stepId: string,
) {
	if (stepId === 'chapter_review' || stepId === 'chapter_direct') {
		const { scenes } = await readChapterScripts(project, chapter)
		if (!scenes.length || scenes.some((s) => !s.parsed.length))
			throw new DomainProjectError(
				'invalid_document',
				'此步骤需要先交付有效的本章剧本。',
			)
	}
}

export function dispatchRole(input: StepRunRoleTurnInput) {
	const { project, workId, volumeId, chapterId, isPainterVariant, session } =
		input
	if (input.focus !== undefined && !input.stepId) return {}
	const stepId =
		input.stepId ??
		{
			producer: 'ch1_playtest',
			archivist: 'outline',
			writer: 'chapter_write',
			reviewer: 'chapter_review',
			director: 'chapter_direct',
			painter: chapterId ? 'chapter_paint' : 'first_chapter_visual',
			art_supervisor: 'chapter_inspect',
		}[session.role]
	const plan = evaluateWorkflowPlan(project, { workId, volumeId, chapterId })
	const step = plan.stepMap[stepId]
	const stepBinding = isPainterVariant
		? undefined
		: (step?.options?.modelBinding as RoleModelBinding | undefined)
	return { step, stepId, stepBinding: stepBinding ?? undefined }
}
export function requireCapability(
	step: EffectiveWorkflowPlan['steps'][number] | undefined,
	available: string[],
) {
	if (!step) return
	const kind = stepKind(step)
	const tools = contracts[kind].capabilities.filter((name) =>
		[
			'bible_write',
			'art_paint',
			'art_direct',
			'art_inspect',
			'review_submit',
		].includes(name),
	)
	const missing = tools.find((name) => !available.includes(name))
	if (missing && !['custom_check', 'chapter_write'].includes(kind))
		throw new DomainProjectError(
			'invalid_document',
			'该步骤无法交付：请在职务设置中启用 ' + missing + '。',
		)
}
export function verifyDirect(
	project: DomainProject,
	sessionId: string,
	chapterId: string,
	sinceSeq: number,
) {
	const receipt = project.store.listSessionEntries(sessionId).some((e) => {
		const m = e.content.message
		return (
			e.seq > sinceSeq &&
			e.kind === 'tool' &&
			isPlainRecord(m) &&
			m.role === 'toolResult' &&
			m.toolName === 'art_direct' &&
			m.isError !== true &&
			isPlainRecord(m.details) &&
			m.details.chapterId === chapterId &&
			!m.details.errorMessage &&
			Array.isArray(m.details.plannedAssetIds)
		)
	})
	if (!receipt) {
		project.store.setSessionInputHash(sessionId, null)
		throw new DomainProjectError(
			'invalid_document',
			'分镜导演没有提交本章演出和资产清单。',
		)
	}
}
