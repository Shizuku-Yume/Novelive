import { isDeepStrictEqual } from 'node:util'
import type { ResolutionInput } from '../../contract/decisions'
import type { DecisionRef } from '../../contract/refs'
import { getAssetCandidate } from '../assets'
import { type Gate, gateParts, readGate } from '../gates'
import { illustrationSources } from '../illustrations'
import { decisionRefFor, readItem } from '../items'
import { outlineRevision, validateBases } from '../outline'
import {
	type DomainProject,
	DomainProjectError,
	type ProposalRecord,
} from '../project'
import { currentPublicationId } from '../publication'
import { readBatch, stillCurrent } from '../rework'
import type { RuleChange } from './types'

export function conflict(
	message = '这份提案已变化，请回到当前成果再决定。',
): never {
	throw new DomainProjectError('conflict', message)
}
export function proposalFor(
	project: DomainProject,
	workId: string,
	proposalId: string,
) {
	const p = project.store.getProposal(proposalId)
	if (!p || p.workId !== workId)
		throw new DomainProjectError('not_found', '找不到本作品的提案。')
	return p
}
export function payloadFor(proposal: ProposalRecord) {
	const value = proposal.summary.payload
	return value && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {}
}
export function checkBinding(input: ResolutionInput, ref: DecisionRef) {
	if (
		ref.workId !== input.workId ||
		ref.proposalId !== input.proposalId ||
		ref.itemId !== input.itemId ||
		ref.gateId !== input.gateId ||
		ref.partId !== input.partId ||
		ref.resultRevision !== input.expectedRevision ||
		!isDeepStrictEqual(ref.target, input.target)
	)
		conflict()
}

export function validateDecision(
	project: DomainProject,
	input: ResolutionInput,
	isCurrent: (gate: Gate) => boolean,
	claimed = false,
) {
	const { workId, proposalId, selection, decision } = input
	const proposal = proposalFor(project, workId, proposalId)
	const ref = decisionRefFor(project, workId, proposalId) ?? conflict()
	checkBinding(input, ref)
	const kind = ref.decisionKind
	const payload = payloadFor(proposal)
	if (!ref.allowedActions.includes(decision)) conflict('此提案不支持该决定。')
	if (
		!claimed &&
		(proposal.status !== 'pending' ||
			readItem(project, workId, ref.itemId).status !== 'open')
	)
		conflict()
	if (kind === 'rules.write') {
		if (selection || input.sourceEntryId || proposal.targetKind !== 'rule')
			conflict('请在规则建议卡上直接决定。')
		// 旧建议仍可拒绝。批准只使用制卡时保存的内容，不接受调用方替换。
		if (decision === 'reject') return ref
		const { before, after, requestedByRole, action } = payload as RuleChange
		const session = project.store.getSession(proposal.sessionId)
		const role = after?.role ?? before?.role
		if (
			session?.workId !== workId ||
			session.role !== requestedByRole ||
			(requestedByRole !== 'producer' && role !== requestedByRole) ||
			(before && before.role !== role) ||
			(action === 'add') !== (before === null) ||
			(action === 'remove') !== (after === null)
		)
			conflict()
		const current =
			project.store
				.listRoleRules(workId)
				.find((r) => r.ruleId === proposal.targetId) ?? null
		if (
			!isDeepStrictEqual(current, before) ||
			(after?.scopeChapterId &&
				!project.store.getChapter(workId, after.scopeChapterId))
		)
			conflict('规则或适用章节已变化，请核对当前规则后重新提出建议。')
		return ref
	}
	const gate = ref.gateId ? readGate(project, workId, ref.gateId) : undefined
	const part = gate
		? gateParts(project, gate).find((p) => p.partId === ref.partId)
		: undefined
	if (gate) {
		if (
			!part ||
			part.proposalId !== proposalId ||
			part.status !== 'ready' ||
			part.resultRevision !== ref.resultRevision ||
			!isDeepStrictEqual(part.target, ref.target) ||
			gate.status !== 'waiting' ||
			!isCurrent(gate)
		)
			conflict()
	} else {
		const { targetId: id, targetKind } = proposal
		const revision =
			kind === 'outline'
				? outlineRevision(project, workId)
				: targetKind === 'asset'
					? (project.store.getAsset(workId, id)?.revision ??
						(kind === 'change_visual' ? 0 : undefined))
					: targetKind === 'chapter'
						? project.store.getChapter(workId, id)?.revision
						: targetKind === 'work' && id === workId
							? project.store.getWork(id)?.revision
							: undefined
		if (revision !== ref.target.revision) conflict()
	}
	if (decision !== 'approve') {
		if (
			selection ||
			(decision === 'return' &&
				part?.kind !== 'review_verdict' &&
				!input.reason?.trim())
		)
			conflict('退回时请填写具体意见，不要附带批准选项。')
		return ref
	}
	if (kind === 'outline') {
		if (!selection || !('baseRevisions' in selection))
			conflict('请带上目录基版。')
		validateBases(project, workId, selection)
	} else if (kind === 'screen_illustrations') {
		if (!selection || !('illustrations' in selection))
			conflict('请提交本次完整的插图取舍。')
		const rows = illustrationSources(project, workId)
		const ids = new Set(selection.illustrations.map((c) => c.illustrationId))
		if (
			ids.size !== selection.illustrations.length ||
			rows.length !== ids.size ||
			rows.some((i) => !ids.has(i.illustrationId))
		)
			conflict('请核对本次全部原图。')
	} else if (['choose_style', 'choose_outfit', 'choose_asset'].includes(kind)) {
		if (
			!selection ||
			!('candidateId' in selection) ||
			selection.assetId !== ref.target.id ||
			!ref.orderedCandidateIds?.includes(selection.candidateId)
		)
			conflict('请选择本次候选中的一张。')
		const c = getAssetCandidate(project, selection.candidateId)
		if (
			c?.state !== 'pending' ||
			c.workId !== workId ||
			c.assetId !== selection.assetId ||
			c.targetRevision !== ref.target.revision ||
			!isDeepStrictEqual(c.styleRef ?? undefined, selection.styleRef) ||
			(part && !isDeepStrictEqual(part.styleRef, selection.styleRef))
		)
			conflict('候选图或依据已变化。')
		if (
			c.baseAssetId &&
			project.store.getAsset(workId, c.baseAssetId)?.currentContent
				?.contentId !== c.baseRef?.contentId
		)
			conflict('主造型已经更新。')
	} else if (kind === 'playtest') {
		if (
			!selection ||
			!('publicationId' in selection) ||
			selection.publicationId !== part?.publicationId ||
			selection.publicationId !==
				currentPublicationId(project, workId, ref.target.id) ||
			!project.store.getChapter(workId, ref.target.id)?.published
		)
			conflict('请确认本次发布的首章。')
	} else if (kind === 'execute_batch' || kind === 'downstream_chapter_rework') {
		if (
			!selection ||
			!('batchId' in selection) ||
			selection.batchId !== (payload.batchId ?? proposalId) ||
			selection.choice !==
				(kind === 'execute_batch' ? 'execute' : 'restart_new')
		)
			conflict('请明确选择要执行的这一批任务。')
		const batch = project.database
			.prepare(
				'SELECT batch_id FROM rework_batch WHERE work_id=? AND proposal_id=?',
			)
			.get(workId, proposalId)
		if (batch) {
			const { plan } = readBatch(project, workId, String(batch.batch_id))
			if (plan.frozenTargets.some((t) => !stillCurrent(project, plan, t)))
				conflict('返工输入已变化，请重新预览。')
		}
	} else if (kind === 'change_visual') {
		if (
			!selection ||
			!('failedAttemptId' in selection) ||
			selection.assetId !== ref.target.id ||
			selection.failedAttemptId !== payload.failedAttemptId ||
			selection.planRevision !== payload.planRevision ||
			typeof payload.proposedVisual !== 'string' ||
			!payload.proposedVisual.trim()
		)
			conflict('请明确选择本次失败对应的新画面方案。')
	} else if (
		selection ||
		![
			'accept_style',
			'accept_outfit',
			'checkpoint',
			'redo_chapter',
			'resynthesize_volume',
			'propose_marks',
			'generic_confirm',
		].includes(kind)
	)
		conflict('本次选择与提案不匹配。')
	return ref
}
