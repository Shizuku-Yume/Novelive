import { randomUUID } from 'node:crypto'
import { sanitizeUserFacingError } from '../../../agent-runtime'
import type { BoardStep } from '../../../contract/board'
import { adaptationChapters } from '../../../domain/outline'
import { type CrewRole, DomainProjectError } from '../../../domain/project'
import { currentPublicationId } from '../../../domain/publication'
import { detached, freezeChain } from '../../../domain/script'
import { usageStep } from '../../../domain/usage'
import { evaluateWorkflowPlan } from '../plan'
import { requireInput } from '../plan/dispatch'
import type {
	StepExecutionContext,
	StepExecutionInput,
	StepExecutor,
} from '../steps/types'

export async function executeProjected(
	ctx: StepExecutionContext,
	executor: StepExecutor,
	input: StepExecutionInput,
) {
	const { project } = ctx
	const { workId, stepId } = input
	const chapterId = input.chapter?.chapterId
	if (
		stepId === 'ch1_playtest' &&
		(!chapterId ||
			adaptationChapters(project, workId)[0]?.chapterId !== chapterId ||
			!currentPublicationId(project, workId, chapterId))
	)
		return { ran: false }
	const scopeId = chapterId ?? workId
	const work = project.store.getWork(workId)
	if (!work) throw new DomainProjectError('not_found', '未找到正在制作的作品。')
	if (chapterId !== undefined) {
		const chapter = project.store.getChapter(workId, chapterId)
		if (!chapter)
			throw new DomainProjectError(
				'conflict',
				stepId === 'chapter_publish'
					? '发布前章节已移除。'
					: '制作期间章节已移除。',
			)
		input = { ...input, chapter, volumeId: chapter.volumeId }
	}
	const { chapter, volumeId } = input
	const revision = chapter?.revision ?? work.revision
	const settingsRevision = work.revision
	const plan = evaluateWorkflowPlan(project, {
		workId,
		volumeId,
		chapterId: chapter?.chapterId,
		chapterSeq: chapter?.seq,
	})
	const step = plan.stepMap[stepId]
	const executionId = ctx.executionId ?? randomUUID()
	let sessionId: string | undefined
	let role: CrewRole = step?.role ?? 'producer'
	function save(status: BoardStep['status'], output?: string) {
		project.database
			.prepare(`INSERT INTO workflow_step_state(work_id,scope_id,step_id,execution_id,plan_revision,settings_revision,input_revision,status,role,session_id,action,output_ref,updated_at)
 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(work_id,scope_id,step_id) DO UPDATE SET
 execution_id=excluded.execution_id,plan_revision=excluded.plan_revision,settings_revision=excluded.settings_revision,input_revision=excluded.input_revision,
 status=excluded.status,role=excluded.role,session_id=excluded.session_id,action=excluded.action,output_ref=excluded.output_ref,resume_ref=NULL,updated_at=excluded.updated_at`)
			.run(
				workId,
				scopeId,
				stepId,
				executionId,
				plan.planRevision,
				settingsRevision,
				revision,
				status,
				role,
				sessionId ?? null,
				step?.label ?? (stepId === 'chapter_publish' ? '发布本章' : null),
				output ?? null,
				Date.now(),
			)
	}
	const enabled = step?.enabled !== false
	if (
		chapter &&
		enabled &&
		(stepId === 'chapter_direct' || stepId === 'chapter_paint')
	)
		await freezeChain(project, chapter)
	if (
		chapter &&
		(stepId === 'chapter_publish' || stepId === 'ch1_playtest') &&
		detached(project, chapter)
	) {
		save('completed', '本次沿用原章输入，不替换新版发布。')
		return { ran: false }
	}
	save(enabled ? 'running' : 'disabled')
	try {
		if (enabled && chapter) await requireInput(project, chapter, stepId)
		const result = await usageStep.run(
			{
				stepId,
				customLabel:
					step?.options?.kind === 'custom_check'
						? String(step.options.requirement)
						: null,
			},
			() =>
				executor.execute(
					{
						...ctx,
						emit(event) {
							if (
								event.type === 'asset_attempt' &&
								event.status === 'painting'
							) {
								sessionId = event.sessionId
								role = 'painter'
								save('running')
							}
							if (event.type === 'step_started') {
								sessionId = event.sessionId
								role = event.role
								save('running')
							}
							ctx.emit(event)
						},
					},
					input,
				),
		)
		const stop = result.haltOutcome?.status
		const status = !enabled
			? 'disabled'
			: stop === 'paused'
				? 'interrupted'
				: stop === 'needs_attention'
					? 'failed'
					: stop
						? 'waiting'
						: result.needsAttention &&
								(stepId === 'chapter_paint' || stepId === 'chapter_publish')
							? 'failed'
							: 'completed'
		sessionId = result.session?.sessionId ?? sessionId
		save(status, result.haltOutcome?.detail ?? result.detail)
		return result
	} catch (error) {
		save(
			input.signal?.aborted ? 'interrupted' : 'failed',
			input.signal?.aborted
				? undefined
				: sanitizeUserFacingError(error, '制作步骤执行失败。'),
		)
		throw error
	}
}
