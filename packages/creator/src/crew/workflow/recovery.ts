import {
	AgentRuntimeError,
	type RecoveredSessionInfo,
	type RoleSessionRuntime,
	sanitizeUserFacingError,
} from '../../agent-runtime'
import type { DomainProject, SessionRecord } from '../../domain/project'
import type { ProductionSlotQueue, WorkRunOutcome } from './queue'
import type { SchedulerEvent } from './steps/types'

export function isAbortError(error: unknown, signal?: AbortSignal): boolean {
	return Boolean(
		signal?.aborted ||
			(error instanceof AgentRuntimeError && error.code === 'aborted'),
	)
}

export function createAbortedRuntimeError(): AgentRuntimeError {
	return new AgentRuntimeError({
		code: 'aborted',
		title: '会话已取消',
		message: '操作已中止。',
		suggestion: '如需继续，请重新发起执行。',
		actions: ['retry'],
		retryable: true,
	})
}

export function canReusePipelineStep(
	project: DomainProject,
	session: SessionRecord,
	inputHash: string,
): boolean {
	return (
		session.origin === 'pipeline' &&
		project.store.canReuseSessionStep(session.sessionId, inputHash)
	)
}

export async function recoverWorkflowSessionsOnStartup(input: {
	project: DomainProject
	getRuntime: (workId?: string) => RoleSessionRuntime
	workId?: string
}): Promise<RecoveredSessionInfo[]> {
	if (input.workId !== undefined) {
		return input.getRuntime(input.workId).recoverOnStartup(input.workId)
	}
	const works = input.project.store.listWorks()
	const recovered: RecoveredSessionInfo[] = []
	for (const work of works) {
		const items = await input
			.getRuntime(work.workId)
			.recoverOnStartup(work.workId)
		recovered.push(...items)
	}
	return recovered
}

export async function stopWorkExecution(input: {
	project: DomainProject
	runtime: RoleSessionRuntime
	queue: ProductionSlotQueue
	workId: string
	reason?: string
	emit: (event: SchedulerEvent) => void
}): Promise<boolean> {
	const { project, runtime, queue, workId, reason, emit } = input
	runtime.abortWork(workId)
	const stopped = await queue.hardStop(workId, reason)
	if (project.store.getWork(workId)) {
		project.store.updateWorkStatus(workId, 'paused')
	}
	emit({ type: 'work_stopped', workId, reason })
	return stopped
}

export function handleWorkRunFailure(input: {
	project: DomainProject
	workId: string
	error: unknown
	signal?: AbortSignal
	emit: (event: SchedulerEvent) => void
}): WorkRunOutcome {
	const { project, workId, error, signal, emit } = input
	if (isAbortError(error, signal)) {
		return { status: 'paused', detail: '制作流程已中止。' }
	}
	const detail = sanitizeUserFacingError(
		error,
		'制作流程执行过程中发生异常，请核对作品状态后重试。',
	)
	if (project.store.getWork(workId)) {
		project.store.updateWorkStatus(workId, 'needs_attention')
	}
	emit({ type: 'work_needs_attention', workId, detail })
	return { status: 'needs_attention', detail }
}
