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
import { nonEmptyId as id, inputRefSchema, objectRefSchema } from './refs'

const ids = arr(id, { uniqueItems: true })
export const actions = [
	'redo_chapter',
	'resynthesize_volume',
	'restage_chapter',
	're_review_chapter',
	'batch_redraw',
	'redraw_chapter_assets',
	'redraw_character_sprites',
	'repaint',
] as const
export type ReworkAction = (typeof actions)[number]
const use = obj({ chapterId: id, sceneId: id, usage: id })
const target = obj({
	targetId: id,
	kind: id,
	inputRef: inputRefSchema,
	uses: arr(use),
	sharedUses: arr(use),
	/** 本章确认重画的图，包含共享图和所需基准；旧批次仅有全批清单。 */
	repaintIds: opt(ids),
	characterIds: ids,
	locationIds: ids,
	stale: bool(),
	failed: bool(),
	thumbnail: opt(str()),
	candidateId: opt(id),
	failedAttemptId: opt(id),
	itemId: opt(id),
	groupId: opt(id),
})
export type ReworkTarget = Static<typeof target>
const scope = {
	workId,
	chapterIds: opt(ids),
	characterIds: opt(ids),
	locationIds: opt(ids),
	assetIds: opt(ids),
	fromSeq: opt(int()),
	toSeq: opt(int()),
	staleOnly: opt(bool()),
	failedOnly: opt(bool()),
	selectedIds: opt(ids),
}
const usage = obj({ images: int(), turns: int(), preserveCurrent: bool() })
const selection = {
	workId,
	actionKind: oneOf(actions),
	targets: arr(id, { minItems: 1 }),
	reason: id,
	referenceIds: opt(ids),
	candidateId: opt(id),
	count: opt(int({ minimum: 1 })),
	chapterIds: opt(ids),
	/** repaint：只重画这些角色的立绘和表情。 */
	characterIds: opt(ids),
	/** repaint：只画还缺的（占位、没画成、过期），画好的不动。 */
	missingOnly: opt(bool()),
}
export const previewSchema = obj({
	workId,
	actionKind: oneOf(actions),
	previewRef: id,
	frozenTargets: arr(target),
	reason: id,
	referenceIds: ids,
	count: int(),
	impact: ids,
	usageRef: usage,
	/** repaint 开工时要标成过期、由配图步骤重画的图。 */
	repaintIds: opt(ids),
})
export type ReworkPreview = Static<typeof previewSchema>
const status = oneOf([
	'proposed',
	'queued',
	'running',
	'success',
	'partial_failure',
	'failed',
	'stopped',
	'stale',
])
const batch = obj({
	workId,
	batchId: id,
	proposalId: opt(id),
	status,
	targets: arr(
		obj({
			targetId: id,
			status,
			taskId: nullable(id),
			executionId: nullable(id),
			groupId: nullable(id),
			candidateIds: ids,
			outputRef: nullable(id),
			errorRef: nullable(id),
			inputRef: inputRefSchema,
		}),
	),
})
export type Batch = Static<typeof batch>
export const reworkChangedSchema = obj({
	type: lit('crew.reworkChanged'),
	payload: batch,
})
const byId = { workId, batchId: id }
export const reworkCommands = {
	'crew.rework.scope': {
		input: obj(scope),
		output: obj({ targets: arr(target), selectedIds: ids }),
	},
	'crew.rework.preview': { input: obj(selection), output: previewSchema },
	'crew.rework.propose': {
		input: obj({
			...selection,
			actionKind: oneOf([...actions, 'art.desensitize']),
			previewRef: opt(id),
			start: opt(bool()),
			itemId: opt(id),
			failedAttemptId: opt(id),
			proposedVisual: opt(id),
		}),
		output: obj({
			proposalId: id,
			batchId: opt(id),
			frozenTargets: opt(arr(target)),
			impact: opt(ids),
			usageRef: opt(usage),
			itemId: opt(id),
			failedAttemptId: opt(id),
			planRevision: opt(id),
		}),
	},
	'crew.rework.get': { input: obj(byId), output: batch },
	'crew.rework.stop': { input: obj(byId), output: batch },
	'crew.rework.retryFailed': {
		input: obj({
			...byId,
			targetIds: arr(id, { minItems: 1, uniqueItems: true }),
		}),
		output: batch,
	},
}
const key = { workId, draftId: id }
const apply = obj({
	...key,
	impactRef: id,
	choice: opt(oneOf(['restart_new', 'finish_old'])),
	redraw: opt(bool()),
	targetIds: opt(ids),
})
const task = obj({
	taskId: id,
	executionId: id,
	batchId: nullable(id),
	sessionId: nullable(id),
	inputRef: inputRefSchema,
	status: id,
})
const impact = obj({
	workId,
	impactRef: id,
	diff: arr(obj({ field: id, before: str(), after: str() })),
	successorMap: arr(obj({ originalId: id, successorId: id })),
	affectedTasks: arr(task),
	targets: arr(
		obj({
			originalId: id,
			actualId: id,
			sceneId: opt(id),
			status: id,
			steps: ids,
			inputRef: inputRefSchema,
		}),
	),
	sharedUses: arr(obj({ assetId: id, uses: arr(use) })),
	assetIds: ids,
	sceneIds: ids,
})
export type Impact = Static<typeof impact>
const receipt = obj({
	workId,
	impactRef: id,
	writes: arr(objectRefSchema),
	executions: arr(task),
	batchIds: ids,
	decision: opt(id),
	publicationId: opt(nullable(id)),
	syncPending: opt(bool()),
	ruleId: opt(id),
})
const previewCommand = { input: obj(key), output: impact }
const applyCommand = { input: apply, output: receipt }
export const impactCommands = {
	'editor.previewImpact': previewCommand,
	'workflow.stage.preview': previewCommand,
	'editor.applyDraft': applyCommand,
	'workflow.stage.apply': applyCommand,
}
