import { looksLikeScriptText } from '../../agent-runtime'
import type { SessionEntryDto, SessionSummaryDto } from '../../contract'
import { getRoleDefinition, roleDisplayName } from '../../crew'
import type {
	DomainProject,
	MessageFocus,
	SessionRecord,
} from '../../domain/project'
import { historicalSessionTitle } from '../../domain/session-title'
import {
	isChildSession,
	isManualSession,
	manualTurn,
	readAnchorRedirect,
	sessionExecution,
} from '../../domain/sessions'

export function sanitizeFocus(
	focus: MessageFocus | null,
): SessionEntryDto['focus'] {
	if (!focus) return null
	return {
		...(focus.objectRevision !== undefined
			? { objectRevision: focus.objectRevision }
			: {}),
		...(focus.contentRef ? { contentRef: focus.contentRef } : {}),
		...(focus.decisionRef ? { decisionRef: focus.decisionRef } : {}),
		kind: focus.kind,
		id: focus.id,
		...(focus.label !== undefined ? { label: focus.label } : {}),
		...(focus.chapterId !== undefined ? { chapterId: focus.chapterId } : {}),
		...(focus.sceneId !== undefined ? { sceneId: focus.sceneId } : {}),
		...(focus.sentenceId !== undefined ? { sentenceId: focus.sentenceId } : {}),
		...(focus.assetId !== undefined ? { assetId: focus.assetId } : {}),
		...(focus.field !== undefined ? { field: focus.field } : {}),
	}
}

export function sessionIdentity(
	project: DomainProject,
	session: SessionRecord,
	resolve: (value: string) => string,
	seq?: number,
) {
	const entry = project.store.sessions.getEntry(session.sessionId, seq)
	const execution = sessionExecution(project, session.sessionId)
	// 重试不一定追加新消息。会话摘要跟随执行，历史条目保留原归属。
	const current =
		seq === undefined &&
		(execution?.status === 'running' || execution?.status === 'interrupted')
	const turn = current
		? manualTurn(project, session.sessionId, execution.taskId)
		: undefined
	const focus = sanitizeFocus(entry?.focus ?? null)
	if (focus?.label) focus.label = resolve(focus.label)
	const ownExecution =
		current ||
		(execution?.status === 'running' &&
			!entry?.executionId &&
			entry?.kind !== 'sync')
	return {
		...(turn ? { manualTurn: true, authority: turn.current?.authority } : {}),
		origin: entry?.origin ?? session.origin,
		executorRole: entry?.executorRole ?? session.role,
		focus,
		taskId: ownExecution ? execution.taskId : entry?.taskId,
		executionId: ownExecution ? execution.executionId : entry?.executionId,
		effectiveAt: entry?.effectiveAt,
		entryId: entry?.entryId,
		tailEntryId: execution?.tailEntryId ?? undefined,
	}
}

export function sessionActivity(
	project: DomainProject,
	session: SessionRecord,
	resolve: (value: string) => string,
): SessionSummaryDto {
	const { entryId, ...identity } = sessionIdentity(project, session, resolve)
	const redirect = readAnchorRedirect(
		project,
		session.workId,
		session.anchorKind,
		session.anchorId,
	)
	const child = isChildSession(session.sessionId)
	const { title, role, anchorId } = session
	const displayTitle = resolve(
		!child &&
			!isManualSession(session.sessionId) &&
			(title === getRoleDefinition(role).title ||
				title === roleDisplayName(role) ||
				title === role ||
				title === `返工：${anchorId}`)
			? historicalSessionTitle(project, session, redirect?.oldLabel)
			: title,
	)
	const resolved = session.lastPreview
		? resolve(session.lastPreview)
		: undefined
	const preview =
		resolved && looksLikeScriptText(resolved)
			? '剧本草稿已提交，等待校验与落盘。'
			: resolved
	return {
		sessionId: session.sessionId,
		workId: session.workId,
		role: session.role,
		anchorKind: session.anchorKind,
		anchorId: session.anchorId,
		scopeRefs: session.scopeRefs,
		linkedSessionId: session.linkedSessionId,
		title: displayTitle,
		...(child ? { delegation: { summary: displayTitle } } : {}),
		status: session.status,
		steered: session.steered,
		lastEntryId: entryId,
		...(redirect ? { redirect } : {}),
		...(session.status === 'running' ? { currentAction: '处理中' } : {}),
		...(session.status === 'done' && preview ? { lastResult: preview } : {}),
		createdAt: session.createdAt,
		updatedAt: session.updatedAt,
		...identity,
	}
}
