import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type {
	DecisionSelection,
	ResolutionInput,
} from '../../contract/decisions'
import type { DecisionRef } from '../../contract/refs'
import { getAssetCandidate } from '../assets'
import { getDraft } from '../drafts'
import { gateParts, readGate } from '../gates'
import { illustrationSources } from '../illustrations'
import { decisionRefFor } from '../items'
import { readOutlineDraft } from '../outline'
import type { DomainProject, ProposalRecord } from '../project'
import { payloadFor } from './validate'

function ordinal(text: string) {
	const match =
		/^(?:(?:我)?(?:选|要|采用|就用))?第([1-9][0-9]*|[一二三四五六七八九十])张(?:图)?$/.exec(
			text,
		)
	if (!match) return
	return Number(match[1]) || '一二三四五六七八九十'.indexOf(match[1]) + 1
}

/** 「换个画法重画」针对哪次失败，提案自己记着，不用界面回传。 */
export function visualSelection(
	proposal: ProposalRecord,
): DecisionSelection | undefined {
	const { failedAttemptId, planRevision } = payloadFor(proposal)
	return typeof failedAttemptId === 'string' && typeof planRevision === 'string'
		? { assetId: proposal.targetId, failedAttemptId, planRevision }
		: undefined
}

// 只解析本条用户正文的完整指令。标题、引文、附件和模型输出都不是决定。
export function oralDecision(
	project: DomainProject,
	workId: string,
	sessionId: string,
	stored: DecisionRef,
	body?: string,
): ResolutionInput | undefined {
	const text = body?.trim().replace(/[。！!]$/, '')
	if (!text || workId !== stored.workId) return
	const { selectedCandidateId, ...bound } = stored
	const ref = decisionRefFor(project, workId, stored.proposalId)
	const proposal = project.store.getProposal(stored.proposalId)
	if (
		!ref ||
		!proposal ||
		proposal.actionKind === 'rules.write' ||
		proposal.sessionId !== sessionId ||
		!isDeepStrictEqual(bound, ref) ||
		(selectedCandidateId &&
			!ref.orderedCandidateIds?.includes(selectedCandidateId))
	)
		return
	const {
		proposalId,
		itemId,
		gateId,
		partId,
		target,
		resultRevision: expectedRevision,
		decisionKind: kind,
	} = ref
	const base = {
		decisionId: randomUUID(),
		workId,
		proposalId,
		itemId,
		gateId,
		partId,
		target,
		expectedRevision,
	}
	const back = /^退回[：:]\s*(.+)$/.exec(text)
	if (back && ref.allowedActions.includes('return') && back[1].trim())
		return { ...base, decision: 'return', reason: back[1].trim() }
	if (text === '拒绝' && ref.allowedActions.includes('reject'))
		return { ...base, decision: 'reject' }
	if (!ref.allowedActions.includes('approve')) return
	let selection: DecisionSelection | undefined
	const data = payloadFor(proposal)
	if (['choose_style', 'choose_outfit', 'choose_asset'].includes(kind)) {
		const index = ordinal(text)
		const candidateId =
			index !== undefined
				? ref.orderedCandidateIds?.[index - 1]
				: /^(?:就这张|选这张|就用这张|确认采用这张)$/.test(text)
					? selectedCandidateId
					: undefined
		if (!candidateId) return
		const candidate = getAssetCandidate(project, candidateId)
		if (!candidate) return
		selection = {
			assetId: target.id,
			candidateId,
			...(candidate.styleRef ? { styleRef: candidate.styleRef } : {}),
		}
	} else if (kind === 'execute_batch' || kind === 'downstream_chapter_rework') {
		if (!/^(?:同意|确认)执行这批返工$/.test(text)) return
		selection = {
			batchId: typeof data.batchId === 'string' ? data.batchId : proposalId,
			choice: kind === 'execute_batch' ? 'execute' : 'restart_new',
		}
	} else if (kind === 'change_visual') {
		if (!/^(?:同意|确认)按新方案改画面$/.test(text)) return
		selection = visualSelection(proposal)
		if (!selection) return
	} else {
		if (!/^(?:同意|确认|批准|通过|确认并继续)$/.test(text)) return
		if (kind === 'outline' && typeof target.revision === 'number') {
			// 首次落盘后草稿已清空；重复批准按认领时保存的选择比对。
			const claimed = project.database
				.prepare(
					'SELECT selection FROM decision WHERE work_id=? AND proposal_id=?',
				)
				.get(workId, proposalId)
			selection = claimed
				? claimed.selection
					? (JSON.parse(String(claimed.selection)) as DecisionSelection)
					: undefined
				: (readOutlineDraft(project, workId) ?? {
						baseRevisions: [{ workId, outlineRevision: target.revision }],
					})
		} else if (kind === 'screen_illustrations') {
			const claimed = project.database
				.prepare(
					'SELECT selection FROM decision WHERE work_id=? AND proposal_id=?',
				)
				.get(workId, proposalId)
			if (claimed) {
				selection = claimed.selection
					? (JSON.parse(String(claimed.selection)) as DecisionSelection)
					: undefined
			} else {
				const draft =
					getDraft(project, {
						workId,
						kind: 'review',
						ownerId: 'illustrations',
						baseRevision: expectedRevision,
						partId,
					}) ??
					(partId
						? getDraft(project, {
								workId,
								kind: 'review',
								ownerId: 'illustrations',
								baseRevision: expectedRevision,
							})
						: null)
				const saved = new Map(
					(draft?.content.illustrations ?? []).map((c) => [
						c.illustrationId,
						c,
					]),
				)
				selection = {
					illustrations: illustrationSources(project, workId).map((row) => {
						const choice = saved.get(row.illustrationId)
						const keep = choice?.selected ?? row.keep
						return {
							illustrationId: row.illustrationId,
							keep,
							use: keep
								? row.use && row.use !== '不采用'
									? row.use
									: '制作参考'
								: '不采用',
							category: choice?.category ?? row.category,
							note: choice?.note ?? row.note,
						}
					}),
				}
			}
		} else if (kind === 'playtest' && gateId) {
			const id = gateParts(project, readGate(project, workId, gateId)).find(
				(p) => p.partId === partId,
			)?.publicationId
			if (!id) return
			selection = { publicationId: id }
		} else if (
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
			return
	}
	return { ...base, decision: 'approve', ...(selection ? { selection } : {}) }
}

/** 创作者在对话里表了态，制片替他点卡：换成同一套完整指令，走同一条校验。 */
export function answeredDecision(
	project: DomainProject,
	workId: string,
	{ proposalId, action, pick, reason }: CardAnswer,
) {
	const ref = decisionRefFor(project, workId, proposalId)
	const proposal = project.store.getProposal(proposalId)
	if (!ref || !proposal || proposal.status !== 'pending') return
	const kind = ref.decisionKind
	const text =
		action === 'return'
			? `退回：${reason ?? ''}`
			: ['choose_style', 'choose_outfit', 'choose_asset'].includes(kind)
				? `第${pick ?? (ref.orderedCandidateIds?.length === 1 ? 1 : 0)}张`
				: kind === 'execute_batch' || kind === 'downstream_chapter_rework'
					? '同意执行这批返工'
					: kind === 'change_visual'
						? '同意按新方案改画面'
						: '同意'
	return oralDecision(project, workId, proposal.sessionId, ref, text)
}

export interface CardAnswer {
	proposalId: string
	action: 'approve' | 'return'
	/** 选图时是第几张，从 1 数。 */
	pick?: number
	reason?: string
	/** 这件事就是创作者刚才要求的，不必等他再看一遍卡。 */
	asked?: boolean
}
