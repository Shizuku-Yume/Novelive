/**
 * Metric diff math for `pnpm eval compare`.
 *
 * Pure functions over the report schema of tools/eval/types.ts: absolute and
 * relative differences per stage/chapter/sample, null-safe for metrics absent
 * on either side. See spec §5.
 */

import type {
	ChapterMetrics,
	OrchestrationMetrics,
	ReportStage,
	SampleMetrics,
	StageMetrics,
} from '../types'
import { REPORT_STAGES } from '../types'

/** Numeric metric keys shared by every stage bucket, in display order. */
export const STAGE_METRIC_KEYS = [
	'inputTokens',
	'outputTokens',
	'cacheReadTokens',
	'cacheWriteTokens',
	'textRequests',
	'imageRequests',
	'images',
	'wallClockMs',
	'costUsd',
	'cacheHitRate',
	'firstPassRate',
	'verifyRejectionRate',
	'repairTurnsMean',
	'revisionFixRate',
	'reviewRoundsMean',
	'visualAuditFirstPassRate',
] as const satisfies readonly (keyof StageMetrics)[]

export type StageMetricKey = (typeof STAGE_METRIC_KEYS)[number]

const RATE_KEYS: Record<string, true> = {
	cacheHitRate: true,
	firstPassRate: true,
	verifyRejectionRate: true,
	revisionFixRate: true,
	visualAuditFirstPassRate: true,
}

/** A rate metric (0–1 ratio); its diff is a delta in percentage points. */
export function isRateMetric(key: StageMetricKey) {
	return key in RATE_KEYS
}

/** One metric comparison: absolute and relative difference, null-safe. */
export type MetricDiff = {
	metric: StageMetricKey
	/** Baseline value; null when the baseline did not record it. */
	a: number | null
	/** Candidate value; null when the candidate did not record it. */
	b: number | null
	/** b − a; null when either side is missing. */
	delta: number | null
	/**
	 * (b − a) / a as a ratio (0.1 = +10%); null when either side is missing
	 * or the baseline is 0. For rate metrics this is still the ratio of the
	 * rates; consumers usually display `delta` (percentage points) instead.
	 */
	ratioDelta: number | null
}

/** Absolute/relative difference of two nullable metric values. */
export type ValueDiff = Omit<MetricDiff, 'metric'>

export function diffValue(a: number | null, b: number | null): ValueDiff {
	if (a === null || b === null) return { a, b, delta: null, ratioDelta: null }
	const delta = b - a
	return { a, b, delta, ratioDelta: a !== 0 ? delta / a : null }
}

/** Diff of one metric bucket; the severity counts are handled separately. */
export function diffStageMetrics(
	a: StageMetrics,
	b: StageMetrics,
): MetricDiff[] {
	return STAGE_METRIC_KEYS.map((metric) => ({
		metric,
		...diffValue(a[metric], b[metric]),
	}))
}

export type SeverityDiff = {
	severity: 'blocker' | 'major' | 'minor'
	a: number | null
	b: number | null
	delta: number | null
}

export function diffReviewIssues(
	a: StageMetrics,
	b: StageMetrics,
): SeverityDiff[] {
	return (['blocker', 'major', 'minor'] as const).map((severity) => {
		const av = a.reviewIssuesBySeverity?.[severity] ?? null
		const bv = b.reviewIssuesBySeverity?.[severity] ?? null
		return {
			severity,
			a: av,
			b: bv,
			delta: av !== null && bv !== null ? bv - av : null,
		}
	})
}

export type AssetDiffMetric =
	| 'total'
	| 'placeholder'
	| 'placeholderRate'
	| 'failed'
	| 'stale'
	| 'needsAttention'
	| 'assetsNeedingAttention'

export type AssetDiff = ValueDiff & { metric: AssetDiffMetric }

const ASSET_KEYS: readonly AssetDiffMetric[] = [
	'total',
	'placeholder',
	'placeholderRate',
	'failed',
	'stale',
	'needsAttention',
	'assetsNeedingAttention',
]

export function diffAssets(
	a: SampleMetrics['assets'],
	b: SampleMetrics['assets'],
): AssetDiff[] {
	return ASSET_KEYS.map((metric) => ({
		metric,
		...diffValue(a[metric], b[metric]),
	}))
}

/** Orchestration metric keys compared in compare.json/compare.md. */
export const ORCHESTRATION_METRIC_KEYS = [
	'totalRuns',
	'okRuns',
	'partialRuns',
	'escalatedRuns',
	'interruptedRuns',
	'okRate',
	'partialRate',
	'retryEvents',
	'duplicateScopeRuns',
	'runLatencyP50Ms',
	'runLatencyP95Ms',
	'costPerChapterUsd',
] as const satisfies readonly (keyof OrchestrationMetrics)[]

export type OrchestrationMetricKey = (typeof ORCHESTRATION_METRIC_KEYS)[number]

export type OrchestrationDiff = ValueDiff & { metric: OrchestrationMetricKey }

/** Rate metrics among the orchestration keys (0–1 ratios, pp deltas). */
const ORCHESTRATION_RATE_KEYS: Record<string, true> = {
	okRate: true,
	partialRate: true,
}

export function isOrchestrationRateMetric(key: OrchestrationMetricKey) {
	return key in ORCHESTRATION_RATE_KEYS
}

/**
 * Per-key diffs of one orchestration bucket pair. Either side may be null
 * or undefined (legacy databases, crashed samples): every diff then carries
 * null values, never a crash. `runDurationsMs` is raw material for pooled
 * percentiles, not a display metric — excluded here.
 */
export function diffOrchestration(
	a: OrchestrationMetrics | null | undefined,
	b: OrchestrationMetrics | null | undefined,
): OrchestrationDiff[] {
	return ORCHESTRATION_METRIC_KEYS.map((metric) => ({
		metric,
		...diffValue(a?.[metric] ?? null, b?.[metric] ?? null),
	}))
}

export type StageDiffRow = {
	stage: ReportStage
	/** Both sides recorded the stage: per-metric diffs. */
	metrics: MetricDiff[] | null
	/** True when exactly one side recorded the stage. */
	oneSided: 'a-only' | 'b-only' | null
	reviewIssues: SeverityDiff[] | null
}

/**
 * Per-stage table rows for one pair of buckets: stages present in either
 * input, in canonical pipeline order followed by any extra keys.
 */
export function diffStageBuckets(
	a: Partial<Record<ReportStage, StageMetrics>>,
	b: Partial<Record<ReportStage, StageMetrics>>,
): StageDiffRow[] {
	const keys = new Set<ReportStage>([
		...(Object.keys(a) as ReportStage[]),
		...(Object.keys(b) as ReportStage[]),
	])
	const ordered = [
		...REPORT_STAGES.filter((stage) => keys.has(stage)),
		...[...keys].filter((stage) => !REPORT_STAGES.includes(stage)),
	]
	return ordered.map((stage) => {
		const left = a[stage]
		const right = b[stage]
		return {
			stage,
			metrics: left && right ? diffStageMetrics(left, right) : null,
			oneSided: left && right ? null : left ? 'a-only' : 'b-only',
			reviewIssues: left && right ? diffReviewIssues(left, right) : null,
		}
	})
}

export type ChapterDiff = {
	chapterId: string
	presence: 'both' | 'a-only' | 'b-only'
	total: MetricDiff[] | null
	byStage: StageDiffRow[]
}

/**
 * Per-chapter diffs; chapters present in either sample, ordered by first
 * appearance in the baseline, then the candidate.
 */
export function diffChapters(
	a: ChapterMetrics[],
	b: ChapterMetrics[],
): ChapterDiff[] {
	const order: string[] = []
	for (const list of [a, b])
		for (const chapter of list)
			if (!order.includes(chapter.chapterId)) order.push(chapter.chapterId)
	return order.map((chapterId) => {
		const left = a.find((chapter) => chapter.chapterId === chapterId)
		const right = b.find((chapter) => chapter.chapterId === chapterId)
		return {
			chapterId,
			presence: left && right ? 'both' : left ? 'a-only' : 'b-only',
			total: left && right ? diffStageMetrics(left.total, right.total) : null,
			byStage: diffStageBuckets(left?.byStage ?? {}, right?.byStage ?? {}),
		}
	})
}

export type SampleDiff = {
	sampleId: string
	presence: 'both' | 'a-only' | 'b-only'
	statusA: SampleMetrics['status'] | null
	statusB: SampleMetrics['status'] | null
	/** Driver crash messages per side; null when the side did not crash. */
	errorA: string | null
	errorB: string | null
	total: MetricDiff[] | null
	byStage: StageDiffRow[]
	byChapter: ChapterDiff[]
	assets: AssetDiff[] | null
	/** Per-sample orchestration-health diffs; null when not both present. */
	orchestration: OrchestrationDiff[] | null
	runWallClockMs: ValueDiff | null
}

export function diffSamples(
	a: Record<string, SampleMetrics>,
	b: Record<string, SampleMetrics>,
): SampleDiff[] {
	const ids = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()
	return ids.map((sampleId) => {
		const left = a[sampleId]
		const right = b[sampleId]
		return {
			sampleId,
			presence: left && right ? 'both' : left ? 'a-only' : 'b-only',
			statusA: left?.status ?? null,
			statusB: right?.status ?? null,
			errorA: left?.error ?? null,
			errorB: right?.error ?? null,
			total: left && right ? diffStageMetrics(left.total, right.total) : null,
			byStage: diffStageBuckets(left?.byStage ?? {}, right?.byStage ?? {}),
			byChapter: diffChapters(left?.byChapter ?? [], right?.byChapter ?? []),
			assets: left && right ? diffAssets(left.assets, right.assets) : null,
			orchestration:
				left &&
				right &&
				(left.orchestration != null || right.orchestration != null)
					? diffOrchestration(left.orchestration, right.orchestration)
					: null,
			runWallClockMs:
				left && right
					? diffValue(left.runWallClockMs, right.runWallClockMs)
					: null,
		}
	})
}

/** Number formatting shared by compare.md and tests: fixed-point trimming. */
export function formatMetricValue(
	metric: StageMetricKey,
	value: number | null,
): string {
	if (value === null) return '—'
	if (isRateMetric(metric)) return `${(value * 100).toFixed(1)}%`
	if (metric === 'costUsd') return `$${value.toFixed(2)}`
	if (metric === 'wallClockMs') return `${(value / 1000).toFixed(1)}s`
	return String(Math.round(value))
}

export function formatMetricDelta(
	metric: StageMetricKey,
	diff: Pick<MetricDiff, 'delta' | 'ratioDelta'>,
): string {
	if (diff.delta === null) return '—'
	const sign = diff.delta > 0 ? '+' : ''
	if (isRateMetric(metric)) return `${sign}${(diff.delta * 100).toFixed(1)}pp`
	if (metric === 'costUsd') return `${sign}$${diff.delta.toFixed(2)}`
	if (metric === 'wallClockMs') {
		const ratio =
			diff.ratioDelta !== null
				? ` (${sign}${(diff.ratioDelta * 100).toFixed(1)}%)`
				: ''
		return `${sign}${(diff.delta / 1000).toFixed(1)}s${ratio}`
	}
	const ratio =
		diff.ratioDelta !== null
			? ` (${sign}${(diff.ratioDelta * 100).toFixed(1)}%)`
			: ''
	return `${sign}${Math.round(diff.delta)}${ratio}`
}
