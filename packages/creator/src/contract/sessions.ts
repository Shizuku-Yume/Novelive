import {
	arr,
	bool,
	compile,
	int,
	lit,
	nullable,
	obj,
	oneOf,
	opt,
	type Schema,
	type Static,
	str,
} from '@earendil-works/pi-schema'
import { workId } from '@novelive/format/model'
import { decisionReceiptSchema, resolutionInputSchema } from './decisions'
import { messageContent, messageContext, sessionDraftRefSchema } from './drafts'
import {
	anchorKindSchema,
	attachmentInfoSchema,
	crewRoleSchema,
	nonEmptyId,
	objectRefSchema,
	uiCardFieldSchema,
	uiCardSchema,
} from './refs'
import { messageFocusSchema } from './routes'
import { sourceCitationSchema } from './source'

export const sessionStatuses = [
	'idle',
	'running',
	'waiting_confirm',
	'done',
	'interrupted',
	'error',
] as const
export const sessionStatusSchema = oneOf(sessionStatuses)
export type SessionStatusDto = Static<typeof sessionStatusSchema>

export const sessionOrigins = ['pipeline', 'producer', 'user'] as const
export const sessionOriginSchema = oneOf(sessionOrigins)
export type SessionOriginDto = Static<typeof sessionOriginSchema>

export const proposalStatuses = [
	'pending',
	'approved',
	'rejected',
	'executed',
	'conflict',
	'expired',
] as const
export const proposalStatusSchema = oneOf(proposalStatuses)
export type ProposalStatusDto = Static<typeof proposalStatusSchema>

export const effectiveAtSchema = oneOf([
	'now',
	'next_turn',
	'after_turn',
	'queued',
])
export type EffectiveAt = Static<typeof effectiveAtSchema>

const requestedModeSchema = oneOf(['auto', 'steer', 'follow_up'])

const activityFields = {
	executorRole: opt(crewRoleSchema),
	taskId: opt(nonEmptyId),
	executionId: opt(nonEmptyId),
	effectiveAt: opt(effectiveAtSchema),
}

export const sessionSummarySchema = obj({
	manualTurn: opt(bool()),
	authority: messageContext.authority,
	...activityFields,
	lastEntryId: opt(nonEmptyId),
	tailEntryId: opt(nonEmptyId),
	focus: opt(nullable(messageFocusSchema)),
	scopeRefs: opt(arr(objectRefSchema)),
	redirect: opt(obj({ oldLabel: str(), successorIds: arr(nonEmptyId) })),
	currentAction: opt(str()),
	lastResult: opt(str()),
	sessionId: nonEmptyId,
	workId,
	role: crewRoleSchema,
	anchorKind: anchorKindSchema,
	anchorId: nonEmptyId,
	linkedSessionId: nullable(str()),
	delegation: opt(obj({ summary: str({ minLength: 1 }) })),
	title: str(),
	status: sessionStatusSchema,
	origin: sessionOriginSchema,
	steered: bool(),
	createdAt: int({ minimum: 0 }),
	updatedAt: int({ minimum: 0 }),
	lastTextPreview: opt(str()),
	pendingConfirmCount: opt(int({ minimum: 0 })),
})
export type SessionSummaryDto = Static<typeof sessionSummarySchema>

export const sessionAttachmentDtoSchema = obj({
	relativePath: str({ minLength: 1 }),
	url: str({ minLength: 1 }),
	mimeType: str({ minLength: 1 }),
	name: opt(str()),
})

const handoffEndpoint = obj({ role: crewRoleSchema, sessionId: nonEmptyId })
export const handoffSchema = obj({
	kind: oneOf(['dispatch', 'report', 'proposal', 'workflow']),
	from: handoffEndpoint,
	to: handoffEndpoint,
	summary: str({ minLength: 1, pattern: '\\S' }),
})
const toolActivitySchema = obj({
	/** Localize only projected tool outcomes, never text supplied by a creator. */
	outcome: opt(
		oneOf([
			'order_unchanged',
			'bible_batch',
			'bible_unchanged',
			'staging',
			'adopted',
			'discarded',
			'unchanged',
			'already_in_use',
			'no_longer_pending',
			'no_pending',
			'stale_candidate',
			'already_decided',
			'candidate',
			'adoption_failed',
			'inspection_failed',
			'waiting_confirmation',
			'rule_proposal',
			'craft',
		]),
	),
	publication: opt(obj({ updated: int(), affected: int() })),
	kind: oneOf(['read', 'write', 'sync']),
	layout: oneOf([
		'steps',
		'outline',
		'media',
		'source',
		'list',
		'changes',
		'fields',
		'report',
	]),
	cardKind: opt(
		oneOf([
			'tool_result',
			'sync_notice',
			'review',
			'asset_preview',
			'proposal',
		]),
	),
	title: str(),
	proposalId: opt(nonEmptyId),
	/** 改动所在的场，界面据此跳到剧本。 */
	position: opt(obj({ chapterId: nonEmptyId, sceneId: nonEmptyId })),
	rows: arr(
		obj({
			label: str(),
			value: opt(str()),
			copy: opt(
				oneOf([
					'label',
					'approval',
					'same_text',
					'matches',
					'pending_files',
					'item_saved',
					'item_unchanged',
					'item_failed',
					'scene_changed',
					'scene_unchanged',
					'scene_failed',
				]),
			),
			count: opt(int()),
			recovery: opt(obj({ chapters: arr(str()), bible: bool() })),
			language: opt(str()),
			step: opt(
				obj({
					index: int({ minimum: 1 }),
					role: crewRoleSchema,
					gate: oneOf(['manual', 'auto', 'disabled']),
				}),
			),
			citation: opt(sourceCitationSchema),
			cachePath: opt(str()),
		}),
	),
})

export const sessionEntrySchema = obj({
	handoff: opt(handoffSchema),
	activity: opt(toolActivitySchema),
	requestedMode: opt(requestedModeSchema),
	...messageContext,
	...activityFields,
	origin: opt(sessionOriginSchema),
	entryId: nonEmptyId,
	sessionId: nonEmptyId,
	seq: int({ minimum: 1 }),
	kind: oneOf(['message', 'tool', 'card', 'compaction', 'sync']),
	actor: str(),
	focus: nullable(messageFocusSchema),
	createdAt: int({ minimum: 0 }),
	messageRole: opt(oneOf(['user', 'assistant', 'toolResult', 'system'])),
	text: opt(str()),
	// 编剧提交的剧本原文；时间线默认折叠显示，校验失败时也能看到交了什么。
	scriptDraft: opt(str()),
	displaySummary: opt(str()),
	thinkingDurationMs: opt(int({ minimum: 0 })),
	thinkingSummary: opt(str()),
	attachments: opt(arr(sessionAttachmentDtoSchema)),
	isError: opt(bool()),
	card: opt(uiCardSchema),
	syncKind: opt(str()),
	syncTitle: opt(str()),
	syncSummary: opt(str()),
	compactionSummary: opt(str()),
	droppedCount: opt(int({ minimum: 0 })),
})
export type SessionEntryDto = Static<typeof sessionEntrySchema>

export const proposalTargetKindSchema = oneOf([
	'work',
	'chapter',
	'asset',
	'bible',
	'workflow',
	'rule',
])

export const crewProposalSchema = obj({
	proposalId: nonEmptyId,
	workId,
	sessionId: nonEmptyId,
	entryId: nullable(str()),
	actionKind: nonEmptyId,
	status: proposalStatusSchema,
	targetKind: proposalTargetKindSchema,
	targetId: nonEmptyId,
	targetRevision: int({ minimum: 0 }),
	batchId: opt(nonEmptyId),
	title: str(),
	summary: str(),
	fields: opt(arr(uiCardFieldSchema)),
	createdAt: int({ minimum: 0 }),
	resolvedAt: nullable(int({ minimum: 0 })),
})
export type CrewProposalDto = Static<typeof crewProposalSchema>
export type ProposalDto = CrewProposalDto

// --- Session Events ---

export const sessionDeltaEventSchema = obj({
	type: lit('session.delta'),
	payload: obj({
		...activityFields,
		entryId: opt(nonEmptyId),
		origin: opt(sessionOriginSchema),
		focus: opt(nullable(messageFocusSchema)),
		sessionId: nonEmptyId,
		workId,
		role: crewRoleSchema,
		textDelta: opt(str()),
		recovery: opt(
			obj({
				state: oneOf(['retrying', 'recovered'] as const),
				attempt: int({ minimum: 1 }),
				limit: int({ minimum: 1 }),
				code: str(),
			}),
		),
		thinkingDurationMs: opt(int({ minimum: 0 })),
		cards: opt(arr(uiCardSchema)),
		status: opt(sessionStatusSchema),
		entrySeq: opt(int({ minimum: 1 })),
		done: opt(bool()),
		updatedAt: int({ minimum: 0 }),
	}),
})
export type SessionDeltaEvent = Static<typeof sessionDeltaEventSchema>
export const sessionDeltaEvent = compile(sessionDeltaEventSchema)

export const sessionEventSchemas = {
	'session.delta': sessionDeltaEventSchema,
} as const satisfies Record<string, Schema>

// --- Session Commands ---

export const sessionCommands = {
	'session.list': {
		input: obj({
			workId,
			linkedSessionId: opt(nonEmptyId),
			role: opt(crewRoleSchema),
			status: opt(sessionStatusSchema),
			statuses: opt(arr(sessionStatusSchema)),
			volumeId: opt(nonEmptyId),
			query: opt(str()),
			cursor: opt(nonEmptyId),
			limit: opt(int({ minimum: 1 })),
			anchorKind: opt(anchorKindSchema),
			anchorId: opt(str()),
		}),
		output: obj({
			sessions: arr(sessionSummarySchema),
			groupCounts: arr(obj({ role: crewRoleSchema, count: int() })),
			nextCursor: nullable(str()),
		}),
	},
	'session.create': {
		input: obj({ workId, role: crewRoleSchema }),
		output: obj({ session: sessionSummarySchema }),
	},
	'session.get': {
		input: obj({
			workId,
			sessionId: nonEmptyId,
			beforeSeq: opt(int({ minimum: 1 })),
			aroundEntryId: opt(nonEmptyId),
			cardId: opt(nonEmptyId),
			proposalId: opt(nonEmptyId),
			limit: opt(int({ minimum: 1 })),
		}),
		output: obj({
			session: sessionSummarySchema,
			entries: arr(sessionEntrySchema),
			proposals: arr(crewProposalSchema),
			relatedProposals: arr(crewProposalSchema),
			nextBeforeSeq: nullable(int()),
		}),
	},
	'session.open': {
		input: obj({
			workId,
			role: crewRoleSchema,
			anchorKind: anchorKindSchema,
			anchorId: nonEmptyId,
			scopeRefs: opt(arr(objectRefSchema)),
			focus: opt(messageFocusSchema),
			title: opt(str()),
			origin: opt(sessionOriginSchema),
			linkedSessionId: opt(nullable(str())),
		}),
		output: obj({
			session: sessionSummarySchema,
			created: bool(),
			focus: opt(messageFocusSchema),
		}),
	},
	'session.send': {
		input: obj({
			workId,
			sessionId: nonEmptyId,
			...messageContent,
			expectedExecutionId: opt(nonEmptyId),
			assetAttemptId: opt(nonEmptyId),
			imageTiming: opt(oneOf(['interrupt_one', 'next_image'])),
			draft: opt(sessionDraftRefSchema),
			mode: opt(requestedModeSchema),
		}),
		output: obj({
			sessionId: nonEmptyId,
			mode: oneOf(['steered', 'follow_up', 'started', 'queued']),
			entry: sessionEntrySchema,
			affectedAttemptId: opt(nonEmptyId),
			effectiveAt: effectiveAtSchema,
		}),
	},
	'session.retry': {
		input: obj({
			workId,
			sessionId: nonEmptyId,
			tailEntryId: nonEmptyId,
			instruction: opt(nonEmptyId),
			interruptedExecutionId: opt(nonEmptyId),
		}),
		output: obj({
			session: sessionSummarySchema,
			executionId: nonEmptyId,
			resumesExecutionId: nonEmptyId,
			status: sessionStatusSchema,
		}),
	},
	'session.resend': {
		input: obj({ workId, sessionId: nonEmptyId }),
		output: obj({ resent: bool() }),
	},
	'session.abort': {
		input: obj({
			workId,
			sessionId: nonEmptyId,
		}),
		output: obj({
			aborted: bool(),
			session: sessionSummarySchema,
		}),
	},
	'session.subscribe': {
		input: obj({
			workId,
			sessionId: nonEmptyId,
		}),
		output: obj({
			subscribed: lit(true),
			sessionId: nonEmptyId,
		}),
	},
	'session.unsubscribe': {
		input: obj({
			workId,
			sessionId: nonEmptyId,
		}),
		output: obj({
			unsubscribed: lit(true),
			sessionId: nonEmptyId,
		}),
	},
	'session.proposal.resolve': {
		input: resolutionInputSchema,
		output: obj({
			proposal: crewProposalSchema,
			receipt: decisionReceiptSchema,
		}),
	},
	'session.attachment.upload': {
		input: obj({
			workId,
			filename: nonEmptyId,
			draft: opt(
				obj({ workId, sessionId: nonEmptyId, ref: sessionDraftRefSchema }),
			),
			mimeType: opt(str({ minLength: 1 })),
			dataBase64: str({ minLength: 1 }),
		}),
		output: attachmentInfoSchema,
	},
}
