import {
	arr,
	compile,
	int,
	lit,
	nullable,
	obj,
	oneOf,
	opt,
	type Schema,
	type Static,
	str,
	union,
} from '@earendil-works/pi-schema'
import { chapterStepSchema, entityId } from '@novelive/format/model'
import { workVolumeLinkSchema } from './import'
import { crewRoleSchema } from './refs'

const text = str({ minLength: 1 })
const count = int({ minimum: 0 })

export const usageOrigins = [
	'production',
	'chat',
	'bulletin',
	'story',
	'style',
	'editor',
	'sample',
] as const
export type UsageOrigin = (typeof usageOrigins)[number]

const counters = {
	requestCount: count,
	inputTokens: count,
	outputTokens: count,
	cacheReadTokens: count,
	imageCount: count,
}

export const productionUsageSchema = obj({
	...counters,
	origin: nullable(oneOf(usageOrigins)),
	cacheWriteTokens: nullable(count),
	unreported: opt(lit(true)),
	requestKey: text,
	kind: oneOf(['text', 'image']),
	link: nullable(workVolumeLinkSchema),
	chapterId: nullable(text),
	taskId: nullable(text),
	sessionId: nullable(text),
	role: crewRoleSchema,
	at: count,
	phase: union([
		oneOf(['import', 'preview', 'synthesize', 'chat']),
		chapterStepSchema,
	]),
	model: text,
	provider: opt(str()),
	connection: opt(str()),
})
export type ProductionUsage = Static<typeof productionUsageSchema>

// 用量统计里读不了的工程只报机器原因：UI 按枚举本地化，
// 后端绝不把简体中文句子写进 contract。
const unreadableProjectReasons = ['moved', 'unreadable'] as const
export type UnreadableProjectReason = (typeof unreadableProjectReasons)[number]

// App-scoped liveness signal for the usage panel (USG-2 / IPC-05): emitted
// whenever a usage row is recorded, coalesced by the runtime within a few
// seconds; `at` is the epoch-ms of the newest recorded row. Consumers refetch
// `usage.list` / `usage.workSpend` on arrival — the event carries no rows.
export const usageRecordedEventSchema = obj({
	type: lit('usage.recorded'),
	payload: obj({
		workId: opt(entityId),
		at: int({ minimum: 0 }),
	}),
})
export type UsageRecordedEvent = Static<typeof usageRecordedEventSchema>
export const usageRecordedEvent = compile(usageRecordedEventSchema)

export const usageEventSchemas = {
	'usage.recorded': usageRecordedEventSchema,
} as const satisfies Record<string, Schema>

const filter = obj({
	workId: opt(entityId),
	model: opt(text),
	// Epoch milliseconds; the upper bound is exclusive.
	since: opt(count),
	until: opt(count),
	groupBy: opt(oneOf(['work', 'chapter', 'model', 'role', 'origin'])),
	interval: opt(oneOf(['day', 'week', 'month'])),
})
const dimension = { groupKey: nullable(text), workId: opt(text) }
// Token 数值是已报告的小计；调用数仍包含未报告的下发。
const aggregateCounters = {
	...counters,
	cacheWriteTokens: count,
	totalInputTokens: count,
	missingCacheWriteRequestCount: opt(int({ minimum: 1 })),
	unreportedRequestCount: opt(int({ minimum: 1 })),
}
const report = obj({
	workId: opt(entityId),
	totals: obj(aggregateCounters),
	groups: arr(obj({ ...dimension, ...aggregateCounters })),
	buckets: arr(
		obj({ ...dimension, since: count, until: count, ...aggregateCounters }),
	),
	records: arr(obj({ id: text, usage: productionUsageSchema })),
	staleAssets: arr(obj({ workId: str(), assetKey: str() })),
	unreadableProjects: arr(
		obj({
			projectId: str(),
			reason: oneOf(unreadableProjectReasons),
			title: opt(str()),
			directory: opt(str()),
		}),
	),
})

export const usageCommands = {
	'usage.list': { input: filter, output: report },
	'usage.workSpend': { input: filter, output: report },
	// Asset reference scan of published chapters: how many scenes of how
	// many chapters use one asset key. Powers the cascade warning of the
	// shared regenerate flow (base images referenced in many places).
	'usage.assetRefs': {
		input: obj({ workId: str(), assetId: str() }),
		output: obj({
			sceneCount: int({ minimum: 0 }),
			chapterCount: int({ minimum: 0 }),
			firstChapterIndex: opt(int({ minimum: 1 })),
		}),
	},
}
