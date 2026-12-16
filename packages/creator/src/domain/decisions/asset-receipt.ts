import type { DecisionReceipt, ResolutionInput } from '../../contract/decisions'
import type { CrewQueueSnapshotDto } from '../../contract/queue'
import { getAttempt, selectedResolution } from '../assets'
import { intent } from '../execution'
import { decisionRefFor, openItemIds } from '../items'
import type { DomainProject } from '../project'
import { checkBinding, conflict, payloadFor, proposalFor } from './validate'

// 认领回执只投影已经提交的选择。它不是批准记录，不保存为 decision，也不再次调度。
export function assetClaimReceipt(
	project: DomainProject,
	workId: string,
	claimId: string,
	queue: CrewQueueSnapshotDto,
): DecisionReceipt | undefined {
	const owner = project.database
		.prepare(`SELECT r.proposal_id,r.failed_attempt_id,r.current_attempt_id FROM asset_resolution r
 JOIN proposal p ON p.work_id=r.work_id AND p.proposal_id=r.proposal_id AND p.item_id=r.item_id
 WHERE r.work_id=? AND r.claim_id=? AND r.choice!='change_visual'
 AND p.status='expired' AND p.action_kind='art.desensitize' AND json_extract(p.summary_json,'$.payload.failedAttemptId')=r.failed_attempt_id`)
		.get(workId, claimId)
	if (!owner) return
	const proposalId = String(owner.proposal_id)
	const ref = decisionRefFor(project, workId, proposalId) ?? conflict()
	const { itemId, target } = ref
	const assetId = target.id
	const winner =
		selectedResolution(project, {
			workId,
			itemId,
			assetId,
			failedAttemptId: String(owner.failed_attempt_id),
			expectedRevision: Number(ref.resultRevision),
		}) ?? conflict()
	const attempt = getAttempt(project, workId, winner.attemptId)
	if (
		winner.claimId !== claimId ||
		attempt.itemId !== itemId ||
		attempt.assetId !== assetId
	)
		conflict()
	const choices = {
		same: '原图重试',
		rephrase: '改写措辞重试',
		change_visual: '改画面',
		candidate: '采用候选图',
		upload: '上传替换',
		placeholder: '使用占位图',
		skip: '跳过',
	}
	const status = attempt.status
	const complete =
		status === 'adopted' || status === 'placeholder' || status === 'skipped'
	const held = intent(project, workId).manualStop
	const progress: DecisionReceipt['status'] = complete
		? 'executed'
		: status === 'unknown'
			? 'unknown'
			: status === 'failed' || status === 'superseded'
				? 'waiting'
				: held
					? 'held'
					: status === 'queued'
						? 'queued'
						: status === 'interrupted'
							? 'waiting'
							: 'running'
	const description = {
		executed: '已完成',
		unknown: '模型结果不明',
		waiting: '请核对这次绘制',
		held: '继续制作后执行',
		queued: '已加入制作队列',
		running: '正在制作',
	}
	return {
		workId,
		proposalId,
		itemId,
		decisionId: claimId,
		decision: 'approve',
		acceptedSelection: null,
		writes: [],
		status: progress,
		summary: `已选择${choices[winner.choice]}，${description[progress]}。未采用改画面方案。`,
		executionIds: owner.current_attempt_id ? [attempt.executionId] : [],
		remainingItemIds: openItemIds(project, workId),
		queue,
		resultRoute: {
			workId,
			view: 'assets',
			itemId,
			focus: { kind: 'asset', assetId, id: assetId },
		},
	}
}

export function lateAssetApproval(
	project: DomainProject,
	input: ResolutionInput,
	queue: CrewQueueSnapshotDto,
) {
	const { workId, proposalId, itemId, selection } = input
	if (
		input.decision !== 'approve' ||
		!selection ||
		!('failedAttemptId' in selection)
	)
		return
	const proposal = proposalFor(project, workId, proposalId)
	if (
		proposal.actionKind !== 'art.desensitize' ||
		proposal.status !== 'expired'
	)
		return
	const ref = decisionRefFor(project, workId, proposalId) ?? conflict()
	checkBinding(input, ref)
	const payload = payloadFor(proposal)
	if (
		!ref.allowedActions.includes('approve') ||
		selection.assetId !== ref.target.id ||
		selection.failedAttemptId !== payload.failedAttemptId ||
		selection.planRevision !== payload.planRevision
	)
		conflict()
	const winner = selectedResolution(project, {
		workId,
		itemId,
		assetId: selection.assetId,
		failedAttemptId: selection.failedAttemptId,
		expectedRevision: Number(input.expectedRevision),
	})
	if (!winner) return
	const receipt = assetClaimReceipt(project, workId, winner.claimId, queue)
	if (receipt?.proposalId !== proposalId) conflict()
	return receipt
}
