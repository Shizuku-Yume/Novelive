import { isDeepStrictEqual } from 'node:util'
import type { DraftContent } from '../../contract/drafts'
import { ExecutionStore } from '../execution'
import { type DomainProject, DomainProjectError } from '../project'
import { readAnchorRedirect, successorChapterId } from './anchors'

// 普通关联讨论也有 linkedSessionId；仅委派专用的会话命名空间不可续写。
export function isChildSession(sessionId: string) {
	return sessionId.startsWith('child:')
}

export function isManualSession(sessionId: string) {
	return sessionId.startsWith('manual:')
}

export function assertParentSession(sessionId: string) {
	if (isChildSession(sessionId))
		throw new DomainProjectError('conflict', '子助手会话只读。请在原会话继续。')
}

export function requireSession(
	project: DomainProject,
	workId: string,
	sessionId: string,
) {
	const session = project.store.getSession(sessionId)
	if (!session || session.workId !== workId)
		throw new DomainProjectError(
			'not_found',
			'找不到指定作品的会话。',
			sessionId,
		)
	if (session.anchorKind === 'chapter') {
		const redirect = readAnchorRedirect(
			project,
			workId,
			'chapter',
			session.anchorId,
		)
		if (redirect)
			return {
				...session,
				anchorId: successorChapterId(project, workId, redirect.successorIds),
			}
	}
	return session
}

export function validateContext(
	project: DomainProject,
	workId: string,
	sessionId: string,
	content: DraftContent,
) {
	const { focus, decisionRef, page, replyToEntryId } = content
	if (
		(decisionRef && decisionRef.workId !== workId) ||
		(focus?.decisionRef && focus.decisionRef.workId !== workId) ||
		(page && page.workId !== workId)
	)
		throw new DomainProjectError('conflict', '消息定位与会话所属作品不同。')
	if (
		decisionRef &&
		focus?.decisionRef &&
		!isDeepStrictEqual(decisionRef, focus.decisionRef)
	)
		throw new DomainProjectError('conflict', '消息和定位指向不同决定。')
	if (
		replyToEntryId &&
		!project.database
			.prepare('SELECT 1 FROM session_entry WHERE entry_id=? AND session_id=?')
			.get(replyToEntryId, sessionId)
	)
		throw new DomainProjectError('not_found', '原消息不属于当前会话。')
}

export function hasMessage(content: DraftContent) {
	return Boolean(
		content.text?.trim() ||
			content.attachmentPaths?.length ||
			content.citations?.length,
	)
}

export function sessionExecution(project: DomainProject, sessionId: string) {
	const row = project.database
		.prepare(`SELECT execution_id FROM task_execution e
		WHERE session_id=? AND (EXISTS (SELECT 1 FROM model_request r WHERE r.execution_id=e.execution_id AND r.target_id=e.session_id)
		 OR EXISTS (SELECT 1 FROM session_entry m WHERE m.session_id=e.session_id AND m.entry_id=e.task_id))
		ORDER BY rowid DESC LIMIT 1`)
		.get(sessionId)
	return row
		? new ExecutionStore(project).get(String(row.execution_id))
		: undefined
}

export function retryableTail(
	project: DomainProject,
	input: {
		workId: string
		sessionId: string
		tailEntryId: string
		interruptedExecutionId?: string
	},
) {
	assertParentSession(input.sessionId)
	const session = requireSession(project, input.workId, input.sessionId)
	const execution = sessionExecution(project, input.sessionId)
	if (
		!execution ||
		project.database
			.prepare(`SELECT 1 FROM task_execution WHERE execution_id=? AND
			(task_kind IS NOT NULL OR json_extract(input_ref,'$.productionExecutionId') IS NOT NULL)`)
			.get(execution.executionId) ||
		(session.status !== 'interrupted' && session.status !== 'error') ||
		execution.status !== 'interrupted' ||
		!execution.tailEntryId ||
		execution.tailEntryId !== input.tailEntryId ||
		(input.interruptedExecutionId &&
			input.interruptedExecutionId !== execution.executionId)
	)
		throw new DomainProjectError(
			'conflict',
			'只可重试此会话当前中断或失败的尾轮。',
		)
	const newer = project.database
		.prepare(`SELECT 1 FROM session_entry WHERE session_id=? AND actor='user' AND kind='message'
		AND NOT (origin IS 'pipeline' AND json_extract(content_json,'$.ruleDecisionId') IS NOT NULL)
		AND seq>(SELECT seq FROM session_entry WHERE entry_id=?) AND (task_id IS NULL OR task_id<>?) LIMIT 1`)
		.get(input.sessionId, execution.tailEntryId, execution.taskId)
	if (newer)
		throw new DomainProjectError(
			'conflict',
			'已有后续发言，不能重试较早的轮次。',
		)
	const receipt = project.database
		.prepare(
			`SELECT state,result_ref,retry_approved_at FROM model_request WHERE execution_id=? AND target_id=? ORDER BY rowid DESC LIMIT 1`,
		)
		.get(execution.executionId, input.sessionId)
	if (
		receipt &&
		receipt.state !== 'rejected' &&
		!(
			receipt.state === 'unknown' &&
			(receipt.retry_approved_at != null ||
				input.interruptedExecutionId === execution.executionId)
		) &&
		!(
			receipt.state === 'delivered' &&
			execution.resultRef &&
			receipt.result_ref === execution.resultRef
		)
	)
		throw new DomainProjectError(
			'conflict',
			'上一次请求还没有结果，请先继续制作。',
		)
	return execution
}
