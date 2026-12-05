import {
	bool,
	compile,
	int,
	lit,
	obj,
	oneOf,
	opt,
	type Schema,
	type Static,
	str,
} from '@earendil-works/pi-schema'
import { entityId } from '@novelive/format/model'
import { chatJobEventSchema, chatMessageSchema } from './chat'

export { chatJobEventSchema } from './chat'

import {
	productionChapterRecordEvent,
	productionChapterRecordEventSchema,
	productionQueueEvent,
	productionQueueEventSchema,
	productionSnapshotEventSchema,
} from './production'

/**
 * Payload schema of every creator event kind. The transport envelope stays
 * generic; these schemas are what the sender-side runtime validates before
 * publication and what receiver-side boundaries validate before dispatch
 * (`validatedEvent`). Unknown kinds fail validation: every event crossing a
 * boundary must carry a schema-defined payload.
 */

const id = str({ minLength: 1 })

export const chatMessageEventSchema = obj({
	type: lit('chat.message'),
	payload: obj({
		workId: entityId,
		sessionId: id,
		headId: id,
		message: chatMessageSchema,
		status: oneOf(['streaming', 'done', 'cancelled', 'failed']),
		title: opt(id),
		// The parent user row when the turn started with a fresh message:
		// regular sends travel over optimistic echo + a full snapshot refetch,
		// but workflow-job results are injected purely in the background — an
		// open panel never learns the user row any other way, and the assistant
		// message's parentId would dangle, keeping the report invisible.
		user: opt(chatMessageSchema),
	}),
})
export type ChatMessageEvent = Static<typeof chatMessageEventSchema>
export const chatMessageEvent = compile(chatMessageEventSchema)
/**
 * Work-scoped invalidation events: every write path that mutates chapter or
 * bible state publishes one of these so open surfaces (editor, bible page)
 * reload instead of going stale. `reason` names the write path for
 * diagnostics; consumers only need the kind.
 */
export const chapterChangedEventSchema = obj({
	type: lit('chapter.changed'),
	payload: obj({
		workId: entityId,
		chapterId: entityId,
		revision: opt(str()),
		reason: oneOf([
			'edit',
			'undo',
			'rewrite',
			'redo',
			'republish',
			'proposal',
			'history',
		]),
	}),
})
export type ChapterChangedEvent = Static<typeof chapterChangedEventSchema>
export const chapterChangedEvent = compile(chapterChangedEventSchema)

export const bibleChangedEventSchema = obj({
	type: lit('bible.changed'),
	payload: obj({
		workId: entityId,
		volumeId: opt(entityId),
		reason: oneOf([
			'proposal',
			'synthesis',
			'patch',
			'asset',
			'keep',
			'preparation',
			'confirm',
		]),
	}),
})
export type BibleChangedEvent = Static<typeof bibleChangedEventSchema>
export const bibleChangedEvent = compile(bibleChangedEventSchema)
export const chatJobEvent = compile(chatJobEventSchema)

/**
 * Live progress of one interactive long action (scene rewrite, image
 * regeneration): turns/tokens stream from the writer run journal's request
 * events while the action is in flight. `actionId` ties one command call to
 * its progress frames; `startedAt` lets the UI render honest elapsed time.
 * `done` marks the action's terminal frame (success, failure or cancel):
 * surfaces use it to re-fetch persisted results the moment they exist.
 */

// 模型/服务商配置变化（config.update/reset 落盘后广播）：事件不携带配置
// 本身——预检表按活的配置现算，事件只是「重读一次」的信号，与
// library.changed 同一合同。挂载中的预检横幅（导入向导、制作页）据此刷新，
// 不会停留在配置修复之前的旧结论上。
export const configChangedEventSchema = obj({
	type: lit('config.changed'),
	payload: obj({}),
})
export type ConfigChangedEvent = Static<typeof configChangedEventSchema>
const configChangedEvent = compile(configChangedEventSchema)

export const actionProgressEventSchema = obj({
	type: lit('action.progress'),
	payload: obj({
		workId: entityId,
		actionId: str({ minLength: 1 }),
		kind: oneOf(['rewrite', 'regenerate']),
		turns: int({ minimum: 0 }),
		tokens: int({ minimum: 0 }),
		startedAt: str({ minLength: 1 }),
		done: opt(bool()),
	}),
})
export type ActionProgressEvent = Static<typeof actionProgressEventSchema>
export const actionProgressEvent = compile(actionProgressEventSchema)

const productionSnapshotEventCompiled = compile(productionSnapshotEventSchema)
// App-scoped liveness signal for the usage panel (USG-2 / IPC-05): emitted
// whenever a usage row is recorded, coalesced by the runtime within a few
// seconds; `at` is the epoch-ms of the newest recorded row. Consumers refetch
// `usage.list` / `usage.workSpend` on arrival — the event carries no rows.
export const usageRecordedEventSchema = obj({
	type: lit('usage.recorded'),
	payload: obj({
		workId: entityId,
		at: int({ minimum: 0 }),
	}),
})
export type UsageRecordedEvent = Static<typeof usageRecordedEventSchema>
export const usageRecordedEvent = compile(usageRecordedEventSchema)

// IMP-3：导入长操作的阶段进度。scopeId 是新建工程的项目目录或加入系列的
// 目标工程目录（事件打出去时还没有 workId 之外的稳定标识，目录就是当时
// 唯一双方都确定的键）。
export const importProgressEventSchema = obj({
	type: lit('import.progress'),
	payload: obj({
		projectDir: id,
		stage: oneOf(['read', 'parse', 'build', 'copy']),
	}),
})
export type ImportProgressEvent = Static<typeof importProgressEventSchema>
const importProgressEvent = compile(importProgressEventSchema)

// 书库成员变化（绑定移除/重写、导入为工程注册新作品）：事件本身不携带
// 数据——书库的唯一事实来源是 library.list，事件只是「重读一次」的信号，
// 与 production.snapshot 触发共享书库 store 防抖刷新同一条机制。
export const libraryChangedEventSchema = obj({
	type: lit('library.changed'),
	payload: obj({ workId: opt(id) }),
})
export type LibraryChangedEvent = Static<typeof libraryChangedEventSchema>
const libraryChangedEvent = compile(libraryChangedEventSchema)

export const eventSchemas = {
	'chat.message': chatMessageEventSchema,
	'chat.job': chatJobEventSchema,
	'production.snapshot': productionSnapshotEventSchema,
	'chapter.changed': chapterChangedEventSchema,
	'bible.changed': bibleChangedEventSchema,
	'production.queue': productionQueueEventSchema,
	'action.progress': actionProgressEventSchema,
	'production.chapterRecord': productionChapterRecordEventSchema,
	'import.progress': importProgressEventSchema,
	'library.changed': libraryChangedEventSchema,
	'config.changed': configChangedEventSchema,
	'usage.recorded': usageRecordedEventSchema,
} as const satisfies Record<string, Schema>

export type EventKind = keyof typeof eventSchemas

const validators = {
	'chat.message': chatMessageEvent,
	'chat.job': chatJobEvent,
	'production.snapshot': productionSnapshotEventCompiled,
	'chapter.changed': chapterChangedEvent,
	'action.progress': actionProgressEvent,
	'bible.changed': bibleChangedEvent,
	'production.queue': productionQueueEvent,
	'production.chapterRecord': productionChapterRecordEvent,
	'import.progress': importProgressEvent,
	'library.changed': libraryChangedEvent,
	'config.changed': configChangedEvent,
	'usage.recorded': usageRecordedEvent,
} as const

/**
 * Validates `{type, payload}` against the payload schema of its kind at a
 * transport boundary. Throws a plain `Error` naming the offending kind so a
 * contract breach is visible instead of passing silently; receiver-side
 * dispatch boundaries surface it and drop the frame rather than delivering
 * an invalid event.
 */
export function validatedEvent(event: unknown): {
	[K in EventKind]: Static<(typeof eventSchemas)[K]>
}[EventKind] {
	if (
		typeof event !== 'object' ||
		event === null ||
		!('type' in event) ||
		typeof event.type !== 'string' ||
		!(event.type in validators)
	)
		throw new Error(
			`Invalid creator event: unknown kind ${JSON.stringify(
				typeof event === 'object' && event !== null && 'type' in event
					? event.type
					: undefined,
			)}`,
		)
	const kind = event.type as EventKind
	if (!validators[kind].check(event))
		throw new Error(`Invalid creator event payload for kind ${kind}`)
	return event as never
}
