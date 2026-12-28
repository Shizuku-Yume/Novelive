import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { GatePart } from '../../contract/items'
import type { ContentRef, DecisionRef, ObjectRef } from '../../contract/refs'
import {
	completeAttempt,
	getAssetCandidate,
	getAttempt,
	transition,
} from '../assets'
import { ExecutionStore } from '../execution'
import { decisionRefFor, finishItem, upsertItem } from '../items'
import { type DomainProject, DomainProjectError } from '../project'
import { initialOutfits, outfitPrimaryIds } from './visual'

export {
	initialOutfits,
	outfitOwner,
	outfitPrimaryIds,
	retainOutfitCandidate,
} from './visual'

export type Gate = {
	gateId: string
	workId: string
	scopeKind: string
	scopeId: string
	stepId: string
	executionId: string
	planRevision: string
	inputRef: string
	status: 'preparing' | 'waiting' | 'completed' | 'superseded'
}
const selectGate = `SELECT gate_id AS gateId,work_id AS workId,scope_kind AS scopeKind,scope_id AS scopeId,step_id AS stepId,
 execution_id AS executionId,plan_revision AS planRevision,input_ref AS inputRef,status FROM workflow_gate`
/** 目录与视觉逐项核对各自的内容；作品版本号改个书名、补条设定都会涨，不能拿来作废已定的几项。 */
export const tracksParts = ({ stepId }: Pick<Gate, 'stepId'>) =>
	stepId === 'outline' || stepId === 'first_chapter_visual'

export function currentGate(
	project: DomainProject,
	workId: string,
	stepId: string,
	scopeId = workId,
) {
	return project.database
		.prepare(
			selectGate +
				" WHERE work_id=? AND step_id=? AND scope_id=? AND status!='superseded'",
		)
		.get(workId, stepId, scopeId) as Gate | undefined
}
export function readGate(
	project: DomainProject,
	workId: string,
	gateId: string,
) {
	const row = project.database
		.prepare(`${selectGate} WHERE work_id=? AND gate_id=?`)
		.get(workId, gateId) as Gate | undefined
	if (!row) throw new DomainProjectError('not_found', '找不到本次审阅。')
	return row
}
export function latestGates(project: DomainProject, workId: string) {
	return project.database
		.prepare(
			`${selectGate} WHERE work_id=? AND status!='superseded' ORDER BY rowid`,
		)
		.all(workId) as Gate[]
}

export function gateParts(project: DomainProject, gate: Gate) {
	return project.database
		.prepare(
			"SELECT * FROM gate_part WHERE gate_id=? AND status!='superseded' ORDER BY rowid",
		)
		.all(gate.gateId)
		.map((r): GatePart => {
			const proposalId = r.proposal_id ? String(r.proposal_id) : undefined
			const ref = proposalId
				? decisionRefFor(project, gate.workId, proposalId)
				: undefined
			const candidates = (ref?.orderedCandidateIds ?? []).map((candidateId) => {
				const c = getAssetCandidate(project, candidateId)
				if (!c || c.workId !== gate.workId || c.assetId !== r.target_id)
					throw new DomainProjectError('conflict', '本次审阅的候选图已改变。')
				return { candidateId, groupId: c.groupId, assetId: c.assetId }
			})
			return {
				partId: String(r.part_id),
				kind: String(r.kind),
				required: r.required === 1,
				resultRevision: Number(r.result_revision),
				target: JSON.parse(String(r.target_ref)) as ObjectRef,
				status: r.status as GatePart['status'],
				inspection: r.inspection as GatePart['inspection'],
				candidates,
				...(r.result_ref
					? { resultRef: JSON.parse(String(r.result_ref)) as ObjectRef }
					: {}),
				...(r.style_ref
					? { styleRef: JSON.parse(String(r.style_ref)) as ContentRef }
					: {}),
				...(r.adopted_ref
					? { adoptedRef: JSON.parse(String(r.adopted_ref)) as ContentRef }
					: {}),
				...(r.character_id
					? {
							characterId: String(r.character_id),
							outfitId: String(r.outfit_id),
						}
					: {}),
				...(r.publication_id
					? { publicationId: String(r.publication_id) }
					: {}),
				...(proposalId ? { proposalId, decisionRef: ref } : {}),
			}
		})
}

export function supersedeGate(
	project: DomainProject,
	gate: Gate,
	successor?: string,
) {
	const { gateId, workId } = gate
	const sessions = project.database
		.prepare(
			"SELECT DISTINCT session_id FROM proposal WHERE gate_id=? AND status='pending'",
		)
		.all(gateId)
	project.database
		.prepare("UPDATE workflow_gate SET status='superseded' WHERE gate_id=?")
		.run(gateId)
	project.database
		.prepare(
			"UPDATE proposal SET status='expired',resolved_at=? WHERE gate_id=? AND status='pending'",
		)
		.run(Date.now(), gateId)
	project.database
		.prepare(
			"UPDATE crew_item SET status='superseded',superseded_by=? WHERE work_id=? AND item_id=?",
		)
		.run(successor ?? null, workId, gateId)
	releaseResolvedSessions(project, workId, sessions)
}

// 启动请求不是成果确认。仅回收目标版本过期或已实际开始的步骤。
export function retireStartedProposals(project: DomainProject, workId: string) {
	project.store.runInTransaction(() => {
		const sessions = project.database
			.prepare(`WITH reached(step) AS (
 SELECT step_id FROM workflow_step_state WHERE work_id=? AND scope_id=? AND status IN ('running','waiting','completed')
 UNION SELECT step_id FROM workflow_gate WHERE work_id=? AND scope_id=? AND status IN ('waiting','completed'))
 UPDATE proposal SET status='expired',resolved_at=?
 WHERE work_id=? AND status='pending' AND action_kind='start_pipeline_step'
 AND ((target_kind='workflow' AND target_id IN reached)
 OR (target_kind='work' AND target_id=work_id AND (
 target_revision < (SELECT revision FROM work WHERE work_id=proposal.work_id)
 OR (json_array_length(summary_json,'$.payload.affectedTargets')=1
 AND json_extract(summary_json,'$.payload.affectedTargets[0]') IN reached))))
 RETURNING session_id`)
			.all(workId, workId, workId, workId, Date.now(), workId)
		releaseResolvedSessions(project, workId, sessions)
	})
}

function releaseResolvedSessions(
	project: DomainProject,
	workId: string,
	sessions: Record<string, unknown>[],
) {
	for (const row of sessions) {
		const sessionId = String(row.session_id)
		if (
			project.store.getSession(sessionId)?.status === 'waiting_confirm' &&
			!project.store.listProposals(workId, { sessionId, status: 'pending' })
				.length
		)
			project.store.updateSessionStatus(sessionId, 'idle')
	}
}
export function ensureGate(
	project: DomainProject,
	workId: string,
	stepId: string,
	planRevision: string,
	scope: ObjectRef,
) {
	const active = currentGate(project, workId, stepId, scope.id)
	if (
		active &&
		active.planRevision === planRevision &&
		(tracksParts(active) ||
			isDeepStrictEqual(JSON.parse(active.inputRef), scope))
	)
		return active
	const gateId = randomUUID()
	if (active) supersedeGate(project, active, gateId)
	const exec = new ExecutionStore(project)
	const { executionId } = exec.create({
		workId,
		taskId: gateId,
		executionId: randomUUID(),
		inputRef: {
			...(scope.kind === 'chapter'
				? { chapterId: scope.id, inputChapterRevision: scope.revision }
				: {}),
			upstreamResultRefs: scope.contentRef ? [scope.contentRef] : [],
		},
	})
	exec.start(executionId)
	exec.deliver(executionId, gateId)
	project.database
		.prepare(`INSERT INTO workflow_gate(gate_id,work_id,scope_kind,scope_id,step_id,execution_id,plan_revision,input_ref,status)
 VALUES(?,?,?,?,?,?,?,?,'preparing')`)
		.run(
			gateId,
			workId,
			scope.kind,
			scope.id,
			stepId,
			executionId,
			planRevision,
			JSON.stringify(scope),
		)
	return readGate(project, workId, gateId)
}

/** 造型被删掉或不再需要时，把没定下来的那几项从审阅里撤掉，不再等它。 */
export function dropOutfitParts(
	project: DomainProject,
	gate: Gate,
	keep: ReadonlySet<string>,
) {
	for (const part of gateParts(project, gate)) {
		if (
			part.kind !== 'outfit' ||
			part.status === 'accepted' ||
			keep.has(part.target.id)
		)
			continue
		project.database
			.prepare(
				"UPDATE gate_part SET status='superseded' WHERE gate_id=? AND part_id=?",
			)
			.run(gate.gateId, part.partId)
		if (part.proposalId)
			project.database
				.prepare(
					"UPDATE proposal SET status='expired',resolved_at=? WHERE proposal_id=? AND status='pending'",
				)
				.run(Date.now(), part.proposalId)
	}
}

export type ReviewResult = {
	kind: string
	target: ObjectRef
	manual: boolean
	inspection: GatePart['inspection']
	decisionKind: string
	characterId?: string
	outfitId?: string
	publicationId?: string
	resubmits?: string
	styleRef?: ContentRef
	candidates?: string[]
	ready: boolean
	label: string
	summary: string
}
export type GateIssuer = {
	sessionId: string
	issue: (
		part: ReviewResult,
		proposalId: string,
	) => { entryId: string; summary: Record<string, unknown> }
}

export function offerResult(
	project: DomainProject,
	gate: Gate,
	result: ReviewResult,
	issuer: GateIssuer,
) {
	const { gateId, workId } = gate
	const { kind, target, characterId, outfitId, publicationId, styleRef } =
		result
	const previous = gateParts(project, gate).find(
		(p) =>
			p.kind === kind &&
			p.characterId === characterId &&
			p.outfitId === outfitId,
	)
	const sameStyle = isDeepStrictEqual(previous?.styleRef, styleRef)
	if (previous && sameStyle) {
		if (previous.status === 'returned' && !result.ready) return previous
		if (
			previous.status === 'accepted' &&
			isDeepStrictEqual(previous.resultRef, target)
		)
			return previous
		if (
			isDeepStrictEqual(previous.target, target) &&
			isDeepStrictEqual(
				previous.candidates.map((c) => c.candidateId),
				result.candidates ?? [],
			) &&
			previous.inspection === result.inspection &&
			((((previous.status === 'ready' && result.manual) ||
				previous.status === 'returned') &&
				previous.proposalId !== result.resubmits) ||
				(previous.status === 'preparing' && !result.ready))
		)
			return previous
	}
	if (previous?.proposalId)
		project.database
			.prepare(
				"UPDATE proposal SET status='expired',resolved_at=? WHERE proposal_id=? AND status='pending'",
			)
			.run(Date.now(), previous.proposalId)
	const partId = previous?.partId ?? randomUUID()
	const version = Math.max(
		(previous?.resultRevision ?? 0) + 1,
		typeof target.revision === 'number' ? target.revision : 1,
	)
	const manual = result.ready && result.manual
	const proposalId = manual ? randomUUID() : undefined
	const status = !result.ready ? 'preparing' : manual ? 'ready' : 'accepted'
	const encoded = JSON.stringify(target)
	if (proposalId) {
		const { entryId, summary } = issuer.issue(result, proposalId)
		const previousOrigin = previous?.proposalId
			? project.database
					.prepare('SELECT origin FROM proposal WHERE proposal_id=?')
					.get(previous.proposalId)?.origin
			: undefined
		project.store.createProposal({
			proposalId,
			workId,
			sessionId: issuer.sessionId,
			entryId,
			actionKind: 'workflow.gate_approve',
			status: 'pending',
			targetKind: 'workflow',
			targetId: gate.stepId,
			targetRevision: version,
			summary,
		})
		const allowedActions: DecisionRef['allowedActions'] =
			kind === 'checkpoint' && target.kind !== 'chapter'
				? ['approve']
				: kind === 'outline'
					? ['approve', 'return', 'reject']
					: ['approve', 'return']
		project.database
			.prepare(
				`UPDATE proposal SET item_id=?,gate_id=?,part_id=?,result_revision=?,result_ref=?,decision_kind=?,allowed_actions=?,candidate_ids=?,origin=? WHERE proposal_id=?`,
			)
			.run(
				gateId,
				gateId,
				partId,
				version,
				encoded,
				result.decisionKind,
				JSON.stringify(allowedActions),
				result.candidates?.length ? JSON.stringify(result.candidates) : null,
				previousOrigin ?? 'pipeline',
				proposalId,
			)
	}
	project.database
		.prepare(`INSERT INTO gate_part(gate_id,part_id,kind,target_id,result_revision,result_ref,style_ref,adopted_ref,inspection,status,proposal_id,character_id,outfit_id,publication_id,target_ref)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(gate_id,part_id) DO UPDATE SET
 target_id=excluded.target_id,result_revision=excluded.result_revision,result_ref=excluded.result_ref,style_ref=excluded.style_ref,
 adopted_ref=excluded.adopted_ref,inspection=excluded.inspection,status=excluded.status,proposal_id=excluded.proposal_id,publication_id=excluded.publication_id,target_ref=excluded.target_ref,draft=NULL`)
		.run(
			gateId,
			partId,
			kind,
			target.id,
			version,
			encoded,
			styleRef ? JSON.stringify(styleRef) : null,
			status === 'accepted' && target.contentRef
				? JSON.stringify(target.contentRef)
				: null,
			result.inspection,
			status,
			proposalId ?? null,
			characterId ?? null,
			outfitId ?? null,
			publicationId ?? null,
			encoded,
		)
	return gateParts(project, gate).find((p) => p.partId === partId) as GatePart
}

export function syncGate(project: DomainProject, gate: Gate, more = false) {
	const { workId, gateId } = gate
	const parts = gateParts(project, gate)
	const ready = parts.find((p) => p.status === 'ready')
	const done =
		!more &&
		parts.length > 0 &&
		parts.every((p) => !p.required || p.status === 'accepted')
	const status = ready ? 'waiting' : done ? 'completed' : 'preparing'
	project.database
		.prepare('UPDATE workflow_gate SET status=? WHERE gate_id=?')
		.run(status, gateId)
	if (ready?.proposalId) {
		const proposal = project.store.getProposal(ready.proposalId)
		if (!proposal) throw new DomainProjectError('not_found', '此审阅缺少提案。')
		const reason = String(proposal.summary.title)
		const chapterId = ready.target.chapterId
		upsertItem(project, {
			workId,
			itemId: gateId,
			sourceKind: 'gate',
			sourceId: gateId,
			status: 'open',
			priority: 1,
			createdAt: proposal.createdAt,
			blockingScope: 'production',
			blockedIds: chapterId ? [chapterId] : [],
			target: ready.target,
			reason,
			impact: '等待决定后继续制作',
			ownerRoute: {
				workId,
				itemId: gateId,
				view: 'review',
				proposalId: ready.proposalId,
				sessionId: proposal.sessionId,
				chapterId,
			},
			actions: ready.decisionRef?.allowedActions ?? [],
			sessionId: proposal.sessionId,
			chapterId,
			groupId: ready.candidates[0]?.groupId,
		})
		project.store.updateSessionStatus(proposal.sessionId, 'waiting_confirm')
	} else
		finishItem(project, workId, gateId, done ? 'resolved' : 'in_progress', {
			workId,
			view: 'stage',
			itemId: gateId,
		})
	return { ready, done, status }
}

export function commitGatePart(
	project: DomainProject,
	ref: DecisionRef,
	approved: boolean,
	adoptedRef?: ContentRef,
) {
	if (!ref.gateId) return false
	const gate = readGate(project, ref.workId, ref.gateId)
	const { changes } = project.database
		.prepare(
			`UPDATE gate_part SET status=?,adopted_ref=?,draft=NULL WHERE gate_id=? AND part_id=? AND proposal_id=? AND result_revision=? AND status='ready'`,
		)
		.run(
			approved ? 'accepted' : 'returned',
			adoptedRef ? JSON.stringify(adoptedRef) : null,
			gate.gateId,
			ref.partId ?? null,
			ref.proposalId,
			ref.resultRevision,
		)
	if (!changes || gate.status === 'superseded')
		throw new DomainProjectError('conflict', '该项成果已经更新。')
	if (
		approved &&
		gate.stepId === 'chapter_review' &&
		gateParts(project, gate).some(
			(part) => part.partId === ref.partId && part.kind === 'review_verdict',
		)
	) {
		const reviewer = project.store.findSessionByAnchor(
			ref.workId,
			'reviewer',
			'chapter',
			ref.target.id,
		)
		if (!reviewer)
			throw new DomainProjectError('not_found', '找不到本章的审稿会话。')
		project.store.updateSessionStatus(reviewer.sessionId, reviewer.status, {
			progress: {
				...reviewer.progress,
				reviewAcceptedRevision: ref.target.revision,
			},
		})
	}

	if (adoptedRef) {
		const asset = project.store.getAsset(gate.workId, ref.target.id)
		if (!asset || asset.currentContent?.contentId !== adoptedRef.contentId)
			throw new DomainProjectError('conflict', '正式成果已变化。')
		const result = {
			...ref.target,
			revision: asset.revision,
			contentRef: adoptedRef,
		}
		project.database
			.prepare(
				'UPDATE gate_part SET result_ref=? WHERE gate_id=? AND part_id=?',
			)
			.run(JSON.stringify(result), gate.gateId, ref.partId ?? null)
	}
	if (ref.decisionKind === 'choose_outfit') {
		const ids = ref.orderedCandidateIds ?? []
		const chosen =
			adoptedRef &&
			ids.find((id) => getAssetCandidate(project, id)?.state === 'adopted')
		const primary =
			chosen &&
			(outfitPrimaryIds(project, gate.workId, ref.target.id).get(chosen) ??
				chosen)
		for (const id of ids) {
			const row = project.database
				.prepare(
					"SELECT attempt_id FROM asset_attempt WHERE work_id=? AND asset_id=? AND candidate_id=? AND usage='choose_outfit' AND status='candidate'",
				)
				.get(gate.workId, ref.target.id, id)
			if (!row) continue
			const attempt = getAttempt(project, gate.workId, String(row.attempt_id))
			if (adoptedRef && id === primary)
				completeAttempt(project, attempt, adoptedRef)
			else transition(project, attempt, 'superseded')
		}
	}
	const parts = gateParts(project, gate)
	let next =
		gate.stepId === 'outline' &&
		parts.every((p) => p.kind === 'outline') &&
		Boolean(
			project.database
				.prepare(
					`SELECT 1 FROM source_location l JOIN source_anchor a USING(anchor_id) WHERE l.work_id=? AND json_array_length(a.images_json)>0 UNION SELECT 1 FROM asset WHERE work_id=? AND kind='illustration'`,
				)
				.get(gate.workId, gate.workId),
		)
	if (
		gate.stepId === 'first_chapter_visual' &&
		parts.every((p) => p.kind === 'style')
	) {
		const { outfits, missing } = initialOutfits(project, gate.workId)
		next = outfits.length + missing.length > 0
	}
	const { ready } = syncGate(project, gate, next)
	return !ready
}

/** 确认卡等着定稿时又画了一张：一并摆上去，免得卡上只剩旧的可选。 */
export function addWaitingCandidate(
	project: DomainProject,
	candidate: { workId: string; assetId: string; candidateId: string },
) {
	project.database
		.prepare(`UPDATE proposal SET candidate_ids=json_insert(candidate_ids,'$[#]',?)
 WHERE work_id=? AND status='pending' AND candidate_ids IS NOT NULL AND proposal_id IN (
 SELECT p.proposal_id FROM gate_part p JOIN workflow_gate g USING(gate_id)
 WHERE g.work_id=proposal.work_id AND g.status='waiting' AND p.status='ready' AND p.target_id=?)`)
		.run(candidate.candidateId, candidate.workId, candidate.assetId)
}

/**
 * 确认卡等着的图已经不是卡上那张时，别再空等。
 * 创作者亲手换上的就算定了；设定改动让它过时、或候选全被放弃的，退回去画好再问。
 * 返回 true 表示制作可以接着走。
 */
export function settleMovedPictures(project: DomainProject, workId: string) {
	return project.store.runInTransaction(() => {
		let moved = false
		for (const gate of latestGates(project, workId)) {
			if (gate.status !== 'waiting' || gate.stepId !== 'first_chapter_visual')
				continue
			for (const part of gateParts(project, gate)) {
				const asset = project.store.getAsset(workId, part.target.id)
				if (!asset) continue
				const content =
					asset.status === 'drawn' ? asset.currentContent : undefined
				const ref = part.decisionRef
				if (part.status === 'accepted') {
					if (!content || part.resultRef?.revision === asset.revision) continue
					const result = JSON.stringify({
						...part.target,
						revision: asset.revision,
						contentRef: content,
					})
					project.database
						.prepare(
							'UPDATE gate_part SET adopted_ref=?,result_ref=?,target_ref=? WHERE gate_id=? AND part_id=?',
						)
						.run(
							JSON.stringify(content),
							result,
							result,
							gate.gateId,
							part.partId,
						)
				} else if (part.status === 'ready' && ref) {
					const changed = part.target.revision !== asset.revision
					const discarded =
						part.candidates.length > 0 &&
						part.candidates.every(
							(c) =>
								getAssetCandidate(project, c.candidateId)?.state !== 'pending',
						)
					if (!changed && !discarded) continue
					const chosen = changed && content
					project.database
						.prepare(
							'UPDATE proposal SET status=?,resolved_at=? WHERE proposal_id=?',
						)
						.run(chosen ? 'executed' : 'expired', Date.now(), ref.proposalId)
					if (chosen) commitGatePart(project, ref, true, content)
					else {
						project.database
							.prepare(
								"UPDATE gate_part SET status='preparing',proposal_id=NULL,draft=NULL WHERE gate_id=? AND part_id=?",
							)
							.run(gate.gateId, part.partId)
						syncGate(project, gate, true)
					}
					const proposal = project.store.getProposal(ref.proposalId)
					if (proposal)
						releaseResolvedSessions(project, workId, [
							{ session_id: proposal.sessionId },
						])
					moved = true
				}
			}
		}
		return moved && currentGateFree(project, workId)
	})
}

const currentGateFree = (project: DomainProject, workId: string) =>
	latestGates(project, workId).every((gate) => gate.status !== 'waiting')
