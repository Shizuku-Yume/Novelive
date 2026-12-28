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
	union,
} from '@earendil-works/pi-schema'
import { entityId } from '@novelive/format/model'

import { assetEventSchemas } from './assets'
import { crewEventSchemas } from './crew'
import { decisionEventSchemas } from './decisions'
import {
	type CapabilityEventModule,
	composeEventRegistry,
} from './event-assembly'
import { importEventSchemas } from './import'
import { itemEventSchemas } from './items'
import { libraryEventSchemas } from './library'
import { queueEventSchemas } from './queue'
import { sessionEventSchemas } from './sessions'
import { storyEventSchemas } from './story'
import { styleLibraryEventSchemas } from './style-library'
import { usageEventSchemas } from './usage'

/**
 * Payload schema of every creator event kind. The transport envelope stays
 * generic; these schemas are what the sender-side runtime validates before
 * publication and what receiver-side boundaries validate before dispatch
 * (`validatedEvent`). Unknown kinds fail validation: every event crossing a
 * boundary must carry a schema-defined payload.
 *
 * 事件分片仍按能力归位：usage/styleLibrary/crew/sessions/assets/import/
 * library 的事件表住在各自分片里，这里只保留无专属分片的 work/actions
 * 事件与 config.changed（其能力分片 models.ts 经 transport.ts 反向依赖
 * 本文件，迁入即成环），再在 `CONTRACT_EVENT_MODULES` 统一登记。
 */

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
		chapterRevision: opt(int({ minimum: 0 })),
		publicationId: opt(str({ minLength: 1 })),
		reason: oneOf(['edit', 'rewrite', 'redo', 'republish', 'proposal']),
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
			'asset',
			'keep',
			'preparation',
			'confirm',
		]),
	}),
})
export type BibleChangedEvent = Static<typeof bibleChangedEventSchema>
export const bibleChangedEvent = compile(bibleChangedEventSchema)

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

const actionProgressFields = {
	workId: entityId,
	actionId: str({ minLength: 1 }),
	turns: int({ minimum: 0 }),
	tokens: int({ minimum: 0 }),
	startedAt: str({ minLength: 1 }),
	done: opt(bool()),
}
export const actionProgressEventSchema = obj({
	type: lit('action.progress'),
	payload: union([
		obj({ ...actionProgressFields, kind: oneOf(['rewrite', 'regenerate']) }),
		obj({
			...actionProgressFields,
			kind: lit('sample'),
			phase: oneOf(['preparing', 'writing']),
		}),
	]),
})
export type ActionProgressEvent = Static<typeof actionProgressEventSchema>
export const actionProgressEvent = compile(actionProgressEventSchema)

// --- 能力事件表：每个能力一张 `<name>EventSchemas`，与 contract/* 分片同构 ---

export const workEventSchemas = {
	'chapter.changed': chapterChangedEventSchema,
	'bible.changed': bibleChangedEventSchema,
} as const satisfies Record<string, Schema>
export const actionEventSchemas = {
	'action.progress': actionProgressEventSchema,
} as const satisfies Record<string, Schema>

export const configEventSchemas = {
	'config.changed': configChangedEventSchema,
} as const satisfies Record<string, Schema>

/**
 * 事件装配清单：新增一个能力的事件只需在这里加一行模块声明（没有事件的
 * 能力写 `{ capability: '<name>', events: {} }`）。未登记的事件 kind 会被
 * `validatedEvent` 拒绝；同一 kind 被两个能力登记在装配期直接抛错。
 */
export const CONTRACT_EVENT_MODULES = [
	{ capability: 'work', events: workEventSchemas },
	{ capability: 'actions', events: actionEventSchemas },
	{ capability: 'import', events: importEventSchemas },
	{ capability: 'library', events: libraryEventSchemas },
	{ capability: 'config', events: configEventSchemas },
	{ capability: 'usage', events: usageEventSchemas },
	{ capability: 'styleLibrary', events: styleLibraryEventSchemas },
	{ capability: 'decisions', events: decisionEventSchemas },
	{ capability: 'items', events: itemEventSchemas },
	{ capability: 'queue', events: queueEventSchemas },
	{ capability: 'crew', events: crewEventSchemas },
	{ capability: 'sessions', events: sessionEventSchemas },
	{ capability: 'assets', events: assetEventSchemas },
	{ capability: 'story', events: storyEventSchemas },
] as const satisfies readonly CapabilityEventModule[]

const composedEvents = composeEventRegistry(CONTRACT_EVENT_MODULES)

export const eventSchemas = composedEvents.eventSchemas

export type EventKind = keyof typeof eventSchemas

/**
 * `union(Object.values(eventSchemas))`：transport `envelope.event` 的单一
 * 事实来源——已登记的事件 schema 自动并入信封，不再有第二份手工名单。
 */
export const eventUnionSchema = composedEvents.eventUnionSchema

/**
 * Validates `{type, payload}` against the payload schema of its kind at a
 * transport boundary. Throws a plain `Error` naming the offending kind so a
 * contract breach is visible instead of passing silently; receiver-side
 * dispatch boundaries surface it and drop the frame rather than delivering
 * an invalid event.
 */
export const validatedEvent = composedEvents.validatedEvent
