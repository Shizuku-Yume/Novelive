import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { DecisionReceipt, ResolutionInput } from '../../contract/decisions'
import type { CrewQueueSnapshotDto } from '../../contract/queue'
import type { DecisionRef, ObjectRef } from '../../contract/refs'
import { claimFailure, workAssetLabel } from '../assets'
import { intent, type ProductionDemand, requestTask } from '../execution'
import { finishItem, openItemIds } from '../items'
import { type DomainProject, DomainProjectError } from '../project'
import { assetClaimReceipt } from './asset-receipt'
import { checkBinding, conflict } from './validate'

export { assetClaimReceipt, lateAssetApproval } from './asset-receipt'
export {
	answeredDecision,
	type CardAnswer,
	oralDecision,
	visualSelection,
} from './oral'
export {
	checkBinding,
	conflict,
	payloadFor,
	proposalFor,
	validateDecision,
} from './validate'
export { reviewContent, writeDecision } from './write'

import type { Decision, QueueEffect } from './types'

export type { Decision, QueueEffect } from './types'

function findDecision(
	project: DomainProject,
	workId: string,
	column: 'proposal_id' | 'decision_id',
	id: string,
): Decision | undefined {
	const r = project.database
		.prepare(`SELECT * FROM decision WHERE work_id=? AND ${column}=?`)
		.get(workId, id)
	return r && decisionFromRow(workId, r)
}

function decisionFromRow(workId: string, r: Record<string, unknown>): Decision {
	const ref = JSON.parse(String(r.target_ref)) as DecisionRef
	const {
		proposalId,
		itemId,
		gateId,
		partId,
		target,
		resultRevision: expectedRevision,
	} = ref
	return {
		state: r.state as Decision['state'],
		ref,
		input: {
			decisionId: String(r.decision_id),
			workId,
			proposalId,
			itemId,
			gateId,
			partId,
			target,
			expectedRevision,
			decision: r.choice as ResolutionInput['decision'],
			reason: r.reason ? String(r.reason) : undefined,
			sourceEntryId: r.source_entry_id ? String(r.source_entry_id) : undefined,
			selection: r.selection
				? (JSON.parse(String(r.selection)) as ResolutionInput['selection'])
				: undefined,
		},
		effect: r.queue_effect
			? (JSON.parse(String(r.queue_effect)) as QueueEffect)
			: { front: false },
		writes: JSON.parse(String(r.writes)) as ObjectRef[],
		executionIds: JSON.parse(String(r.execution_ids)) as string[],
		receipt: r.receipt
			? (JSON.parse(String(r.receipt)) as DecisionReceipt)
			: null,
	}
}
// 按本页提案号读旧记录。重开后不依赖事件回放，也不按会复用的事项号或造型号配对。
export function proposalReceipts(
	project: DomainProject,
	workId: string,
	proposalIds: string[],
	queue: CrewQueueSnapshotDto,
) {
	const ids = JSON.stringify(proposalIds)
	const receipts = project.database
		.prepare(
			'SELECT * FROM decision WHERE work_id=? AND proposal_id IN (SELECT value FROM json_each(?))',
		)
		.all(workId, ids)
		.map((row) => decisionReceipt(project, decisionFromRow(workId, row), queue))
	const claims = project.database
		.prepare(
			"SELECT claim_id FROM asset_resolution WHERE work_id=? AND choice!='change_visual' AND proposal_id IN (SELECT value FROM json_each(?))",
		)
		.all(workId, ids)
	for (const claim of claims) {
		const receipt = assetClaimReceipt(
			project,
			workId,
			String(claim.claim_id),
			queue,
		)
		if (receipt) receipts.push(receipt)
	}
	return receipts
}

export function readDecision(
	project: DomainProject,
	workId: string,
	id: string,
) {
	const row = findDecision(project, workId, 'decision_id', id)
	if (!row) throw new DomainProjectError('not_found', '找不到本作品的决定。')
	return row
}
// 重启接续会换 executionId，但仍属同一 task。只认领本次执行对应的退回单和仍待返工的原成果。
export function executionReturn(
	project: DomainProject,
	workId: string,
	executionId?: string,
) {
	if (!executionId) return
	const row = project.database
		.prepare(`SELECT d.decision_id
 FROM task_execution e
 JOIN task_execution first ON first.work_id=e.work_id AND first.task_id=e.task_id AND first.resumes_execution_id IS NULL
 JOIN decision d ON d.work_id=e.work_id AND json_extract(d.execution_ids,'$[0]')=first.execution_id
 JOIN gate_part p ON p.proposal_id=d.proposal_id AND p.target_id=e.target_id AND p.status='returned'
 JOIN workflow_gate g ON g.gate_id=p.gate_id AND g.status!='superseded'
 WHERE e.work_id=? AND e.execution_id=? AND e.task_kind IN ('return','visual','repair') AND d.choice='return'
 AND p.result_revision=json_extract(d.target_ref,'$.resultRevision')`)
		.get(workId, executionId)
	if (!row) return
	return readDecision(project, workId, String(row.decision_id))
}

export function previousDecision(
	project: DomainProject,
	input: ResolutionInput,
) {
	const { workId, proposalId, decisionId } = input
	const row = findDecision(project, workId, 'proposal_id', proposalId)
	const match = project.database
		.prepare(`SELECT work_id,proposal_id FROM decision WHERE decision_id=?
 UNION ALL SELECT work_id,proposal_id FROM asset_resolution WHERE claim_id=? AND choice!='change_visual'`)
		.get(decisionId, decisionId)
	if (match && (match.work_id !== workId || match.proposal_id !== proposalId))
		conflict('此决定标识已经属于另一项成果。')
	if (!row) return
	checkBinding(input, row.ref)
	const shape = (i: ResolutionInput) =>
		JSON.parse(
			JSON.stringify([i.decision, i.selection, i.reason?.trim() || null]),
		)
	if (!isDeepStrictEqual(shape(input), shape(row.input)))
		conflict('此提案已按另一项选择处理。')
	return row
}

// 认领与口头消息一同提交；业务写入失败时仍能从已认领的精确选择继续。
export function claimDecision(
	project: DomainProject,
	input: ResolutionInput,
	validate: () => DecisionRef,
	recordSource?: () => void,
) {
	return project.store.runInTransaction(() => {
		const prior = previousDecision(project, input)
		if (prior) return prior
		const ref = validate()
		const {
			workId,
			proposalId,
			decisionId,
			decision,
			selection,
			reason,
			sourceEntryId,
		} = input
		if (
			ref.decisionKind === 'change_visual' &&
			decision === 'approve' &&
			selection &&
			'failedAttemptId' in selection
		) {
			claimFailure(
				project,
				{
					workId,
					itemId: input.itemId,
					assetId: selection.assetId,
					failedAttemptId: selection.failedAttemptId,
					expectedRevision: Number(input.expectedRevision),
				},
				'change_visual',
				{ claimId: decisionId, proposalId, currentAttemptId: randomUUID() },
			)
		}
		if (!project.store.claimPendingProposal(proposalId).claimed) conflict()
		recordSource?.()
		project.database
			.prepare(`INSERT INTO decision(decision_id,work_id,proposal_id,choice,selection,reason,source_entry_id,state,target_ref)
  VALUES(?,?,?,?,?,?,?,'claimed',?)`)
			.run(
				decisionId,
				workId,
				proposalId,
				decision,
				selection ? JSON.stringify(selection) : null,
				reason?.trim() || null,
				sourceEntryId ?? null,
				JSON.stringify(ref),
			)
		return readDecision(project, workId, decisionId)
	})
}
export function scheduleDecision(
	project: DomainProject,
	row: Decision,
	enqueue: (demand: ProductionDemand, front: boolean) => void,
) {
	const { workId, decisionId } = row.input
	return project.store.runInTransaction(() => {
		const current = readDecision(project, workId, decisionId)
		if (current.state !== 'written') return current
		const { front } = current.effect
		const executionIds: string[] = []
		for (const demand of [
			current.effect.demand,
			...(current.effect.additional ?? []),
		]) {
			if (!demand) continue
			const id = requestTask(project, demand)
			executionIds.push(id)
			enqueue({ ...demand, executionId: id }, front)
		}
		project.database
			.prepare(
				"UPDATE decision SET execution_ids=?,state='scheduled' WHERE decision_id=? AND state='written'",
			)
			.run(JSON.stringify(executionIds), decisionId)
		return readDecision(project, workId, decisionId)
	})
}

function progress(
	project: DomainProject,
	row: Decision,
	queue: CrewQueueSnapshotDto,
): DecisionReceipt['status'] {
	if (row.state === 'claimed' || row.state === 'written') return row.state
	const { workId, decision } = row.input
	if (decision === 'reject') return 'rejected'
	const targets = project.database
		.prepare(
			'SELECT status FROM rework_target JOIN rework_batch USING(batch_id,work_id) WHERE work_id=? AND proposal_id=?',
		)
		.all(workId, row.input.proposalId)
	if (targets.length)
		return targets.every((t) => t.status === 'success')
			? 'executed'
			: targets.some((t) => t.status === 'running')
				? 'running'
				: targets.some((t) => t.status === 'queued')
					? intent(project, workId).manualStop
						? 'held'
						: 'queued'
					: 'waiting'
	const ids = row.executionIds
	if (!ids.length) return decision === 'return' ? 'returned' : 'executed'
	const states = ids.map(
		(id) =>
			project.database
				.prepare(`WITH RECURSIVE successors(id) AS (
 SELECT ? UNION ALL SELECT execution_id FROM task_execution JOIN successors ON resumes_execution_id=successors.id)
 SELECT status FROM task_execution WHERE execution_id IN (SELECT id FROM successors) AND status!='resumed'`)
				.get(id)?.status,
	)
	if (
		row.ref.decisionKind === 'change_visual' &&
		states.every((s) => s === 'delivered')
	) {
		const final = project.database
			.prepare(
				'SELECT a.status FROM asset_resolution r JOIN asset_attempt a ON a.attempt_id=r.current_attempt_id WHERE r.claim_id=?',
			)
			.get(row.input.decisionId)
		if (final?.status !== 'adopted')
			return final?.status === 'unknown' ? 'unknown' : 'waiting'
	}
	if (states.every((s) => s === 'delivered'))
		return decision === 'return' ? 'returned' : 'executed'
	if (intent(project, workId).manualStop || states.includes('held'))
		return 'held'
	if (states.includes('running')) return 'running'
	const entry = queue.entries.find((e) => e.workId === workId)
	if (entry?.resumeRefs.some((r) => r.resultUnknown)) return 'unknown'
	return entry?.eligible ? 'queued' : 'waiting'
}
export function decisionReceipt(
	project: DomainProject,
	row: Decision,
	queue: CrewQueueSnapshotDto,
): DecisionReceipt {
	const {
		workId,
		proposalId,
		itemId,
		decisionId,
		decision,
		selection,
		partId,
	} = row.input
	const { target, orderedCandidateIds } = row.ref
	const candidate =
		selection && 'candidateId' in selection
			? orderedCandidateIds?.indexOf(selection.candidateId)
			: undefined
	const status = progress(project, row, queue)
	const descriptions = {
		claimed: '已记录选择，等待写入',
		written: '已写入，等待安排制作',
		held: '继续制作后执行',
		running: '正在制作',
		queued: '已加入制作队列',
		waiting: '等待前序事项',
		unknown: '模型结果不明',
		returned: '已退回并保存意见',
		rejected: '已拒绝',
		executed: '已按选择完成',
	}
	const resultRoute = {
		workId,
		view:
			row.ref.gateId || row.ref.decisionKind === 'outline'
				? 'stage'
				: 'session',
		itemId,
		proposalId,
		sessionId: project.store.getProposal(proposalId)?.sessionId,
		resultRef: row.writes[0] ?? row.ref.target,
	}
	return {
		workId,
		proposalId,
		itemId,
		partId,
		decisionId,
		decision,
		status,
		acceptedSelection: selection ?? null,
		history: {
			reason: row.input.reason,
			asset:
				target.kind === 'asset'
					? workAssetLabel(project, workId, target.id)
					: undefined,
			candidateNumber:
				candidate !== undefined && candidate >= 0 ? candidate + 1 : undefined,
		},
		writes: row.writes,
		remainingItemIds: openItemIds(project, workId),
		executionIds: row.executionIds,
		summary: descriptions[status],
		queue,
		resultRoute,
	}
}
export function saveReceipt(
	project: DomainProject,
	row: Decision,
	receipt: DecisionReceipt,
) {
	if (row.state === 'claimed' || row.state === 'written') return false
	if (row.receipt?.status === receipt.status) return false
	project.store.runInTransaction(() => {
		const { decisionId, proposalId, workId, itemId } = receipt
		const done = receipt.status === 'executed'
		if (done) {
			project.database
				.prepare(
					"UPDATE proposal SET status='executed' WHERE proposal_id=? AND status='approved'",
				)
				.run(proposalId)
			if (!row.ref.gateId)
				finishItem(project, workId, itemId, 'resolved', receipt.resultRoute)
		}
		project.database
			.prepare(
				"UPDATE decision SET state='complete',receipt=? WHERE decision_id=?",
			)
			.run(JSON.stringify(receipt), decisionId)
	})
	return true
}
