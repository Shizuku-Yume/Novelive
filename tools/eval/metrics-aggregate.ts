/**
 * Metric aggregation primitives for the evaluation harness: SQLite row
 * shapes, usage accumulators, and the cross-bucket merge shared by
 * `collectMetrics` (per-run totals) and `pnpm eval merge` (cross-part
 * totals). Everything here is deterministic and offline.
 */
import type { AgentRateCounts, StageMetrics } from './types'

/* ------------------------------------------------------------------ *
 * SQLite row shapes (raw; STRICT tables yield number | bigint | null)
 * ------------------------------------------------------------------ */

export type SqlValue = string | number | bigint | null

export type UsageRow = {
	usage_id: SqlValue
	at: SqlValue
	purpose: SqlValue
	usage_input: SqlValue
	usage_output: SqlValue
	usage_cache_read: SqlValue
	usage_cache_write: SqlValue
	image_count: SqlValue
	cost_usd: SqlValue
	cost_priced: SqlValue
}

export type RunRow = {
	run_id: SqlValue
	kind: SqlValue
	ref: SqlValue
	started_at: SqlValue
	ended_at: SqlValue
}

export type AssetRow = {
	status: SqlValue
}

export type AgentRunRow = {
	run_id: SqlValue
	stage: SqlValue
	chapter_id: SqlValue
	scope_key: SqlValue
	status: SqlValue
	started_at: SqlValue
	ended_at: SqlValue
}

export function text(value: SqlValue): string | null {
	if (value === null) return null
	return typeof value === 'bigint' ? String(value) : String(value)
}

export function num(value: SqlValue): number {
	if (value === null) return 0
	return Number(value)
}

/* ------------------------------------------------------------------ *
 * Metric aggregation
 * ------------------------------------------------------------------ */

/**
 * Numerator/denominator counts behind every nullable agent ratio and mean.
 * Cross-bucket aggregation sums these counts first and derives the ratio
 * from the merged counts — averaging already-finalized per-bucket rates
 * would weight every bucket equally regardless of how many runs, verdicts
 * or audits it represents (spec finding F9).
 */
export type AgentCounts = AgentRateCounts

export function emptyAgentCounts(): AgentCounts {
	return {
		firstPassRuns: 0,
		finishRuns: 0,
		verifyAccepted: 0,
		verifyRejected: 0,
		repairTurns: 0,
		reviewRounds: 0,
		fixFixed: 0,
		fixTotal: 0,
		visualFirst: 0,
		visualTotal: 0,
		runs: 0,
	}
}

export function mergeAgentCounts(target: AgentCounts, source: AgentCounts) {
	target.firstPassRuns += source.firstPassRuns
	target.finishRuns += source.finishRuns
	target.verifyAccepted += source.verifyAccepted
	target.verifyRejected += source.verifyRejected
	target.repairTurns += source.repairTurns
	target.reviewRounds += source.reviewRounds
	target.fixFixed += source.fixFixed
	target.fixTotal += source.fixTotal
	target.visualFirst += source.visualFirst
	target.visualTotal += source.visualTotal
	target.runs += source.runs
}

/**
 * Extracts the raw counts behind one finalized bucket, or null when the
 * bucket carries none. Buckets written before formatVersion 2 have no
 * counts; the weight of one finalized rate is unknowable after the fact,
 * so pools that include such buckets cannot merge rates exactly — the
 * caller decides how to report that.
 */
export function agentCountsOf(metrics: StageMetrics): AgentCounts | null {
	const counts = metrics.agentRateCounts
	if (counts === undefined) return null
	return { ...counts }
}

/** Accumulator for usage counters; finalized into UsageMetrics fields. */
export type UsageAcc = {
	inputTokens: number
	outputTokens: number
	cacheReadTokens: number
	cacheWriteTokens: number
	textRequests: number
	imageRequests: number
	images: number
	costUsd: number
	pricedRows: number
	firstAt: number | null
	lastAt: number | null
}

export function emptyUsage(): UsageAcc {
	return {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		textRequests: 0,
		imageRequests: 0,
		images: 0,
		costUsd: 0,
		pricedRows: 0,
		firstAt: null,
		lastAt: null,
	}
}

export function addUsageRow(target: UsageAcc, row: UsageRow) {
	const at = num(row.at)
	if (target.firstAt === null || at < target.firstAt) target.firstAt = at
	if (target.lastAt === null || at > target.lastAt) target.lastAt = at
	if (row.image_count !== null) {
		target.imageRequests += 1
		target.images += num(row.image_count)
	} else {
		target.textRequests += 1
		target.inputTokens += num(row.usage_input)
		target.outputTokens += num(row.usage_output)
		target.cacheReadTokens += num(row.usage_cache_read)
		target.cacheWriteTokens += num(row.usage_cache_write)
	}
	if (num(row.cost_priced) === 1 && row.cost_usd !== null) {
		target.costUsd += num(row.cost_usd)
		target.pricedRows += 1
	}
}

export function mergeUsage(target: UsageAcc, source: UsageAcc) {
	target.inputTokens += source.inputTokens
	target.outputTokens += source.outputTokens
	target.cacheReadTokens += source.cacheReadTokens
	target.cacheWriteTokens += source.cacheWriteTokens
	target.textRequests += source.textRequests
	target.imageRequests += source.imageRequests
	target.images += source.images
	target.costUsd += source.costUsd
	target.pricedRows += source.pricedRows
	if (
		source.firstAt !== null &&
		(target.firstAt === null || source.firstAt < target.firstAt)
	)
		target.firstAt = source.firstAt
	if (
		source.lastAt !== null &&
		(target.lastAt === null || source.lastAt > target.lastAt)
	)
		target.lastAt = source.lastAt
}

/**
 * Counter-only fields of one finalized bucket. Ratios are deliberately
 * absent: they are derived in `finalizeMetrics` after every merge, never
 * inside an intermediate merge step.
 */
export function usageFields(usage: UsageAcc) {
	return {
		inputTokens: usage.inputTokens,
		outputTokens: usage.outputTokens,
		cacheReadTokens: usage.cacheReadTokens,
		cacheWriteTokens: usage.cacheWriteTokens,
		textRequests: usage.textRequests,
		imageRequests: usage.imageRequests,
		images: usage.images,
		wallClockMs:
			usage.firstAt !== null && usage.lastAt !== null
				? usage.lastAt - usage.firstAt
				: 0,
		costUsd: usage.pricedRows > 0 ? usage.costUsd : null,
	}
}

/**
 * Finalizes merged usage counters, severity counts and agent rate counts
 * into one StageMetrics bucket. Every ratio is computed here, exactly once,
 * from the merged numerator/denominator counts — intermediate merge steps
 * carry counts only, so no ratio is ever averaged across buckets.
 *
 * - cacheHitRate = cacheRead / (cacheRead + input); null without input tokens
 * - firstPassRate = firstPassRuns / finishRuns; null when no run finished
 * - verifyRejectionRate = verifyRejected / (verifyAccepted + verifyRejected)
 * - repairTurnsMean / reviewRoundsMean: per-run means over contributing runs
 * - revisionFixRate = fixFixed / fixTotal
 * - visualAuditFirstPassRate = visualFirst / visualTotal
 * - reviewIssuesBySeverity stays null only when no bucket contributed counts
 *   at all (legacy pipeline); merged severity tallies are exact counts.
 */
export function finalizeMetrics(
	usage: UsageAcc,
	severities: { blocker: number; major: number; minor: number } | null,
	counts: AgentCounts,
): StageMetrics {
	const cacheBase = usage.cacheReadTokens + usage.inputTokens
	const verifyTotal = counts.verifyAccepted + counts.verifyRejected
	return {
		...usageFields(usage),
		cacheHitRate: cacheBase > 0 ? usage.cacheReadTokens / cacheBase : null,
		firstPassRate:
			counts.finishRuns > 0 ? counts.firstPassRuns / counts.finishRuns : null,
		verifyRejectionRate:
			verifyTotal > 0 ? counts.verifyRejected / verifyTotal : null,
		repairTurnsMean: counts.runs > 0 ? counts.repairTurns / counts.runs : null,
		reviewIssuesBySeverity: severities,
		revisionFixRate:
			counts.fixTotal > 0 ? counts.fixFixed / counts.fixTotal : null,
		reviewRoundsMean:
			counts.runs > 0 && counts.reviewRounds > 0
				? counts.reviewRounds / counts.runs
				: null,
		visualAuditFirstPassRate:
			counts.visualTotal > 0 ? counts.visualFirst / counts.visualTotal : null,
		agentRateCounts: { ...counts },
	}
}

/**
 * Severity tallies of one bucket, merged by summation. null only when no
 * contributing bucket ever recorded severities (legacy pipeline); a
 * participating bucket with zero issues contributes real zeros.
 */
export function mergeSeverityTallies(
	target: { blocker: number; major: number; minor: number } | null,
	source: { blocker: number; major: number; minor: number } | null,
): { blocker: number; major: number; minor: number } | null {
	if (target === null) return source === null ? null : { ...source }
	if (source === null) return target
	target.blocker += source.blocker
	target.major += source.major
	target.minor += source.minor
	return target
}

/**
 * Merges already-finalized per-bucket metrics into one cross-bucket total:
 * token/request/image counters sum; agent metrics merge by summing the
 * numerator/denominator counts behind every rate first and deriving the
 * pooled rate from the merged counts — a bucket's contribution to a pooled
 * rate is proportional to the number of runs, verdicts or audits it
 * actually represents (spec finding F9). wallClockMs is the sum of the
 * contributing bucket spans, matching how a single run's report totals
 * per-sample wall clocks. Used both for the cross-sample total of one run
 * (collectMetrics) and for the cross-part total of `pnpm eval merge`, so
 * the two aggregations can never drift apart.
 *
 * Rates of buckets written before formatVersion 2 carry no counts and
 * cannot be pooled exactly; merging them would silently weight every
 * bucket equally, so this is a hard error — re-run the affected eval.
 */
export function mergeTotalMetrics(
	buckets: readonly StageMetrics[],
): StageMetrics {
	const usage = emptyUsage()
	const counts = emptyAgentCounts()
	let severities: { blocker: number; major: number; minor: number } | null =
		null
	for (const bucket of buckets) {
		const acc = emptyUsage()
		acc.inputTokens = bucket.inputTokens
		acc.outputTokens = bucket.outputTokens
		acc.cacheReadTokens = bucket.cacheReadTokens
		acc.cacheWriteTokens = bucket.cacheWriteTokens
		acc.textRequests = bucket.textRequests
		acc.imageRequests = bucket.imageRequests
		acc.images = bucket.images
		acc.costUsd = bucket.costUsd ?? 0
		acc.pricedRows = bucket.costUsd === null ? 0 : 1
		mergeUsage(usage, acc)

		const bucketCounts = agentCountsOf(bucket)
		const contributesAgentMetrics =
			bucket.firstPassRate !== null ||
			bucket.verifyRejectionRate !== null ||
			bucket.repairTurnsMean !== null ||
			bucket.reviewIssuesBySeverity !== null ||
			bucket.revisionFixRate !== null ||
			bucket.reviewRoundsMean !== null ||
			bucket.visualAuditFirstPassRate !== null
		if (bucketCounts === null) {
			if (contributesAgentMetrics)
				throw new Error(
					'cannot merge per-bucket agent metrics without rate counts — ' +
						'the bucket was written before formatVersion 2; re-run the eval ' +
						'instead of averaging finalized rates',
				)
		} else {
			mergeAgentCounts(counts, bucketCounts)
		}
		severities = mergeSeverityTallies(severities, bucket.reviewIssuesBySeverity)
	}
	const merged = finalizeMetrics(usage, severities, counts)
	merged.wallClockMs = buckets.reduce(
		(sum, bucket) => sum + bucket.wallClockMs,
		0,
	)
	return merged
}

/**
 * Composes one per-stage bucket from raw collection state: usage counters,
 * severity tallies and agent rate counts as extracted from agent_event
 * rows. Ratios are derived inside finalizeMetrics from the counts, so a
 * per-stage bucket carries the same exact counts a cross-bucket merge
 * later sums.
 */
export function composeMetrics(
	usage: UsageAcc,
	severities: { blocker: number; major: number; minor: number } | null,
	counts: AgentCounts,
): StageMetrics {
	return finalizeMetrics(usage, severities, counts)
}
