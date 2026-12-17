import { sanitizeCardText } from '../../agent-runtime'
import type { SessionEntryDto } from '../../contract/sessions'
import type { ProductionDemand } from '../../domain/execution'
import {
	type DomainProject,
	DomainProjectError,
	type SessionRecord,
} from '../../domain/project'
import type { StepRunRoleTurnInput } from './steps/types'

type Handoff = NonNullable<SessionEntryDto['handoff']>

function endpoint({ role, sessionId }: SessionRecord) {
	return { role, sessionId }
}

// Only for an actual start; proposals and reports use their existing sync receipts.
// Both timelines are updated together. No Pi message is appended.
export function recordHandoff(
	project: DomainProject,
	fromSessionId: string,
	toSessionId: string,
	kind: 'dispatch' | 'workflow',
	summary: string,
) {
	const from = project.store.getSession(fromSessionId)
	const to = project.store.getSession(toSessionId)
	if (
		!from ||
		!to ||
		from.workId !== to.workId ||
		fromSessionId === toSessionId
	)
		throw new DomainProjectError(
			'invalid_document',
			'交接双方必须是本作的两个不同会话。',
		)
	const text = summary.trim()
	if (!text || sanitizeCardText(text) !== text)
		throw new DomainProjectError(
			'invalid_document',
			'请填写创作者可读的任务概要。',
		)
	const handoff: Handoff = {
		kind,
		from: endpoint(from),
		to: endpoint(to),
		summary: text,
	}
	return project.store.runInTransaction(() =>
		[from, to].map((session) => {
			const entry = project.store.appendSessionEntry({
				sessionId: session.sessionId,
				sourceSessionId: toSessionId,
				actor: from.role,
				executorRole: to.role,
				kind: 'sync',
				content: { kind: 'crew_handoff', summary: text, handoff },
			})
			return {
				workId: session.workId,
				...endpoint(session),
				entrySeq: entry.seq,
				updatedAt: entry.createdAt,
			}
		}),
	)
}

export function childHandoff(
	project: DomainProject,
	runtime: StepRunRoleTurnInput['runtime'],
	parentId: string,
) {
	return (childId: string, summary: string) => {
		for (const delta of recordHandoff(
			project,
			parentId,
			childId,
			'dispatch',
			summary,
		))
			runtime.streamBus.publishSessionDelta(delta)
	}
}

// A batch is not evidence of delegation by itself. Only the actual, running
// target of a resolved model proposal carries the initiating session.
function dispatchSource(p: DomainProject, d: ProductionDemand) {
	const row = p.database
		.prepare(`SELECT json_extract(q.summary_json,'$.payload.sourceSessionId') AS sender,
 json_extract(q.summary_json,'$.summary') AS reason
 FROM rework_target t JOIN rework_batch b ON b.batch_id=t.batch_id AND b.work_id=t.work_id
 JOIN proposal q ON q.proposal_id=b.proposal_id AND q.work_id=b.work_id
 WHERE t.work_id=? AND t.task_id=? AND t.execution_id=? AND t.status='running'
 AND q.status IN ('approved','executed')`)
		.get(d.workId, d.taskId, d.executionId)
	if (typeof row?.sender === 'string' && typeof row.reason === 'string')
		return { from: row.sender, summary: row.reason }
}

// Scoped to one scheduler run. Keep chapter chains separate even when the plan
// writes a whole volume before painting. Parallel asset turns have their own
// explicit painter -> supervisor pair and must never become one another's source.
export function workflowHandoffs(
	project: DomainProject,
	task?: ProductionDemand,
) {
	const chapterHeads = new Map<string, SessionRecord>()
	let dispatched = false
	return ({
		session,
		chapterId,
		prompt,
		runtime,
		handoffFrom,
	}: StepRunRoleTurnInput) => {
		const previous = chapterId && chapterHeads.get(chapterId)
		let from = handoffFrom
		let kind: 'dispatch' | 'workflow' = 'workflow'
		let summary = typeof prompt === 'string' ? undefined : prompt.displaySummary
		if (task?.kind === 'batch' && !dispatched) {
			const source = dispatchSource(project, task)
			dispatched = true
			if (source) {
				from = source.from
				summary = source.summary
				kind = 'dispatch'
			}
		}
		if (
			previous &&
			!from &&
			((session.role === 'writer' && previous.role === 'reviewer') ||
				(session.role === 'director' &&
					(previous.role === 'writer' || previous.role === 'reviewer')) ||
				(session.role === 'painter' && previous.role === 'director'))
		)
			from = previous.sessionId
		if (
			chapterId &&
			(session.role === 'writer' ||
				session.role === 'reviewer' ||
				session.role === 'director')
		)
			chapterHeads.set(chapterId, session)
		if (!from || from === session.sessionId || !summary) return
		for (const delta of recordHandoff(
			project,
			from,
			session.sessionId,
			kind,
			summary,
		)) {
			runtime.streamBus.publishSessionDelta(delta)
		}
	}
}
