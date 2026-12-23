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
import { entityId, workId } from '@novelive/format/model'
import { nonEmptyId, objectRefSchema } from './refs'
import { sourceCitationSchema } from './source'

export const outlineBaseSchema = obj({
	workId,
	outlineRevision: int({ minimum: 1 }),
})
const node = {
	workId,
	kind: oneOf(['volume', 'work', 'chapter']),
	id: entityId,
}
const chapter = { workId, chapterId: entityId }
const participation = { workId, participatesInAdaptation: bool() }
export const outlineSelectionSchema = obj({
	baseRevisions: arr(outlineBaseSchema, { minItems: 1 }),
	renames: opt(arr(obj({ ...node, title: nonEmptyId }))),
	moves: opt(arr(obj({ ...node, afterId: nullable(entityId) }))),
	participation: opt(
		arr(
			union([
				obj({ ...participation, chapterId: entityId }),
				obj({ ...participation, chapterIds: arr(entityId, { minItems: 1 }) }),
				obj({ ...participation, volumeId: entityId }),
			]),
		),
	),
	changes: opt(
		arr(
			union([
				obj({
					...chapter,
					kind: lit('split'),
					before: sourceCitationSchema,
					newChapterId: entityId,
					title: nonEmptyId,
				}),
				obj({
					...chapter,
					kind: lit('merge'),
					nextChapterId: entityId,
					title: opt(nonEmptyId),
				}),
				obj({
					...chapter,
					kind: lit('splitVolume'),
					volumeId: entityId,
					title: nonEmptyId,
				}),
				obj({
					workId,
					kind: lit('mergeVolumes'),
					volumeId: entityId,
					nextVolumeId: entityId,
				}),
				obj({
					workId,
					kind: lit('moveBoundary'),
					volumeId: entityId,
					chapterId: entityId,
				}),
				obj({
					workId,
					kind: lit('exclude'),
					chapterIds: arr(entityId, { minItems: 1 }),
				}),
				obj({ workId, kind: lit('excludeVolume'), volumeId: entityId }),
				obj({ workId, kind: lit('restoreOriginal') }),
			]),
		),
	),
})
export type OutlineSelection = Static<typeof outlineSelectionSchema>

const chapterRow = obj({
	...chapter,
	volumeId: entityId,
	seq: int(),
	title: str(),
	revision: int(),
	participatesInAdaptation: bool(),
	paragraphCount: int(),
	published: bool(),
	citation: opt(sourceCitationSchema),
	/** 资料员整理的本章剧情。 */
	summary: opt(str()),
})
export const outlineSnapshotSchema = obj({
	workId,
	/** 资料员整理的全卷梗概与主要人物。 */
	overview: opt(str()),
	cast: opt(arr(str())),
	baseRevisions: arr(outlineBaseSchema),
	total: int(),
	nextCursor: nullable(str()),
	volumes: arr(obj({ volumeId: entityId, title: str(), workIds: arr(workId) })),
	works: arr(obj({ workId, title: str(), volumeId: entityId })),
	chapters: arr(chapterRow),
	original: arr(
		obj({ ...chapter, title: str(), volumeId: entityId, seq: int() }),
	),
	playerChapterIds: arr(entityId),
	firstChapterId: nullable(entityId),
	adaptationCount: int(),
	draft: nullable(outlineSelectionSchema),
})
export type OutlineSnapshot = Static<typeof outlineSnapshotSchema>
export const stageKinds = [
	'import',
	'outline',
	'illustrations',
	'style',
	'characters',
	'first_chapter',
	'production',
] as const
export const outlineCommands = {
	'workflow.outline.propose': {
		input: obj({ workId }),
		output: obj({ proposalId: nonEmptyId, itemId: nonEmptyId }),
	},
	'workflow.outline.get': {
		input: obj({
			workId,
			volumeId: opt(entityId),
			cursor: opt(nonEmptyId),
			limit: opt(int({ minimum: 1 })),
		}),
		output: outlineSnapshotSchema,
	},
	'workflow.outline.draft': {
		input: obj({
			workId,
			itemId: nonEmptyId,
			selection: nullable(outlineSelectionSchema),
		}),
		output: outlineSnapshotSchema,
	},
	'workflow.stage.get': {
		input: obj({ workId }),
		output: obj({
			workId,
			stages: arr(
				obj({
					stepId: oneOf(stageKinds),
					order: int(),
					applicable: bool(),
					status: oneOf(['future', 'current', 'completed', 'skipped']),
					results: arr(objectRefSchema),
					editable: arr(str()),
				}),
			),
		}),
	},
}
