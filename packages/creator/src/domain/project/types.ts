import type { DraftContent } from '../../contract/drafts'
import type {
	AnchorKindDto as AnchorKind,
	ContentRef,
	CrewRoleDto as CrewRole,
	ObjectRef,
	RuleRoleDto as RuleRole,
	WorkStatusDto as WorkStatus,
} from '../../contract/refs'
import type {
	MessageFocusDto,
	MessageFocusKindDto,
} from '../../contract/routes'
import type {
	EffectiveAt,
	ProposalStatusDto as ProposalStatus,
	SessionOriginDto as SessionOrigin,
	SessionStatusDto as SessionStatus,
} from '../../contract/sessions'
import type { UsageOrigin } from '../../contract/usage'
import type { RoleRuleDto } from '../../contract/workflow'

export {
	anchorKinds as ANCHOR_KINDS,
	crewRoles as CREW_ROLES,
	workStatuses as WORK_STATUSES,
} from '../../contract/refs'
export {
	proposalStatuses as PROPOSAL_STATUSES,
	sessionOrigins as SESSION_ORIGINS,
	sessionStatuses as SESSION_STATUSES,
} from '../../contract/sessions'
export type {
	AnchorKind,
	CrewRole,
	ProposalStatus,
	RuleRole,
	SessionOrigin,
	SessionStatus,
	WorkStatus,
}

export const CHAPTER_STATUSES = [
	'pending',
	'writing',
	'reviewing',
	'directing',
	'illustrating',
	'ready',
	'published',
	'needs_attention',
] as const

export type ChapterStatus = (typeof CHAPTER_STATUSES)[number]

export const ENTRY_KINDS = [
	'message',
	'tool',
	'card',
	'compaction',
	'sync',
] as const

export type EntryKind = (typeof ENTRY_KINDS)[number]

export const ASSET_KINDS = [
	'character',
	'location',
	'cg',
	'expression',
	'variant',
	'style',
	'illustration',
] as const

export type AssetKind = (typeof ASSET_KINDS)[number]

export const ASSET_SCOPE_LEVELS = ['series', 'volume', 'work'] as const
export type AssetScopeLevel = (typeof ASSET_SCOPE_LEVELS)[number]

export const ASSET_STATUSES = [
	'drawn',
	'pending',
	'placeholder',
	'stale',
	'needs_attention',
] as const

export type AssetStatus = (typeof ASSET_STATUSES)[number]

export const PROPOSAL_TARGET_KINDS = [
	'work',
	'chapter',
	'asset',
	'bible',
	'workflow',
	'rule',
] as const

export type ProposalTargetKind = (typeof PROPOSAL_TARGET_KINDS)[number]

export const WORKFLOW_GATES = ['manual', 'auto'] as const
export type WorkflowGate = (typeof WORKFLOW_GATES)[number]

export const WORKFLOW_SCOPE_KINDS = ['work', 'volume', 'chapter'] as const
export type WorkflowScopeKind = (typeof WORKFLOW_SCOPE_KINDS)[number]

export type MessageFocusKind = MessageFocusKindDto

export interface MessageFocus extends MessageFocusDto {
	metadata?: Record<string, unknown>
}

export interface WorkRecord {
	workId: string
	volumeId: string
	title: string
	status: WorkStatus
	revision: number
	metadata: Record<string, unknown>
	createdAt: number
	updatedAt: number
}

export interface ChapterRecord {
	workId: string
	chapterId: string
	volumeId: string
	title: string
	seq: number
	status: ChapterStatus
	published: boolean
	revision: number
	createdAt: number
	updatedAt: number
}

export interface AssetDepicts {
	characters?: string[]
	location?: string
}

export interface AssetRecord {
	workId: string
	assetId: string
	kind: AssetKind
	scopeLevel: AssetScopeLevel
	scopeId: string
	baseAssetId: string | null
	filePath: string
	status: AssetStatus
	currentContent: ContentRef | null
	revision: number
	depicts: AssetDepicts | null
	metadata: Record<string, unknown>
	createdAt: number
	updatedAt: number
}

export interface SessionRecord {
	scopeRefs?: ObjectRef[]
	lastEntryId?: string
	lastPreview?: string
	sessionId: string
	workId: string
	role: CrewRole
	anchorKind: AnchorKind
	anchorId: string
	linkedSessionId: string | null
	title: string
	status: SessionStatus
	origin: SessionOrigin
	progress: Record<string, unknown> | null
	inputHash: string | null
	steered: boolean
	createdAt: number
	updatedAt: number
}

export interface SessionEntryRecord {
	origin?: SessionOrigin
	executorRole?: CrewRole
	taskId?: string
	executionId?: string
	replyToEntryId?: string
	decisionRef?: DraftContent['decisionRef']
	effectiveAt?: EffectiveAt
	entryId: string
	sessionId: string
	seq: number
	kind: EntryKind
	actor: string
	focus: MessageFocus | null
	content: Record<string, unknown>
	createdAt: number
}

export interface ProposalRecord {
	proposalId: string
	workId: string
	sessionId: string
	entryId: string | null
	actionKind: string
	status: ProposalStatus
	targetKind: ProposalTargetKind
	targetId: string
	targetRevision: number
	summary: Record<string, unknown>
	createdAt: number
	resolvedAt: number | null
}

export interface WorkflowStep {
	stepId: string
	role: CrewRole
	enabled: boolean
	gate: WorkflowGate
	maxRetries?: number
	options?: Record<string, unknown>
}

export interface WorkflowPlanRecord {
	planId: string
	workId: string
	scopeKind: WorkflowScopeKind
	scopeId: string
	steps: WorkflowStep[]
	updatedBy: string
	updatedAt: number
}

export interface RoleRuleRecord {
	ruleId: string
	workId: string
	role: RuleRole
	scopeChapterId: string | null
	text: string
	enabled: boolean
	sourceSessionId: string | null
	firstChapterEdit?: RoleRuleDto['firstChapterEdit']
	createdAt: number
}

export interface UsageRecord {
	origin: UsageOrigin | null
	cacheWriteTokens: number | null
	elapsedMs: number | null
	requestKey: string
	kind: 'text' | 'image'
	chapterId: string | null
	taskId: string | null
	workId: string
	sessionId: string | null
	role: CrewRole
	model: string
	connection: string
	inputTokens: number
	outputTokens: number
	cacheReadTokens: number
	imageCount: number
	createdAt: number
}

export interface UsageSummaryRow {
	cacheWriteTokens: number
	totalInputTokens: number
	groupKey: string
	inputTokens: number
	outputTokens: number
	cacheReadTokens: number
	imageCount: number
	requestCount: number
}
