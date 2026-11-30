/**
 * Metric aggregation primitives for the evaluation harness: SQLite row
 * shapes, usage accumulators, and the cross-bucket merge shared by
 * `collectMetrics` (per-run totals) and `pnpm eval merge` (cross-part
 * totals). Everything here is deterministic and offline.
 */
import type { StageMetrics } from './types'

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

/** Nullable agent-loop metrics; every field null in the legacy pipeline. */
export type AgentNullables = {
	firstPassRate: number | null
	verifyRejectionRate: number | null
	repairTurnsMean: number | null
	reviewIssuesBySeverity: {
		blocker: number
		major: number
		minor: number
	} | null
	revisionFixRate: number | null
	reviewRoundsMean: number | null
	visualAuditFirstPassRate: number | null
}

export function nullAgentMetrics(): AgentNullables {
	return {
		firstPassRate: null,
		verifyRejectionRate: null,
		repairTurnsMean: null,
		reviewIssuesBySeverity: null,
		revisionFixRate: null,
		reviewRoundsMean: null,
		visualAuditFirstPassRate: null,
	}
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

export function usageFields(usage: UsageAcc) {
	const cacheBase = usage.cacheReadTokens + usage.inputTokens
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
		cacheHitRate: cacheBase > 0 ? usage.cacheReadTokens / cacheBase : null,
	}
}

export function composeMetrics(usage: UsageAcc, agent: AgentNullables): StageMetrics {
	return { ...usageFields(usage), ...agent }
}

/**
 * Merges already-finalized per-bucket metrics into one cross-bucket total:
 * token/request/image counters sum; nullable agent metrics merge as
 * per-bucket weighted means (null contributes nothing — null means the
 * pipeline cannot produce the metric, never zero); wallClockMs is the sum
 * of the contributing bucket spans, matching how a single run's report
 * totals per-sample wall clocks. Used both for the cross-sample total of
 * one run (collectMetrics) and for the cross-part total of `pnpm eval
 * merge`, so the two aggregations can never drift apart.
 */
export function mergeTotalMetrics(
	buckets: readonly StageMetrics[],
): StageMetrics {
	const usage = emptyUsage()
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
	}
	let agent = nullAgentMetrics()
	for (const [index, bucket] of buckets.entries()) {
		agent = mergeAgentMetrics(
			agent,
			{
				firstPassRate: bucket.firstPassRate,
				verifyRejectionRate: bucket.verifyRejectionRate,
				repairTurnsMean: bucket.repairTurnsMean,
				reviewIssuesBySeverity: bucket.reviewIssuesBySeverity,
				revisionFixRate: bucket.revisionFixRate,
				reviewRoundsMean: bucket.reviewRoundsMean,
				visualAuditFirstPassRate: bucket.visualAuditFirstPassRate,
			},
			{ target: index, source: 1 },
		)
	}
	return {
		...usageFields(usage),
		...agent,
		wallClockMs: buckets.reduce((sum, bucket) => sum + bucket.wallClockMs, 0),
	}
}

/**
 * Merges nullable agent metrics. Rates combine as weighted means (weights =
 * number of contributing buckets); severity counts sum. A null on both sides
 * stays null — null means "pipeline cannot produce this", never zero.
 */
export function mergeAgentMetrics(
	target: AgentNullables,
	source: AgentNullables,
	weights: { target: number; source: number },
): AgentNullables {
	const mergeRate = (a: number | null, b: number | null) => {
		if (a === null) return b
		if (b === null) return a
		const total = weights.target + weights.source
		if (total === 0) return a
		return (a * weights.target + b * weights.source) / total
	}
	return {
		firstPassRate: mergeRate(target.firstPassRate, source.firstPassRate),
		verifyRejectionRate: mergeRate(
			target.verifyRejectionRate,
			source.verifyRejectionRate,
		),
		repairTurnsMean: mergeRate(target.repairTurnsMean, source.repairTurnsMean),
		reviewIssuesBySeverity:
			target.reviewIssuesBySeverity === null &&
			source.reviewIssuesBySeverity === null
				? null
				: {
						blocker:
							(target.reviewIssuesBySeverity?.blocker ?? 0) +
							(source.reviewIssuesBySeverity?.blocker ?? 0),
						major:
							(target.reviewIssuesBySeverity?.major ?? 0) +
							(source.reviewIssuesBySeverity?.major ?? 0),
						minor:
							(target.reviewIssuesBySeverity?.minor ?? 0) +
							(source.reviewIssuesBySeverity?.minor ?? 0),
					},
		revisionFixRate: mergeRate(target.revisionFixRate, source.revisionFixRate),
		reviewRoundsMean: mergeRate(
			target.reviewRoundsMean,
			source.reviewRoundsMean,
		),
		visualAuditFirstPassRate: mergeRate(
			target.visualAuditFirstPassRate,
			source.visualAuditFirstPassRate,
		),
	}
}
