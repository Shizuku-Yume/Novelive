import {
	compile,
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

export const eventSchemas = {
	'chat.message': chatMessageEventSchema,
	'production.snapshot': productionSnapshotEventSchema,
	'production.queue': productionQueueEventSchema,
	'production.chapterRecord': productionChapterRecordEventSchema,
} as const satisfies Record<string, Schema>

export type EventKind = keyof typeof eventSchemas

const validators = {
	'chat.message': chatMessageEvent,
	'production.snapshot': productionSnapshotEventCompiled,
	'production.queue': productionQueueEvent,
	'production.chapterRecord': productionChapterRecordEvent,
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
