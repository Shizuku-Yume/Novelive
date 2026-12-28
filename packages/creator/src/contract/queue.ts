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
import { entityId, workId } from '@novelive/format/model'
import { nonEmptyId } from './refs'

export const queuedWorkStateSchema = oneOf([
	'queued',
	'running',
	'paused',
	'waiting_confirm',
	'needs_attention',
	'done',
])
export const resumeRefSchema = obj({
	taskId: nonEmptyId,
	executionId: nonEmptyId,
	sessionId: nullable(str()),
	tailEntryId: nullable(str()),
	reason: nullable(str()),
	lastResult: nullable(str()),
	resumeRef: nullable(str()),
	chapterId: opt(str()),
	requestKey: opt(str()),
	requestKind: opt(oneOf(['text', 'image'])),
	manualImage: opt(bool()),
	requestLabel: opt(str()),
	requestDetail: opt(str()),
	resultUnknown: opt(bool()),
})
export type ResumeRef = Static<typeof resumeRefSchema>
export const crewQueueSnapshotSchema = obj({
	slotState: oneOf(['idle', 'running']),
	activeWorkId: nullable(str()),
	entries: arr(
		obj({
			workId: nonEmptyId,
			title: opt(str()),
			priority: int(),
			enqueuedAt: int({ minimum: 0 }),
			state: queuedWorkStateSchema,
			reason: opt(str()),
			issueKind: opt(lit('placeholder')),
			order: int(),
			manualStop: bool(),
			eligible: bool(),
			blockingItemIds: arr(nonEmptyId),
			resumeRefs: arr(resumeRefSchema),
			activeTaskIds: arr(nonEmptyId),
			revision: int(),
			resumeRequired: bool(),
			canResume: bool(),
			productionRequested: bool(),
		}),
	),
})
export type CrewQueueSnapshotDto = Static<typeof crewQueueSnapshotSchema>
export const queueCommands = {
	'crew.queue': { input: obj({}), output: crewQueueSnapshotSchema },
	'crew.prioritize': {
		input: obj({ workId, preemptActive: bool() }),
		output: crewQueueSnapshotSchema,
	},
	'crew.queue.reorder': {
		input: obj({
			workId,
			afterWorkId: nullable(workId),
			expectedRevision: int(),
		}),
		output: crewQueueSnapshotSchema,
	},
	'workflow.chapter.setPriority': {
		input: obj({
			workId,
			chapterId: entityId,
			priority: bool(),
			expectedRevision: int(),
		}),
		output: obj({
			workId,
			chapterId: entityId,
			priorityOrder: nullable(int()),
			revision: int(),
			queue: crewQueueSnapshotSchema,
		}),
	},
	'crew.request.retry': {
		input: obj({ workId, requestKey: nonEmptyId, executionId: nonEmptyId }),
		output: crewQueueSnapshotSchema,
	},
}
export const queueEventSchemas = {
	'crew.queueChanged': obj({
		type: lit('crew.queueChanged'),
		payload: crewQueueSnapshotSchema,
	}),
}
