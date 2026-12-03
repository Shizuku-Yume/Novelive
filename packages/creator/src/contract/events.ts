import {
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
import { chatMessageSchema } from './chat'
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
	}),
})
export type ChatMessageEvent = Static<typeof chatMessageEventSchema>
export const chatMessageEvent = compile(chatMessageEventSchema)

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
	'production.snapshot': productionSnapshotEventSchema,
	'production.queue': productionQueueEventSchema,
	'production.chapterRecord': productionChapterRecordEventSchema,
	'import.progress': importProgressEventSchema,
	'library.changed': libraryChangedEventSchema,
	'usage.recorded': usageRecordedEventSchema,
} as const satisfies Record<string, Schema>

export type EventKind = keyof typeof eventSchemas

const validators = {
	'chat.message': chatMessageEvent,
	'production.snapshot': productionSnapshotEventCompiled,
	'production.queue': productionQueueEvent,
	'production.chapterRecord': productionChapterRecordEvent,
	'import.progress': importProgressEvent,
	'library.changed': libraryChangedEvent,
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
