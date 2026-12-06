import {
	arr,
	bool,
	int,
	lit,
	nullable,
	obj,
	oneOf,
	opt,
	type Static,
	str,
	union,
} from '@earendil-works/pi-schema'
import {
	assetId,
	biblePatchSchema,
	entityId,
	glossaryPatchSchema,
	paragraphId,
} from '@novelive/format/model'
import {
	chapterTarget,
	revisionSchema,
	rewriteProposalSchema,
	rewriteRequestSchema,
	sceneTarget,
	workTarget,
} from './shared'

const id = str({ minLength: 1 })
const sessionTarget = { ...workTarget, sessionId: id }
const headId = nullable(id)
const mimeType = oneOf(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const attachment = obj({
	id,
	name: str(),
	mimeType,
	cachePath: id,
})
const position = union([
	obj({
		kind: lit('editor'),
		chapterId: entityId,
		sceneId: sceneTarget.sceneId,
		sourceIds: opt(arr(paragraphId, { uniqueItems: true })),
	}),
	obj({ kind: lit('bible'), entryId: opt(entityId) }),
	// 视觉设定工作台的卡：cardId 为 'style' 或角色 id；Agent 改卡片走
	// 现有的设定修改提议（propose_bible_change），position 只标记语境。
	obj({ kind: lit('visual'), cardId: entityId }),
])

export const proposalPayloadSchema = union([
	obj({
		kind: lit('bible'),
		volumeId: entityId,
		expectedRevision: revisionSchema,
		changes: biblePatchSchema,
	}),
	obj({
		kind: lit('glossary'),
		volumeId: entityId,
		expectedRevision: revisionSchema,
		changes: glossaryPatchSchema,
	}),
	obj({
		kind: lit('requirements'),
		expectedRevision: revisionSchema,
		previous: str(),
		next: str(),
	}),
	obj({ kind: lit('rewriteScene'), request: rewriteRequestSchema }),
	obj({
		kind: lit('redrawImage'),
		assetId,
		expectedRevision: revisionSchema,
		instruction: opt(id),
	}),
	obj({
		kind: lit('redoChapter'),
		chapterId: chapterTarget.chapterId,
		expectedRevision: revisionSchema,
	}),
	obj({
		kind: lit('rule'),
		expectedRevision: revisionSchema,
		scope: oneOf(['work', 'chapter']),
		chapterId: opt(entityId),
		rule: str(),
		rules: opt(arr(str())),
	}),
	obj({
		kind: lit('resynthesizeVolume'),
		volumeId: entityId,
		expectedRevision: revisionSchema,
	}),
])
export const proposalSchema = obj({
	...workTarget,
	id,
	sessionId: nullable(id),
	prompt: id,
	chapterIds: arr(entityId, { uniqueItems: true }),
	payload: proposalPayloadSchema,
	status: oneOf(['pending', 'approved', 'rejected']),
	feedback: opt(str()),
})
export type Proposal = Static<typeof proposalSchema>

export const subtaskRoles = [
	'investigator',
	'continuity_checker',
	'bible_auditor',
] as const

const entry = {
	id,
	parentId: headId,
	at: str(),
}

export const messagePartSchema = union([
	obj({ type: lit('text'), text: str() }),
	obj({ type: lit('reasoning'), text: str() }),
	obj({ type: lit('image'), attachment }),
	obj({ type: lit('tool'), id, name: id, input: str(), result: opt(str()) }),
	obj({
		type: lit('subtask'),
		id,
		// The delegated task text trimmed to one line.
		label: id,
		role: oneOf(subtaskRoles),
		status: oneOf([
			'running',
			'done',
			'partial',
			'timed_out',
			'policy_blocked',
			'failed',
			'cancelled',
		]),
	}),
	obj({
		type: lit('proposal'),
		proposal: proposalSchema,
		rewrite: opt(rewriteProposalSchema),
	}),
])
export const chatMessageSchema = obj({
	...entry,
	kind: lit('message'),
	role: oneOf(['user', 'assistant']),
	parts: arr(messagePartSchema),
	status: opt(oneOf(['cancelled', 'failed', 'interrupted'])),
	// Classified failure of the turn (auth/network/moderation/context-limit…):
	// written when the terminal status is `failed`, rendered humanized in the
	// panel with the raw text inside the details disclosure. `message` keeps
	// the backend's localized one-liner; `detail` is the raw provider text.
	error: opt(obj({ code: id, message: str(), detail: opt(str()) })),
})

/**
 * State of one background workflow job started by an approved proposal
 * (redoChapter / resynthesizeVolume). Mirrors the store projection:
 * `pending` while the workflow runs, then its terminal outcome. `stopped`
 * means the creator aborted the watcher or deleted the session — the honest
 * state after a stop, since production-side cancellation cannot be confirmed
 * from the chat service.
 */
export const chatJobSchema = obj({
	proposalId: id,
	sessionId: id,
	jobId: id,
	startedAt: str(),
	status: oneOf(['pending', 'done', 'failed', 'cancelled', 'stopped']),
	summary: opt(str()),
})
export type ChatJob = Static<typeof chatJobSchema>

export const chatJobEventSchema = obj({
	type: lit('chat.job'),
	payload: obj({
		...workTarget,
		job: chatJobSchema,
	}),
})
export type ChatJobEvent = Static<typeof chatJobEventSchema>

const sessionEntry = union([
	chatMessageSchema,
	obj({
		...entry,
		kind: lit('compaction'),
		summary: str(),
	}),
])
// pendingJobs：该会话仍在进行中的工作流任务数（chat.list 专用投影）——
// 删除非当前会话时面板也能如实警示，否则横向信息无从得知（AG-4）。
const session = obj({
	...sessionTarget,
	title: id,
	updatedAt: str(),
	pendingJobs: opt(int({ minimum: 0 })),
})
const sessionSnapshot = obj({
	session,
	headId,
	headIds: arr(id, { uniqueItems: true }),
	entries: arr(sessionEntry),
	status: oneOf(['idle', 'streaming']),
})

export const chatCommands = {
	'chat.list': {
		input: obj(workTarget),
		output: obj({ sessions: arr(session) }),
	},
	'chat.create': {
		input: obj({ ...workTarget, title: opt(id) }),
		output: sessionSnapshot,
	},
	'chat.get': {
		input: obj({ ...sessionTarget, headId: opt(id) }),
		output: sessionSnapshot,
	},
	'chat.rename': {
		input: obj({ ...sessionTarget, title: id }),
		output: session,
	},
	'chat.delete': {
		input: obj(sessionTarget),
		output: obj({ deleted: bool() }),
	},
	'chat.attach': {
		input: obj({ ...sessionTarget, name: id, mimeType, base64: id }),
		output: attachment,
	},
	'chat.send': {
		input: obj({
			...sessionTarget,
			expectedHeadId: headId,
			parentId: headId,
			content: union([
				obj({ text: id, attachmentIds: arr(id, { uniqueItems: true }) }),
				obj({
					text: lit(''),
					attachmentIds: arr(id, { minItems: 1, uniqueItems: true }),
				}),
			]),
			position: opt(position),
		}),
		output: obj({ headId: id }),
	},
	'chat.stop': {
		input: obj({ ...sessionTarget, headId: id }),
		output: obj({ stopped: bool() }),
	},
	'chat.jobs': {
		input: obj(sessionTarget),
		output: obj({ jobs: arr(chatJobSchema) }),
	},
	'chat.abortJob': {
		input: obj({ ...sessionTarget, proposalId: id }),
		output: obj({ stopped: bool() }),
	},
	'proposal.get': {
		input: obj({ ...workTarget, proposalId: id }),
		output: proposalSchema,
	},
	'proposal.resolve': {
		input: obj({
			...workTarget,
			proposalId: id,
			decision: union([
				obj({ kind: lit('approve') }),
				obj({ kind: lit('reject'), reason: opt(str()) }),
			]),
		}),
		output: union([
			obj({
				status: lit('resolved'),
				proposal: proposalSchema,
				rewrite: opt(rewriteProposalSchema),
			}),
			obj({ status: lit('stale'), proposal: proposalSchema }),
			obj({
				status: lit('restricted'),
				proposal: proposalSchema,
				reason: str(),
			}),
		]),
	},
} as const
