import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import type {
	ProposalRecord,
	ProposalStatus,
	ProposalTargetKind,
} from '../types'
import {
	CapabilityStore,
	createTransactionState,
	parseJsonObject,
	requireRecord,
	type TransactionState,
} from './common'

interface ProposalRow {
	proposal_id: string
	work_id: string
	session_id: string
	entry_id: string | null
	action_kind: string
	status: ProposalStatus
	target_kind: ProposalTargetKind
	target_id: string
	target_revision: number
	summary_json: string
	created_at: number
	resolved_at: number | null
}

function mapProposal(row: ProposalRow): ProposalRecord {
	return {
		proposalId: row.proposal_id,
		workId: row.work_id,
		sessionId: row.session_id,
		entryId: row.entry_id,
		actionKind: row.action_kind,
		status: row.status,
		targetKind: row.target_kind,
		targetId: row.target_id,
		targetRevision: row.target_revision,
		summary: parseJsonObject(row.summary_json),
		createdAt: row.created_at,
		resolvedAt: row.resolved_at,
	}
}

export interface CreateProposalInput {
	proposalId?: string
	workId: string
	sessionId: string
	entryId?: string | null
	actionKind: string
	status?: ProposalStatus
	targetKind: ProposalTargetKind
	targetId: string
	targetRevision: number
	summary: Record<string, unknown>
	now?: number
}

export type ClaimProposalResult =
	| { claimed: true; proposal: ProposalRecord }
	| {
			claimed: false
			reason: 'already_resolved' | 'not_found'
			currentStatus?: ProposalStatus
	  }

export type ApproveProposalResult<T> =
	| { ok: true; proposal: ProposalRecord; result: T }
	| {
			ok: false
			reason: 'already_resolved' | 'not_found'
			currentStatus?: ProposalStatus
	  }

export type RejectProposalResult =
	| { ok: true; proposal: ProposalRecord }
	| {
			ok: false
			reason: 'already_resolved' | 'not_found'
			currentStatus?: ProposalStatus
	  }

export class ProposalStore extends CapabilityStore {
	constructor(
		db: DatabaseSync,
		txState: TransactionState = createTransactionState(),
	) {
		super(db, txState)
	}

	// --- Proposals ---

	createProposal(input: CreateProposalInput): ProposalRecord {
		const proposalId = input.proposalId ?? randomUUID()
		const now = input.now ?? Date.now()
		this.db
			.prepare(
				`INSERT INTO proposal (
					proposal_id, work_id, session_id, entry_id, action_kind, status,
					target_kind, target_id, target_revision, summary_json,
					created_at, resolved_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				proposalId,
				input.workId,
				input.sessionId,
				input.entryId ?? null,
				input.actionKind,
				input.status ?? 'pending',
				input.targetKind,
				input.targetId,
				input.targetRevision,
				JSON.stringify(input.summary),
				now,
				null,
			)
		return requireRecord(this.getProposal(proposalId), 'Proposal', proposalId)
	}

	getProposal(proposalId: string): ProposalRecord | undefined {
		const row = this.db
			.prepare('SELECT * FROM proposal WHERE proposal_id = ?')
			.get(proposalId) as ProposalRow | undefined
		return row ? mapProposal(row) : undefined
	}

	listProposals(
		workId: string,
		filter?: {
			status?: ProposalStatus
			sessionId?: string
			proposalIds?: readonly string[]
		},
	): ProposalRecord[] {
		const clauses = ['work_id = ?']
		const params: SQLInputValue[] = [workId]
		if (filter?.status) {
			clauses.push('status = ?')
			params.push(filter.status)
		}
		if (filter?.sessionId) {
			clauses.push('session_id = ?')
			params.push(filter.sessionId)
		}
		const { proposalIds } = filter ?? {}
		const order = proposalIds
			? '(SELECT key FROM json_each(?) WHERE value=proposal_id)'
			: 'created_at ASC, rowid ASC'
		if (proposalIds) {
			const ids = JSON.stringify(proposalIds)
			clauses.push('proposal_id IN (SELECT value FROM json_each(?))')
			params.push(ids, ids)
		}
		const rows = this.db
			.prepare(
				`SELECT * FROM proposal WHERE ${clauses.join(' AND ')} ORDER BY ${order}`,
			)
			.all(...params) as unknown as ProposalRow[]
		return rows.map(mapProposal)
	}

	claimPendingProposal(
		proposalId: string,
		now = Date.now(),
	): ClaimProposalResult {
		const result = this.db
			.prepare(
				`UPDATE proposal SET status = 'approved', resolved_at = ?
				WHERE proposal_id = ? AND status = 'pending'`,
			)
			.run(now, proposalId)
		if (Number(result.changes) === 1) {
			return {
				claimed: true,
				proposal: requireRecord(
					this.getProposal(proposalId),
					'Proposal',
					proposalId,
				),
			}
		}
		const existing = this.getProposal(proposalId)
		if (!existing) {
			return { claimed: false, reason: 'not_found' }
		}
		return {
			claimed: false,
			reason: 'already_resolved',
			currentStatus: existing.status,
		}
	}

	async approveProposal<T = void>(
		proposalId: string,
		execute?: (proposal: ProposalRecord) => Promise<T> | T,
	): Promise<ApproveProposalResult<T>> {
		const claim = this.claimPendingProposal(proposalId)
		if (!claim.claimed) {
			return {
				ok: false,
				reason: claim.reason,
				...(claim.currentStatus ? { currentStatus: claim.currentStatus } : {}),
			}
		}
		if (!execute) {
			return {
				ok: true,
				proposal: claim.proposal,
				result: undefined as T,
			}
		}
		const result = await execute(claim.proposal)
		this.db
			.prepare(
				"UPDATE proposal SET status = 'executed' WHERE proposal_id = ? AND status = 'approved'",
			)
			.run(proposalId)
		return {
			ok: true,
			proposal: requireRecord(
				this.getProposal(proposalId),
				'Proposal',
				proposalId,
			),
			result,
		}
	}

	rejectProposal(proposalId: string, now = Date.now()): RejectProposalResult {
		const result = this.db
			.prepare(
				`UPDATE proposal SET status = 'rejected', resolved_at = ?
				WHERE proposal_id = ? AND status = 'pending'`,
			)
			.run(now, proposalId)
		if (Number(result.changes) === 1) {
			return {
				ok: true,
				proposal: requireRecord(
					this.getProposal(proposalId),
					'Proposal',
					proposalId,
				),
			}
		}
		const existing = this.getProposal(proposalId)
		if (!existing) {
			return { ok: false, reason: 'not_found' }
		}
		return {
			ok: false,
			reason: 'already_resolved',
			currentStatus: existing.status,
		}
	}

	rebasePendingProposal(
		proposalId: string,
		expect: number,
		targetRevision: number,
	): boolean {
		const pending = this.db
			.prepare(
				`SELECT work_id, target_kind, target_id FROM proposal
				WHERE proposal_id = ? AND status = 'pending' AND target_revision = ?`,
			)
			.get(proposalId, expect) as
			| { work_id: string; target_kind: string; target_id: string }
			| undefined
		if (
			!pending ||
			pending.target_kind !== 'chapter' ||
			targetRevision <= expect
		)
			return false
		const workId = pending.work_id
		const chapterId = pending.target_id
		const batch = this.db
			.prepare(
				'SELECT batch_id, preview FROM rework_batch WHERE proposal_id = ? AND work_id = ?',
			)
			.get(proposalId, workId) as
			| { batch_id: string; preview: string }
			| undefined
		if (!batch) return false
		const plan = JSON.parse(batch.preview) as {
			frozenTargets: Array<{
				inputRef: { chapterId?: string; inputChapterRevision?: number }
			}>
			[key: string]: unknown
		}
		let changed = false
		for (const target of plan.frozenTargets) {
			if (
				target.inputRef.chapterId === chapterId &&
				target.inputRef.inputChapterRevision === expect
			) {
				target.inputRef = {
					...target.inputRef,
					inputChapterRevision: targetRevision,
				}
				changed = true
			}
		}
		if (!changed) return false
		// 只能对齐审校确认的章节锚点，不能改写素材依据和返工范围。
		// result_revision、proposal.target 与 rework_* 必须一起更新，因为
		// validateDecision 和 stillCurrent 分别读两侧版本，不同步仍会判过期。
		const nextPlan = {
			...plan,
			previewRef: createHash('sha256')
				.update(JSON.stringify({ ...plan, frozenTargets: plan.frozenTargets }))
				.digest('hex'),
		}
		this.transaction(() => {
			this.db
				.prepare(`UPDATE proposal
					SET target_revision = ?, result_revision = ?,
					result_ref = json_object('id', target_id, 'kind', 'chapter', 'revision', ?),
					summary_json = json_set(summary_json, '$.payload.frozenTargets', json(?))
					WHERE proposal_id = ? AND status = 'pending' AND target_revision = ?`)
				.run(
					targetRevision,
					targetRevision,
					targetRevision,
					JSON.stringify(plan.frozenTargets),
					proposalId,
					expect,
				)
			this.db
				.prepare(
					'UPDATE rework_batch SET preview = ? WHERE batch_id = ? AND work_id = ?',
				)
				.run(JSON.stringify(nextPlan), batch.batch_id, workId)
			this.db
				.prepare(`UPDATE rework_target
					SET input_ref = json_set(input_ref, '$.inputChapterRevision', ?)
					WHERE batch_id = ? AND work_id = ? AND status = 'proposed'
					AND json_extract(input_ref, '$.chapterId') = ?
					AND json_extract(input_ref, '$.inputChapterRevision') = ?`)
				.run(targetRevision, batch.batch_id, workId, chapterId, expect)
		})
		return true
	}

	getTargetRevision(
		workId: string,
		targetKind: ProposalTargetKind,
		targetId: string,
	): number | undefined {
		switch (targetKind) {
			case 'work': {
				const row = this.db
					.prepare('SELECT revision FROM work WHERE work_id = ?')
					.get(targetId) as { revision: number } | undefined
				return row?.revision
			}
			case 'chapter': {
				const row = this.db
					.prepare(
						'SELECT revision FROM chapter WHERE work_id = ? AND chapter_id = ?',
					)
					.get(workId, targetId) as { revision: number } | undefined
				return row?.revision
			}
			case 'asset': {
				const row = this.db
					.prepare(
						'SELECT revision FROM asset WHERE work_id = ? AND asset_id = ?',
					)
					.get(workId, targetId) as { revision: number } | undefined
				return row?.revision
			}
			case 'bible':
			case 'workflow':
			case 'rule':
				return undefined
		}
	}
}
