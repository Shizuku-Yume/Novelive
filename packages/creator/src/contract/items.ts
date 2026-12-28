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
} from '@earendil-works/pi-schema'
import { workId } from '@novelive/format/model'
import {
	contentRefSchema,
	decisionRefSchema,
	nonEmptyId,
	objectRefSchema,
} from './refs'
import { routeSchema } from './routes'
import { sourceCitationSchema } from './source'

const status = oneOf(['open', 'in_progress', 'resolved', 'superseded'])
export const crewItemSchema = obj({
	workId,
	itemId: nonEmptyId,
	sourceKind: nonEmptyId,
	sourceId: nonEmptyId,
	status,
	priority: int(),
	createdAt: int(),
	blockingScope: oneOf([
		'none',
		'work',
		'chapter',
		'asset',
		'task',
		'production',
	]),
	blockedIds: arr(nonEmptyId),
	target: objectRefSchema,
	reason: str(),
	impact: str(),
	issueKind: opt(lit('placeholder')),
	invalidImage: opt(bool()),
	imageDeliveryUnknown: opt(
		obj({ requestKey: nonEmptyId, executionId: nonEmptyId }),
	),
	ownerRoute: routeSchema,
	actions: arr(str()),
	proposalId: opt(nonEmptyId),
	gateId: opt(nonEmptyId),
	partId: opt(nonEmptyId),
	sessionId: opt(nonEmptyId),
	chapterId: opt(nonEmptyId),
	groupId: opt(nonEmptyId),
	failedAttemptId: opt(nonEmptyId),
	resultRoute: opt(routeSchema),
	supersededBy: opt(nonEmptyId),
	decisionRef: opt(decisionRefSchema),
	/** 事项说的那张图；只有列表带。 */
	picture: opt(obj({ cachePath: nonEmptyId, portrait: bool() })),
})
export type CrewItem = Static<typeof crewItemSchema>
export const gatePartSchema = obj({
	partId: nonEmptyId,
	kind: nonEmptyId,
	required: bool(),
	proposalId: opt(nonEmptyId),
	target: objectRefSchema,
	resultRevision: int(),
	resultRef: opt(objectRefSchema),
	adoptedRef: opt(contentRefSchema),
	styleRef: opt(contentRefSchema),
	inspection: oneOf(['pending', 'passed', 'skipped', 'failed']),
	status: oneOf(['preparing', 'ready', 'accepted', 'returned', 'superseded']),
	characterId: opt(nonEmptyId),
	outfitId: opt(nonEmptyId),
	publicationId: opt(nonEmptyId),
	decisionRef: opt(decisionRefSchema),
	candidates: arr(
		obj({
			candidateId: nonEmptyId,
			groupId: nonEmptyId,
			assetId: nonEmptyId,
			cachePath: opt(str()),
			inspection: opt(oneOf(['pending', 'passed', 'failed'])),
			note: opt(str()),
		}),
	),
})
export type GatePart = Static<typeof gatePartSchema>
export const illustrationSchema = obj({
	illustrationId: nonEmptyId,
	keep: bool(),
	use: opt(str()),
	category: opt(str()),
	note: opt(str()),
})
const edge = int({ minimum: 0, maximum: 1000 })
export const illustrationSubjectSchema = obj({
	id: nonEmptyId,
	box: opt(obj({ top: edge, left: edge, bottom: edge, right: edge })),
})
export const illustratedSourceSchema = obj({
	illustrationId: nonEmptyId,
	cachePath: opt(str()),
	chapterTitle: opt(str()),
	keep: bool(),
	use: str(),
	category: str(),
	note: str(),
	citation: opt(sourceCitationSchema),
	chapterId: opt(nonEmptyId),
	volumeId: opt(nonEmptyId),
	sceneIds: arr(nonEmptyId),
	screenedBy: opt(oneOf(['archivist', 'user'])),
	// 图里画的是谁或哪里；框按整图 0–1000 归一。
	subjects: opt(arr(illustrationSubjectSchema)),
})
export type IllustratedSource = Static<typeof illustratedSourceSchema>
export const itemCommands = {
	'crew.items': {
		input: obj({
			workId,
			status: opt(status),
			chapterId: opt(nonEmptyId),
			sessionId: opt(nonEmptyId),
			cursor: opt(nonEmptyId),
			limit: opt(int({ minimum: 1 })),
		}),
		output: obj({
			items: arr(crewItemSchema),
			actionableCount: int(),
			nextCursor: nullable(str()),
			seq: int(),
		}),
	},
	'crew.item': {
		input: obj({ workId, itemId: nonEmptyId }),
		output: crewItemSchema,
	},
}
export const itemEventSchemas = {
	'crew.itemsChanged': obj({
		type: lit('crew.itemsChanged'),
		payload: obj({
			workId,
			seq: int(),
			changedIds: arr(nonEmptyId),
			removedIds: arr(nonEmptyId),
			actionableCount: int(),
		}),
	}),
}
