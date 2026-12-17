import {
	arr,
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
import { illustrationSchema } from './items'
import { outlineSelectionSchema } from './outline'
import { crewQueueSnapshotSchema } from './queue'
import { contentRefSchema, nonEmptyId, objectRefSchema } from './refs'
import { routeSchema } from './routes'

export const decisionSelectionSchema = union([
	outlineSelectionSchema,
	obj({ illustrations: arr(illustrationSchema) }),
	obj({
		assetId: nonEmptyId,
		candidateId: nonEmptyId,
		styleRef: opt(contentRefSchema),
	}),
	obj({ publicationId: nonEmptyId }),
	obj({
		batchId: nonEmptyId,
		choice: oneOf(['execute', 'restart_new', 'finish_old']),
	}),
	obj({
		assetId: nonEmptyId,
		failedAttemptId: nonEmptyId,
		planRevision: nonEmptyId,
	}),
	obj({ differenceIds: arr(nonEmptyId, { minItems: 1 }) }),
])
export type DecisionSelection = Static<typeof decisionSelectionSchema>
export const resolutionInputSchema = obj({
	workId,
	proposalId: nonEmptyId,
	decision: oneOf(['approve', 'reject', 'return']),
	reason: opt(str()),
	decisionId: nonEmptyId,
	itemId: nonEmptyId,
	gateId: opt(nonEmptyId),
	partId: opt(nonEmptyId),
	target: objectRefSchema,
	expectedRevision: union([int({ minimum: 0 }), nonEmptyId]),
	selection: opt(decisionSelectionSchema),
	sourceEntryId: opt(nonEmptyId),
})
export type ResolutionInput = Static<typeof resolutionInputSchema>
export const decisionState = oneOf([
	'claimed',
	'written',
	'waiting',
	'held',
	'queued',
	'running',
	'executed',
	'rejected',
	'returned',
	'unknown',
])
export const decisionReceiptSchema = obj({
	workId,
	decisionId: nonEmptyId,
	proposalId: nonEmptyId,
	itemId: nonEmptyId,
	partId: opt(nonEmptyId),
	decision: oneOf(['approve', 'reject', 'return']),
	acceptedSelection: nullable(decisionSelectionSchema),
	// 只有本人对这份提案做过决定才有历史；其他途径处理素材的回执不代表批准。
	history: opt(
		obj({
			reason: opt(str()),
			asset: opt(str()),
			candidateNumber: opt(int({ minimum: 1 })),
		}),
	),
	writes: arr(objectRefSchema),
	status: decisionState,
	summary: str(),
	remainingItemIds: arr(nonEmptyId),
	executionIds: arr(nonEmptyId),
	queue: crewQueueSnapshotSchema,
	resultRoute: routeSchema,
})
export type DecisionReceipt = Static<typeof decisionReceiptSchema>
export const decisionCommands = {
	'crew.decisions': {
		input: obj({ workId, proposalIds: arr(nonEmptyId, { uniqueItems: true }) }),
		output: arr(decisionReceiptSchema),
	},
	'crew.decision': {
		input: obj({ workId, decisionId: nonEmptyId }),
		output: decisionReceiptSchema,
	},
}
export const decisionEventSchemas = {
	'crew.decisionChanged': obj({
		type: lit('crew.decisionChanged'),
		payload: obj({
			workId,
			decisionId: nonEmptyId,
			status: decisionState,
			resultRoute: routeSchema,
		}),
	}),
}
