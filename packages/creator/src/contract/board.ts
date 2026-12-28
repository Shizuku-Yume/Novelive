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
import { pictureRangeSchema } from './import'
import { crewRoleSchema, nonEmptyId } from './refs'
export const totalsSchema = obj({
	total: int(),
	published: int(),
	playable: int(),
	/** 改过稿、还没重新发布的章数；游玩的仍是上一版。 */
	outdated: int(),
	needsAttention: int(),
	placeholderCount: int(),
})
export const boardSummary = {
	seq: int(),
	seriesId: entityId,
	totals: totalsSchema,
	actionableCount: int(),
	controls: obj({ stopped: bool(), resumeRequired: bool(), requested: bool() }),
	preparation: arr(obj({ stepId: str(), status: str(), scopeId: str() })),
}
export const boardStepSchema = obj({
	stepId: nonEmptyId,
	status: oneOf([
		'pending',
		'running',
		'completed',
		'waiting',
		'failed',
		'interrupted',
		'disabled',
	]),
	role: opt(crewRoleSchema),
	sessionId: opt(nonEmptyId),
	action: opt(str()),
	lastResult: opt(str()),
	issueKind: opt(lit('placeholder')),
	executionId: opt(nonEmptyId),
	planRevision: opt(str()),
	inputRevision: opt(int()),
	resumeRef: opt(str()),
})
export type BoardStep = Static<typeof boardStepSchema>
const progress = obj({ done: int(), running: int(), total: int() })
const status = oneOf([
	'pending',
	'writing',
	'reviewing',
	'directing',
	'illustrating',
	'ready',
	'published',
	'needs_attention',
])
const row = obj({
	workId,
	volumeId: entityId,
	chapterId: entityId,
	title: str(),
	seq: int(),
	revision: int(),
	priorityOrder: nullable(int()),
	status,
	steps: arr(boardStepSchema),
	paint: progress,
	inspect: progress,
	published: bool(),
	playable: bool(),
	publicationId: opt(nonEmptyId),
	placeholderCount: int(),
	itemIds: arr(nonEmptyId),
	/** 最能代表这一章的一张：本章的事件图，其次用到的地点。 */
	thumbnail: opt(obj({ assetId: nonEmptyId, cachePath: nonEmptyId })),
})
const pictureSnapshot = obj({
	min: int({ minimum: 0 }),
	max: int({ minimum: 0 }),
	drawn: int({ minimum: 0 }),
})
const forecast = obj({
	drawn: int({ minimum: 0 }),
	initial: pictureRangeSchema,
	initialDrawn: opt(int({ minimum: 0 })),
	outline: opt(pictureSnapshot),
	direction: opt(pictureSnapshot),
	min: int({ minimum: 0 }),
	max: int({ minimum: 0 }),
	overrun: bool(),
})
const count = int({ minimum: 0 })
export const boardCommands = {
	'crew.pictureForecast': { input: obj({ workId }), output: forecast },
	'crew.bookUsage': {
		input: obj({ workId }),
		output: obj({
			pictures: forecast,
			rejected: count,
			steps: arr(
				obj({
					stepId: nullable(nonEmptyId),
					customLabel: nullable(str()),
					other: bool(),
					requestCount: count,
					unreported: count,
					missingCacheWrites: count,
					totalInputTokens: count,
					outputTokens: count,
					imageCount: count,
				}),
			),
		}),
	},
	'crew.chapters': {
		input: obj({
			workId,
			volumeId: opt(entityId),
			query: opt(str()),
			status: opt(status),
			cursor: opt(nonEmptyId),
			limit: opt(int({ minimum: 1 })),
		}),
		output: obj({
			rows: arr(row),
			total: int(),
			nextCursor: nullable(str()),
			seq: int(),
		}),
	},
}
export const boardChangedSchema = obj({
	type: lit('crew.boardChanged'),
	payload: obj({
		workId,
		seq: int(),
		chapterIds: arr(nonEmptyId),
		changedScopes: arr(str()),
		totals: totalsSchema,
	}),
})
