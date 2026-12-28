export {
	deleteAttachment,
	isAttachmentPath,
	listAttachments,
	readAttachment,
	type SaveAttachmentInput,
	type SavedAttachment,
	saveAttachment,
} from './attachments'
export { chapterSceneCount, invalidateChapterScenes } from './chapter-scenes'
export { isProjectRelativePath } from './containment'
export {
	DOMAIN_CORE_TABLES,
	DOMAIN_DB_VERSION,
	openDomainDatabase,
} from './database'
export {
	dispatchExecutions,
	type ExecutionDemand,
	recordExecution,
} from './dispatch'
export {
	DomainProjectError,
	type DomainProjectErrorCode,
	isFsError,
} from './errors'
export {
	type AuditedFileProject,
	auditedTransaction,
	contentRevision,
	type FileWriteIntent,
	type RedrawUpdate,
	writeAuditedFile,
	writeAuditedFiles,
	writeProjectFileAtomic,
} from './files'
export {
	assetResourceLockKey,
	chapterResourceLockKey,
	drainResourceLocks,
	type LockableProject,
	withResourceLock,
	withWorkAssetRegistryLock,
} from './locks'
export { DomainProject } from './project'
export {
	type OpenedProjectCore,
	type OpenProjectCoreOptions,
	openProjectCore,
	type ProjectRecoveryResult,
	reconcileAuditedWrites,
	recoverOwnerAuditedWrites,
	validateDomainDocument,
} from './recovery'
export {
	assembleSchema,
	DOMAIN_SCHEMA_STATEMENTS,
	SCHEMA_FRAGMENTS,
	type SchemaFragment,
} from './schema'
export {
	type AddRoleRuleInput,
	type AppendSessionEntryInput,
	type ApproveProposalResult,
	type ClaimProposalResult,
	type CreateProposalInput,
	type CreateSessionInput,
	type EmitSyncEntryInput,
	ProjectStore,
	type RecordUsageInput,
	type RejectProposalResult,
	SessionStore,
	type UpsertAssetInput,
	type UpsertChapterInput,
	type UpsertWorkflowPlanInput,
	type UpsertWorkInput,
	UsageStore,
} from './stores'
export { privateSample } from './stores/assets'
export { fieldChanges, settingsChange } from './stores/changes'
export { commitDomainWrite, type DomainWrite } from './tx'
export {
	ANCHOR_KINDS,
	type AnchorKind,
	ASSET_KINDS,
	ASSET_STATUSES,
	type AssetDepicts,
	type AssetKind,
	type AssetRecord,
	type AssetScopeLevel,
	type AssetStatus,
	type ChapterRecord,
	type ChapterStatus,
	CREW_ROLES,
	type CrewRole,
	type EntryKind,
	type MessageFocus,
	type MessageFocusKind,
	PROPOSAL_STATUSES,
	PROPOSAL_TARGET_KINDS,
	type ProposalRecord,
	type ProposalStatus,
	type ProposalTargetKind,
	type RoleRuleRecord,
	type RuleRole,
	SESSION_ORIGINS,
	SESSION_STATUSES,
	type SessionEntryRecord,
	type SessionOrigin,
	type SessionRecord,
	type SessionStatus,
	type UsageRecord,
	type UsageSummaryRow,
	WORK_STATUSES,
	WORKFLOW_GATES,
	WORKFLOW_SCOPE_KINDS,
	type WorkflowGate,
	type WorkflowPlanRecord,
	type WorkflowScopeKind,
	type WorkflowStep,
	type WorkRecord,
	type WorkStatus,
} from './types'
