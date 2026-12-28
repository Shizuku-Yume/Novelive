import {
	arr,
	bool,
	int,
	map,
	nullable,
	obj,
	oneOf,
	opt,
	type Static,
	str,
	union,
} from '@earendil-works/pi-schema'
import { sourceCitationSchema } from './source'

/**
 * 能力分片共用的基础件：实体/引用标识、角色与锚点枚举、结构化运行时错误、
 * UI 卡片与附件信息。本文件是 contract 层的叶子——只依赖
 * `@earendil-works/pi-schema`，不反向依赖任何其他分片。
 */

export const nonEmptyId = str({ minLength: 1 })

/**
 * Builds an Electron `novelive://attachment/...` URL for an attachment relative path.
 * Safely strips leading `attachments/` or `/` prefixes and rejects traversal/empty paths.
 */
export function formatAttachmentUrl(
	workIdValue: string,
	relativePath: string,
): string {
	const cleanedWorkId = workIdValue.trim()
	if (
		!cleanedWorkId ||
		cleanedWorkId === '.' ||
		cleanedWorkId === '..' ||
		cleanedWorkId.includes('/') ||
		cleanedWorkId.includes('\\') ||
		cleanedWorkId.includes('\0')
	) {
		throw new Error('附件作品标识无效')
	}
	let normalized = relativePath.trim().replace(/\\/g, '/')
	while (normalized.startsWith('/')) {
		normalized = normalized.slice(1)
	}
	if (normalized.startsWith('attachments/')) {
		normalized = normalized.slice('attachments/'.length)
	}
	const segments = normalized.split('/').filter(Boolean)
	if (
		segments.length === 0 ||
		segments.some((seg) => seg === '.' || seg === '..' || seg.includes('\0'))
	) {
		throw new Error('附件路径无效')
	}
	return `novelive://attachment/${encodeURIComponent(cleanedWorkId)}/${segments
		.map((seg) => encodeURIComponent(seg))
		.join('/')}`
}

export const crewRoles = [
	'producer',
	'archivist',
	'writer',
	'reviewer',
	'director',
	'painter',
	'art_supervisor',
] as const
export const crewRoleSchema = oneOf(crewRoles)
export type CrewRoleDto = Static<typeof crewRoleSchema>

export const crewRoleTitles: Record<CrewRoleDto, string> = {
	producer: '制片',
	archivist: '资料员',
	writer: '编剧',
	reviewer: '审稿',
	director: '导演',
	painter: '画师',
	art_supervisor: '美术监修',
}

export const ruleRoles = [...crewRoles, 'all'] as const
export const ruleRoleSchema = oneOf(ruleRoles)
export type RuleRoleDto = Static<typeof ruleRoleSchema>

export const anchorKinds = [
	'work',
	'import',
	'volume',
	'bible',
	'chapter',
	'style',
	'character',
	'location',
	'cg',
	'rule_topic',
] as const
export const anchorKindSchema = oneOf(anchorKinds)
export type AnchorKindDto = Static<typeof anchorKindSchema>

export const workStatuses = [
	'idle',
	'running',
	'waiting_confirm',
	'queued',
	'paused',
	'needs_attention',
	'done',
] as const
export const workStatusSchema = oneOf(workStatuses)
export type WorkStatusDto = Static<typeof workStatusSchema>

export const runtimeErrorCodes = [
	'tool_loop_stall',
	'model_stream_idle',
	'model_repetition_stall',
	'context_overflow',
	'auth_failed',
	'insufficient_balance',
	'content_policy',
	'model_unsupported',
	'rate_limited',
	'service_unavailable',
	'network_error',
	'request_timeout',
	'http_error',
	'invalid_output',
	'tool_error',
	'aborted',
	'invalid_state',
	'unknown',
] as const

export const runtimeErrorActions = [
	'retry',
	'switch_model',
	'open_settings',
	'desensitize_confirm',
	'none',
] as const

const failureExecution = obj({
	workId: nonEmptyId,
	sessionId: nonEmptyId,
	executionId: nonEmptyId,
	taskId: opt(nonEmptyId),
	resultUnknown: bool(),
})
export type FailureExecution = Static<typeof failureExecution>
export const structuredRuntimeErrorSchema = obj({
	execution: opt(failureExecution),
	diagnostic: opt(
		obj({
			provider: opt(str()),
			providerId: opt(str()),
			providerCode: opt(str()),
			providerType: opt(str()),
			providerMessage: opt(str()),
			model: opt(str()),
			phase: opt(str()),
			attempts: opt(int({ minimum: 1 })),
			elapsedMs: opt(int({ minimum: 0 })),
			requestId: opt(str()),
			draft: opt(str()),
		}),
	),
	operation: opt(str()),
	target: opt(str()),
	step: opt(str()),
	statusCode: opt(int({ minimum: 100, maximum: 599 })),
	code: oneOf(runtimeErrorCodes),
	title: str(),
	message: str(),
	suggestion: str(),
	actions: arr(oneOf(runtimeErrorActions)),
	retryable: bool(),
})
export type StructuredRuntimeErrorDto = Static<
	typeof structuredRuntimeErrorSchema
>

// 工程实体使用递增修订；编辑器文档使用内容摘要。
const revision = union([int({ minimum: 0 }), nonEmptyId])

export const uiCardFieldSchema = obj({
	jump: opt(
		obj({
			itemId: nonEmptyId,
			sessionId: nonEmptyId,
			role: crewRoleSchema,
			proposalId: opt(nonEmptyId),
			failedAttemptId: opt(nonEmptyId),
			groupId: opt(nonEmptyId),
			targetId: nonEmptyId,
			revision,
		}),
	),
	citation: opt(sourceCitationSchema),
	label: str(),
	value: str(),
})
export type UiCardFieldDto = Static<typeof uiCardFieldSchema>

export const uiCardActionSchema = obj({
	id: str(),
	label: str(),
	kind: oneOf(['primary', 'secondary', 'danger']),
	actionType: oneOf([
		'approve_proposal',
		'reject_proposal',
		'retry',
		'switch_model',
		'open_settings',
		'navigate_session',
		'desensitize_confirm',
	]),
	payload: opt(map(str())),
})
export type UiCardActionDto = Static<typeof uiCardActionSchema>

export const cardChangeSchema = obj({
	kind: oneOf(['text', 'image']),
	before: nullable(str()),
	after: str(),
})
export type CardChange = Static<typeof cardChangeSchema>

export const uiCardSchema = obj({
	change: opt(cardChangeSchema),
	cardId: opt(str()),
	kind: oneOf([
		'tool_progress',
		'tool_result',
		'member_card',
		'proposal',
		'review',
		'asset_preview',
		'sync_notice',
		'error',
		'compaction',
	]),
	status: oneOf([
		'running',
		'success',
		'warning',
		'error',
		'pending_confirm',
		'approved',
		'rejected',
	]),
	title: str(),
	summary: str(),
	fields: opt(arr(uiCardFieldSchema)),
	badges: opt(arr(str())),
	assetIds: opt(arr(str())),
	// 卡片涉及的候选图（含审核退回、技术检查未过的），界面逐张显示并可直接处理。
	candidateIds: opt(arr(str())),
	actions: opt(arr(uiCardActionSchema)),
	error: opt(structuredRuntimeErrorSchema),
})
export type UiCardDto = Static<typeof uiCardSchema>

export const attachmentInfoSchema = obj({
	attachmentId: nonEmptyId,
	relativePath: nonEmptyId,
	url: nonEmptyId,
	bytes: int({ minimum: 0 }),
	mimeType: nonEmptyId,
})
export type AttachmentInfoDto = Static<typeof attachmentInfoSchema>

// 正式成果和快照用内容身份引用，不能只凭可能已被覆盖的路径查找。
export const contentRefSchema = obj({
	contentId: nonEmptyId,
	path: nonEmptyId,
})
export type ContentRef = Static<typeof contentRefSchema>

export const objectRefSchema = obj({
	kind: nonEmptyId,
	id: nonEmptyId,
	revision,
	volumeId: opt(nonEmptyId),
	chapterId: opt(nonEmptyId),
	sceneId: opt(nonEmptyId),
	assetId: opt(nonEmptyId),
	contentRef: opt(contentRefSchema),
})
export type ObjectRef = Static<typeof objectRefSchema>

export const inputRefSchema = obj({
	assistantEntryId: opt(nonEmptyId),
	toolCallId: opt(nonEmptyId),
	chapterId: opt(nonEmptyId),
	inputChapterRevision: opt(revision),
	chapterSnapshotRef: opt(contentRefSchema),
	assetId: opt(nonEmptyId),
	assetRevision: opt(int({ minimum: 0 })),
	baseAssetId: opt(nonEmptyId),
	baseRef: opt(contentRefSchema),
	styleRef: opt(contentRefSchema),
	styleSnapshotRef: opt(contentRefSchema),
	upstreamResultRefs: arr(contentRefSchema),
})
export type InputRef = Static<typeof inputRefSchema>

export const decisionRefSchema = obj({
	workId: nonEmptyId,
	itemId: nonEmptyId,
	gateId: opt(nonEmptyId),
	partId: opt(nonEmptyId),
	proposalId: nonEmptyId,
	decisionKind: nonEmptyId,
	target: objectRefSchema,
	resultRevision: revision,
	allowedActions: arr(oneOf(['approve', 'reject', 'return'])),
	orderedCandidateIds: opt(arr(nonEmptyId)),
	selectedCandidateId: opt(nonEmptyId),
})
export type DecisionRef = Static<typeof decisionRefSchema>

export const candidateGroupRefSchema = obj({
	workId: nonEmptyId,
	groupId: nonEmptyId,
	assetIds: arr(nonEmptyId),
})
export type CandidateGroupRef = Static<typeof candidateGroupRefSchema>

export const publicationRefSchema = obj({
	workId: nonEmptyId,
	chapterId: nonEmptyId,
	publicationId: nonEmptyId,
	chapterRevision: revision,
})
export type PublicationRef = Static<typeof publicationRefSchema>
