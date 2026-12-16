import {
	arr,
	compile,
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
import { workId } from '@novelive/format/model'
import { anchorKindSchema, crewRoleSchema, nonEmptyId } from './refs'
import { routeSchema } from './routes'

const time = int({ minimum: 0 })
const fields = {
	workId,
	alertId: nonEmptyId,
	createdAt: time,
	route: routeSchema,
	summary: nonEmptyId,
	sourceRevision: opt(union([time, nonEmptyId])),
	title: opt(str()),
	role: opt(crewRoleSchema),
	sessionId: opt(nonEmptyId),
	anchorKind: opt(anchorKindSchema),
	anchorId: opt(nonEmptyId),
	cardId: opt(nonEmptyId),
	proposalId: opt(nonEmptyId),
	chapterId: opt(nonEmptyId),
	chapterTitle: opt(str()),
	assetId: opt(nonEmptyId),
	stepId: opt(nonEmptyId),
	sceneId: opt(nonEmptyId),
}
const notification = union([
	obj({ ...fields, kind: oneOf(['confirm', 'attention']), itemId: nonEmptyId }),
	obj({
		...fields,
		kind: oneOf(['chapter_ready', 'work_done']),
		itemId: opt(nonEmptyId),
	}),
])
export const crewAlertEventSchema = obj({
	type: lit('crew.alert'),
	payload: notification,
})
export type CrewAlertEvent = Static<typeof crewAlertEventSchema>
export const crewAlertEvent = compile(crewAlertEventSchema)

const status = oneOf([
	'pending',
	'in_progress',
	'resolved',
	'cancelled',
	'superseded',
	'expired',
	'published',
])
const resolution = obj({
	status,
	route: routeSchema,
	resultRoute: opt(routeSchema),
})
export type AlertResolution = Static<typeof resolution>
const entry = obj({
	...fields,
	kind: oneOf(['confirm', 'attention', 'chapter_ready', 'work_done']),
	itemId: opt(nonEmptyId),
	readAt: nullable(time),
	status,
	resultRoute: opt(routeSchema),
})
export type AlertEntry = Static<typeof entry>
const group = obj({
	workId,
	title: str(),
	coverRef: nullable(str()),
	pendingCount: time,
	unreadCount: time,
	pending: arr(entry),
	processed: arr(entry),
})
const identity = obj({ workId, alertId: nonEmptyId })
export const alertCommands = {
	'crew.alerts': {
		input: obj({
			workId: opt(workId),
			cursor: opt(nonEmptyId),
			limit: opt(int({ minimum: 1 })),
		}),
		output: obj({
			groups: arr(group),
			unreadCount: time,
			nextCursor: nullable(str()),
		}),
	},
	'crew.alert.resolve': { input: identity, output: resolution },
	'crew.alert.read': {
		input: union([identity, obj({ all: lit(true), workId: opt(workId) })]),
		output: obj({ updated: time }),
	},
}
