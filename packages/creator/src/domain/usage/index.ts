import type { CommandInput, CommandOutput } from '../../contract'
import type { ProductionUsage } from '../../contract/usage'

export { bookUsage, usageStep } from './book'
export {
	chapterPictureDemand,
	chaptersUsingPicture,
	effectivePictureIds,
	needsPainting,
	picturePrompt,
	resumablePicture,
} from './picture-demand'
export { pictureForecast, savePictureForecast } from './picture-forecast'
export { inspectPictureRange, originalPictureRange } from './picture-range'

type Report = CommandOutput<'usage.list'>
type Filter = CommandInput<'usage.list'>
type Counts = Report['totals']

function empty(): Counts {
	return {
		requestCount: 0,
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		totalInputTokens: 0,
		imageCount: 0,
	}
}
function add(total: Counts, usage: ProductionUsage) {
	total.requestCount += usage.requestCount
	total.imageCount += usage.imageCount
	if (usage.unreported) {
		total.unreportedRequestCount =
			(total.unreportedRequestCount ?? 0) + usage.requestCount
	} else {
		total.inputTokens += usage.inputTokens
		total.outputTokens += usage.outputTokens
		total.cacheReadTokens += usage.cacheReadTokens
		total.cacheWriteTokens += usage.cacheWriteTokens ?? 0
		total.totalInputTokens +=
			usage.inputTokens + usage.cacheReadTokens + (usage.cacheWriteTokens ?? 0)
		if (usage.cacheWriteTokens === null && usage.kind === 'text')
			total.missingCacheWriteRequestCount =
				(total.missingCacheWriteRequestCount ?? 0) + usage.requestCount
	}
}

// Local calendar arithmetic, not multiples of 24 hours (DST).
function bounds(at: number, filter: Filter) {
	const date = new Date(at)
	date.setHours(0, 0, 0, 0)
	if (filter.interval === 'month') date.setDate(1)
	if (filter.interval === 'week')
		date.setDate(date.getDate() - ((date.getDay() + 6) % 7))
	const since = Math.max(date.getTime(), filter.since ?? 0)
	if (filter.interval === 'month') date.setMonth(date.getMonth() + 1)
	else date.setDate(date.getDate() + (filter.interval === 'week' ? 7 : 1))
	return {
		since,
		until: Math.min(date.getTime(), filter.until ?? Number.MAX_SAFE_INTEGER),
	}
}

export function aggregateUsage(
	records: Report['records'],
	filter: Filter = {},
) {
	const totals = empty()
	const groups = new Map<string, Report['groups'][number]>()
	const buckets = new Map<string, Report['buckets'][number]>()
	for (const { usage } of records) {
		const workId = usage.link?.workId
		const dimension =
			filter.groupBy === 'chapter'
				? { workId, groupKey: usage.chapterId }
				: {
						groupKey:
							filter.groupBy === 'model'
								? usage.model
								: filter.groupBy === 'role'
									? usage.role
									: filter.groupBy === 'origin'
										? usage.origin
										: (workId ?? null),
					}
		const key = JSON.stringify(dimension)
		const group = groups.get(key) ?? { ...dimension, ...empty() }
		add(group, usage)
		groups.set(key, group)
		const range = bounds(usage.at, filter)
		const bucketKey = `${range.since}:${key}`
		const bucket = buckets.get(bucketKey) ?? {
			...dimension,
			...range,
			...empty(),
		}
		add(bucket, usage)
		buckets.set(bucketKey, bucket)
		add(totals, usage)
	}
	return {
		totals,
		groups: [...groups.values()],
		buckets: [...buckets.values()].sort((a, b) => a.since - b.since),
	}
}

// Standalone samples are never attributed to a real work.
export const sampleWorkId = '00000000-0000-4000-8000-000000000025'
export const sampleDirectory = 'writer-samples'
