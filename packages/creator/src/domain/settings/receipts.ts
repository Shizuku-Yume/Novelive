import type { DomainProject, WorkflowStep } from '../project'

/** Not a second state machine. The signed result travels with the session
 * that produced it; the projection is still updated by executeProjected. */
export interface CheckReceipt {
	stepId: string
	chapterId: string
	revision: number
	requirement: string
	inputHash: string
	inputs: string[]
	verdict: 'pass' | 'revise' | 'missing'
	summary: string
}
export function latestCheck(
	project: DomainProject,
	workId: string,
	chapterId: string,
	step: WorkflowStep,
): CheckReceipt | undefined {
	const row = project.database
		.prepare(`SELECT e.content_json FROM session_entry e
 JOIN session s ON e.session_id=s.session_id
 WHERE s.work_id=? AND s.role=? AND e.kind='sync'
 AND json_extract(e.content_json,'$.check.stepId')=?
 AND json_extract(e.content_json,'$.check.chapterId')=?
 ORDER BY e.created_at DESC,e.rowid DESC LIMIT 1`)
		.get(workId, step.role, step.stepId, chapterId)
	if (!row) return
	const receipt: CheckReceipt = JSON.parse(String(row.content_json)).check
	if (
		receipt.requirement !== step.options?.requirement ||
		receipt.revision !== project.store.getChapter(workId, chapterId)?.revision
	)
		return
	return receipt
}
