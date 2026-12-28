import { persistUiCard, sanitizeCardText } from '../../agent-runtime'
import type { ResolutionInput } from '../../contract/decisions'
import {
	actionKindDisplayLabel,
	type DomainProject,
	type ProposalRecord,
} from '../../domain'
import { payloadFor, type QueueEffect } from '../../domain/decisions'
import type { CrewHandlerContext } from './types'

// 此处只记录原提案的卡片和需停止的旧会话，不允许从卡片另行提交。
export function recordProposal(
	project: DomainProject,
	p: ProposalRecord,
	input: ResolutionInput,
	effect: QueueEffect,
) {
	const { workId, sessionId, proposalId } = p
	const approve = input.decision === 'approve'
	if (approve && p.actionKind === 'downstream_chapter_rework') {
		const sessions = payloadFor(p).activeSessionIds
		const ids = new Set<string>()
		if (Array.isArray(sessions))
			for (const id of sessions)
				if (
					typeof id === 'string' &&
					project.store.getSession(id)?.workId === workId
				)
					ids.add(id)

		effect.abortSessionIds = [...ids]
	}
	const label =
		typeof p.summary.title === 'string'
			? p.summary.title
			: actionKindDisplayLabel(p.actionKind)
	const summary = approve
		? '已确认并记录本次决定。'
		: (input.reason ??
			(input.decision === 'reject' ? '已拒绝这份提案。' : '已退回本次成果。'))
	persistUiCard(
		project,
		sessionId,
		{
			kind: 'proposal',
			status: approve ? 'approved' : 'rejected',
			cardId: proposalId,
			title: sanitizeCardText(label),
			summary: sanitizeCardText(summary),
		},
		{ actor: 'user' },
	)
	const reason = input.reason?.trim()
	const rejection =
		input.decision === 'reject' && reason
			? `提案「${label}」被拒绝：${reason}`
			: undefined
	if ((approve && !input.sourceEntryId) || rejection)
		project.store.appendSessionEntry({
			sessionId,
			kind: 'message',
			actor: 'user',
			origin: 'pipeline',
			content: {
				format: 'pi-message-v1',
				...(p.actionKind === 'rules.write'
					? { ruleDecisionId: proposalId }
					: {}),
				// 同意已写在原卡片上，这条只告诉模型。
				...(rejection ? { displaySummary: rejection } : { silent: true }),
				message: {
					role: 'user',
					timestamp: Date.now(),
					content: [
						{
							type: 'text',
							text:
								rejection ??
								'[创作者已确认执行「' +
									sanitizeCardText(label) +
									'」]\n' +
									summary,
						},
					],
				},
			},
		})
	if (
		project.store.getSession(sessionId)?.status === 'waiting_confirm' &&
		!project.store
			.listProposals(workId, { sessionId, status: 'pending' })
			.some((proposal) => proposal.actionKind !== 'rules.write')
	)
		project.store.updateSessionStatus(sessionId, 'idle')
}
export function applySessionEffects(
	ctx: CrewHandlerContext,
	project: DomainProject,
	workId: string,
	effect: QueueEffect,
) {
	const runtime = ctx.getRoleRuntime(workId, project)
	for (const id of effect.abortSessionIds ?? []) {
		const session = project.store.getSession(id)
		if (session?.workId !== workId || session.status !== 'running') continue
		ctx.activeSessionTurns.get(id)?.abort()
		if (!runtime.abort(id)) project.store.updateSessionStatus(id, 'interrupted')
	}
}
export function publishProposal(
	ctx: CrewHandlerContext,
	project: DomainProject,
	p: ProposalRecord,
) {
	const { workId, sessionId } = p
	ctx.getRoleRuntime(workId, project).publishWorkRoleSummary(workId)
	if (ctx.subscribedSessions.has(sessionId)) {
		const session = project.store.getSession(sessionId)
		ctx.streamBus.publishSessionDelta({
			sessionId,
			workId,
			role: session?.role ?? 'producer',
			done: session?.status !== 'running',
			updatedAt: Date.now(),
		})
		ctx.streamBus.flushNow()
	}
}
