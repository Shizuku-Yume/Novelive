import type { DatabaseSync } from 'node:sqlite'
import type {
	AnchorKind,
	AssetKind,
	AssetRecord,
	AssetScopeLevel,
	AssetStatus,
	ChapterRecord,
	ChapterStatus,
	CrewRole,
	ProposalRecord,
	ProposalStatus,
	ProposalTargetKind,
	RoleRuleRecord,
	SessionEntryRecord,
	SessionRecord,
	SessionStatus,
	UsageRecord,
	UsageSummaryRow,
	WorkflowPlanRecord,
	WorkflowScopeKind,
	WorkflowStep,
	WorkRecord,
	WorkStatus,
} from '../types'
import type { UpsertAssetInput } from './assets'
import { AssetStore } from './assets'
import {
	createTransactionState,
	runTransaction,
	type TransactionState,
} from './common'
import type {
	ApproveProposalResult,
	ClaimProposalResult,
	CreateProposalInput,
	RejectProposalResult,
} from './proposals'
import { ProposalStore } from './proposals'
import type {
	AppendSessionEntryInput,
	CreateSessionInput,
	EmitSyncEntryInput,
} from './sessions'
import { SessionStore } from './sessions'
import type { RecordUsageInput } from './usage'
import { UsageStore } from './usage'
import type { AddRoleRuleInput, UpsertWorkflowPlanInput } from './workflow'
import { WorkflowStore } from './workflow'
import type { UpsertChapterInput, UpsertWorkInput } from './works'
import { WorkStore } from './works'

export type { UpsertAssetInput } from './assets'
export { AssetStore } from './assets'
export type {
	ApproveProposalResult,
	ClaimProposalResult,
	CreateProposalInput,
	RejectProposalResult,
} from './proposals'
export { ProposalStore } from './proposals'
export type {
	AppendSessionEntryInput,
	CreateSessionInput,
	EmitSyncEntryInput,
} from './sessions'
export { SessionStore } from './sessions'
export type { RecordUsageInput } from './usage'
export { UsageStore } from './usage'
export type { AddRoleRuleInput, UpsertWorkflowPlanInput } from './workflow'
export { WorkflowStore } from './workflow'
export type { UpsertChapterInput, UpsertWorkInput } from './works'
export { WorkStore } from './works'

export class ProjectStore {
	readonly works: WorkStore
	readonly assets: AssetStore
	readonly sessions: SessionStore
	readonly proposals: ProposalStore
	readonly workflow: WorkflowStore
	readonly usage: UsageStore
	private readonly txState: TransactionState

	constructor(private readonly db: DatabaseSync) {
		this.txState = createTransactionState()
		this.works = new WorkStore(db, this.txState)
		this.assets = new AssetStore(db, this.txState)
		this.sessions = new SessionStore(db, this.txState)
		this.proposals = new ProposalStore(db, this.txState)
		this.workflow = new WorkflowStore(db, this.txState)
		this.usage = new UsageStore(db, this.txState)
	}

	private transaction<T>(fn: () => T): T {
		return runTransaction(this.db, this.txState, fn)
	}

	/** Run synchronous state changes under one SQLite transaction. */
	runInTransaction<T>(fn: () => T): T {
		return this.transaction(fn)
	}

	// --- Work ---

	upsertWork(input: UpsertWorkInput): WorkRecord {
		return this.works.upsertWork(input)
	}

	getWork(workId: string): WorkRecord | undefined {
		return this.works.getWork(workId)
	}

	listWorks(): WorkRecord[] {
		return this.works.listWorks()
	}

	bumpWorkRevision(workId: string, now = Date.now()): number {
		return this.works.bumpWorkRevision(workId, now)
	}

	updateWorkStatus(
		workId: string,
		status: WorkStatus,
		now = Date.now(),
	): WorkRecord {
		return this.works.updateWorkStatus(workId, status, now)
	}

	// --- Chapter ---

	upsertChapter(input: UpsertChapterInput): ChapterRecord {
		return this.works.upsertChapter(input)
	}

	getChapter(workId: string, chapterId: string): ChapterRecord | undefined {
		return this.works.getChapter(workId, chapterId)
	}

	listChapters(
		workId: string,
		chapterIds?: readonly string[],
	): ChapterRecord[] {
		return this.works.listChapters(workId, chapterIds)
	}

	bumpChapterRevision(
		workId: string,
		chapterId: string,
		now = Date.now(),
	): number {
		return this.works.bumpChapterRevision(workId, chapterId, now)
	}

	updateChapterStatus(
		workId: string,
		chapterId: string,
		status: ChapterStatus,
		options?: { published?: boolean; bumpRevision?: boolean; now?: number },
	): ChapterRecord {
		return this.works.updateChapterStatus(workId, chapterId, status, options)
	}

	// --- Asset ---

	upsertAsset(input: UpsertAssetInput): AssetRecord {
		return this.assets.upsertAsset(input)
	}

	getAsset(workId: string, assetId: string): AssetRecord | undefined {
		return this.assets.getAsset(workId, assetId)
	}

	listAssets(
		workId: string,
		filter?: {
			kind?: AssetKind
			status?: AssetStatus
			scopeLevel?: AssetScopeLevel
			scopeId?: string
			assetIds?: readonly string[]
			baseAssetId?: string
		},
	): AssetRecord[] {
		return this.assets.listAssets(workId, filter)
	}

	listDependentAssets(workId: string, baseAssetId: string): AssetRecord[] {
		return this.assets.listDependentAssets(workId, baseAssetId)
	}

	bumpAssetRevision(workId: string, assetId: string, now = Date.now()): number {
		return this.assets.bumpAssetRevision(workId, assetId, now)
	}

	updateAssetStatus(
		workId: string,
		assetId: string,
		status: AssetStatus,
		options?: { bumpRevision?: boolean; filePath?: string; now?: number },
	): AssetRecord {
		return this.assets.updateAssetStatus(workId, assetId, status, options)
	}

	// --- Session & Entries ---

	createSession(input: CreateSessionInput): SessionRecord {
		return this.sessions.createSession(input)
	}

	getSession(sessionId: string): SessionRecord | undefined {
		return this.sessions.getSession(sessionId)
	}

	findSessionByAnchor(
		workId: string,
		role: CrewRole,
		anchorKind: AnchorKind,
		anchorId: string,
	): SessionRecord | undefined {
		return this.sessions.findSessionByAnchor(workId, role, anchorKind, anchorId)
	}

	listSessions(
		workId: string,
		filter?: {
			role?: CrewRole
			status?: SessionStatus
			anchorKind?: AnchorKind
			anchorId?: string
		},
	): SessionRecord[] {
		return this.sessions.listSessions(workId, filter)
	}

	updateSessionStatus(
		sessionId: string,
		status: SessionStatus,
		options?: { progress?: Record<string, unknown> | null; now?: number },
	): SessionRecord {
		return this.sessions.updateSessionStatus(sessionId, status, options)
	}

	markSessionSteered(
		sessionId: string,
		steered = true,
		now = Date.now(),
	): SessionRecord {
		return this.sessions.markSessionSteered(sessionId, steered, now)
	}

	setSessionInputHash(
		sessionId: string,
		inputHash: string | null,
		now = Date.now(),
	): SessionRecord {
		return this.sessions.setSessionInputHash(sessionId, inputHash, now)
	}

	canReuseSessionStep(sessionId: string, expectedHash: string): boolean {
		return this.sessions.canReuseSessionStep(sessionId, expectedHash)
	}

	appendSessionEntry(input: AppendSessionEntryInput): SessionEntryRecord {
		return this.sessions.appendSessionEntry(input)
	}

	listSessionEntries(sessionId: string): SessionEntryRecord[] {
		return this.sessions.listSessionEntries(sessionId)
	}

	emitSyncEntry(input: EmitSyncEntryInput): SessionEntryRecord[] {
		return this.sessions.emitSyncEntry(input)
	}

	// --- Proposals ---

	createProposal(input: CreateProposalInput): ProposalRecord {
		return this.proposals.createProposal(input)
	}

	getProposal(proposalId: string): ProposalRecord | undefined {
		return this.proposals.getProposal(proposalId)
	}

	listProposals(
		workId: string,
		filter?: {
			status?: ProposalStatus
			sessionId?: string
			proposalIds?: readonly string[]
		},
	): ProposalRecord[] {
		return this.proposals.listProposals(workId, filter)
	}

	claimPendingProposal(
		proposalId: string,
		now = Date.now(),
	): ClaimProposalResult {
		return this.proposals.claimPendingProposal(proposalId, now)
	}

	approveProposal<T = void>(
		proposalId: string,
		execute?: (proposal: ProposalRecord) => Promise<T> | T,
	): Promise<ApproveProposalResult<T>> {
		return this.proposals.approveProposal(proposalId, execute)
	}

	rejectProposal(proposalId: string, now = Date.now()): RejectProposalResult {
		return this.proposals.rejectProposal(proposalId, now)
	}

	rebasePendingProposal(
		proposalId: string,
		expect: number,
		targetRevision: number,
	): boolean {
		return this.proposals.rebasePendingProposal(
			proposalId,
			expect,
			targetRevision,
		)
	}

	getTargetRevision(
		workId: string,
		targetKind: ProposalTargetKind,
		targetId: string,
	): number | undefined {
		return this.proposals.getTargetRevision(workId, targetKind, targetId)
	}

	// --- WorkflowPlan ---

	upsertWorkflowPlan(input: UpsertWorkflowPlanInput): WorkflowPlanRecord {
		return this.workflow.upsertWorkflowPlan(input)
	}

	getWorkflowPlan(
		workId: string,
		scopeKind: WorkflowScopeKind,
		scopeId: string,
	): WorkflowPlanRecord | undefined {
		return this.workflow.getWorkflowPlan(workId, scopeKind, scopeId)
	}

	deleteWorkflowPlan(
		workId: string,
		scopeKind: WorkflowScopeKind,
		scopeId: string,
	): boolean {
		return this.workflow.deleteWorkflowPlan(workId, scopeKind, scopeId)
	}

	resolveWorkflowPlan(
		workId: string,
		scope?: { volumeId?: string; chapterId?: string },
	): WorkflowStep[] {
		return this.workflow.resolveWorkflowPlan(workId, scope)
	}

	// --- RoleRule ---

	addRoleRule(input: AddRoleRuleInput): RoleRuleRecord {
		return this.workflow.addRoleRule(input)
	}

	listRoleRules(
		workId: string,
		filter?: { role?: CrewRole; chapterId?: string; enabledOnly?: boolean },
	): RoleRuleRecord[] {
		return this.workflow.listRoleRules(workId, filter)
	}

	toggleRoleRule(ruleId: string, enabled?: boolean): RoleRuleRecord {
		return this.workflow.toggleRoleRule(ruleId, enabled)
	}

	deleteRoleRule(ruleId: string): boolean {
		return this.workflow.deleteRoleRule(ruleId)
	}

	// --- Usage ---

	recordUsage(input: RecordUsageInput): UsageRecord {
		return this.usage.recordUsage(input)
	}

	summarizeUsage(
		workId: string,
		groupBy: 'day' | 'model' | 'role' = 'model',
	): UsageSummaryRow[] {
		return this.usage.summarizeUsage(workId, groupBy)
	}
}
