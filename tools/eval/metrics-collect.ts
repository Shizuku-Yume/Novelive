/**
 * Per-sample metric collection for the evaluation harness: reads one
 * project SQLite database (usage, task, asset, run tables; plus the
 * agent-runtime `agent_run`/`agent_event` tables when they exist) and
 * computes every metric of spec §5 aggregated by stage and chapter for
 * one finished sample. Everything here is deterministic and offline.
 *
 * Attribution: usage rows carry no chapter column. Chapter attribution of
 * the per-chapter stages (write/review/stage/draw) uses the `run` table —
 * every scheduler run records `ref` = chapter id for chapter runs and
 * `started_at`/`ended_at`; a usage row belongs to the chapter whose run
 * interval contains its timestamp. Overlapping intervals (parallel image
 * work) are resolved in favour of the run whose kind matches the usage
 * purpose: image usage prefers image runs, text usage chapter runs.
 */
import type { DatabaseSync } from 'node:sqlite'
import {
	agentCountsFromEvents,
	agentStageToReport,
	tableExists,
} from './metrics-agent-events'
import {
	type AgentCounts,
	type AgentRunRow,
	type AssetRow,
	addUsageRow,
	composeMetrics,
	emptyAgentCounts,
	emptyUsage,
	mergeAgentCounts,
	mergeSeverityTallies,
	mergeUsage,
	num,
	type RunRow,
	type SqlValue,
	text,
	type UsageAcc,
	type UsageRow,
} from './metrics-aggregate'
import type { CollectSample } from './metrics-input'
import type {
	AssetMetrics,
	ChapterMetrics,
	OrchestrationMetrics,
	QualityArtifacts,
	ReportStage,
	SampleMetrics,
	StageMetrics,
} from './types'
import { PURPOSE_TO_STAGE } from './types'

/* ------------------------------------------------------------------ *
 * Per-sample collection
 * ------------------------------------------------------------------ */

function chapterForUsage(
	at: number,
	isImage: boolean,
	runs: readonly {
		kind: string | null
		ref: string | null
		start: number
		end: number
	}[],
): string | null {
	// Prefer the run whose kind matches the usage type: image usage inside
	// an image run, text usage inside a chapter run. When overlapping
	// intervals contain the timestamp but none matches the usage type,
	// attribute to the first containing chapter-scoped run — deterministic
	// attribution, not a heuristic guess.
	let anyMatch: string | null = null
	for (const run of runs) {
		if (run.ref === null || at < run.start || at > run.end) continue
		if (isImage && run.kind === 'image') return run.ref
		if (!isImage && run.kind === 'chapter') return run.ref
		if (anyMatch === null) anyMatch = run.ref
	}
	return anyMatch
}

export function collectSample(
	db: DatabaseSync,
	sample: CollectSample,
	artifacts: QualityArtifacts,
): SampleMetrics {
	const usageRows = db
		.prepare(
			'SELECT usage_id, at, purpose, usage_input, usage_output, usage_cache_read, usage_cache_write, image_count, cost_usd, cost_priced FROM usage WHERE work_id = ? ORDER BY at, usage_id',
		)
		.all(sample.workId) as unknown as UsageRow[]

	const runRows = db
		.prepare(
			'SELECT run_id, kind, ref, started_at, ended_at FROM run WHERE work_id = ?',
		)
		.all(sample.workId) as unknown as RunRow[]

	const runs = runRows.map((row) => ({
		kind: text(row.kind),
		ref: text(row.ref),
		start: num(row.started_at),
		end: row.ended_at === null ? Number.MAX_SAFE_INTEGER : num(row.ended_at),
	}))

	// Bucket usage rows by stage and chapter. Chapter attribution only
	// applies to the per-chapter stages; preview/synthesis/import usage
	// belongs to the sample as a whole.
	const sampleBuckets = new Map<ReportStage, UsageAcc>()
	const chapterBuckets = new Map<string, Map<ReportStage, UsageAcc>>()

	for (const row of usageRows) {
		const purpose = text(row.purpose)
		const stage: ReportStage =
			purpose !== null && purpose in PURPOSE_TO_STAGE
				? (PURPOSE_TO_STAGE[purpose] ?? 'import')
				: 'import'
		const perChapterStage =
			stage === 'writing' || stage === 'review' || stage === 'art'
		const chapterId = perChapterStage
			? chapterForUsage(num(row.at), row.image_count !== null, runs)
			: null

		let sampleAcc = sampleBuckets.get(stage)
		if (!sampleAcc) {
			sampleAcc = emptyUsage()
			sampleBuckets.set(stage, sampleAcc)
		}
		addUsageRow(sampleAcc, row)

		if (chapterId !== null) {
			let perChapter = chapterBuckets.get(chapterId)
			if (!perChapter) {
				perChapter = new Map()
				chapterBuckets.set(chapterId, perChapter)
			}
			let chapterAcc = perChapter.get(stage)
			if (!chapterAcc) {
				chapterAcc = emptyUsage()
				perChapter.set(stage, chapterAcc)
			}
			addUsageRow(chapterAcc, row)
		}
	}

	// Agent-event metrics. Legacy databases lack the tables and every
	// nullable field stays null.
	const hasAgentTables =
		tableExists(db, 'agent_run') && tableExists(db, 'agent_event')
	const agentRunRows = hasAgentTables
		? (db
				.prepare(
					'SELECT run_id, stage, chapter_id, scope_key, status, started_at, ended_at FROM agent_run WHERE work_id = ?',
				)
				.all(sample.workId) as unknown as AgentRunRow[])
		: []

	// Index run ids by (stage, chapter) pairs so buckets can look up their
	// events. Every run registers under its own pair plus the wider buckets
	// it belongs to: stage-only, chapter-only, and sample-wide.
	const runIdsByKey = new Map<string, string[]>()
	const keyOf = (stage: ReportStage | null, chapterId: string | null) =>
		`${stage ?? ''}${chapterId ?? ''}`
	for (const row of agentRunRows) {
		const runId = text(row.run_id)
		if (runId === null) continue
		const stage = agentStageToReport(text(row.stage))
		const chapterId = text(row.chapter_id)
		const keys = [
			keyOf(stage, chapterId),
			keyOf(stage, null),
			keyOf(null, null),
		]
		if (chapterId !== null) keys.push(keyOf(null, chapterId))
		for (const key of keys) {
			const list = runIdsByKey.get(key) ?? []
			list.push(runId)
			runIdsByKey.set(key, list)
		}
	}
	const agentFor = (
		stage: ReportStage | null,
		chapterId: string | null,
	): {
		counts: AgentCounts
		severities: { blocker: number; major: number; minor: number } | null
	} => {
		if (!hasAgentTables) return { counts: emptyAgentCounts(), severities: null }
		return agentCountsFromEvents(
			db,
			runIdsByKey.get(keyOf(stage, chapterId)) ?? [],
		)
	}

	// Per-chapter breakdown.
	const byChapter: ChapterMetrics[] = []
	const okStages = sample.stageOutcomes
		.filter((outcome) => outcome.status === 'ok')
		.map((outcome) => outcome.stage)
	const failedStages = sample.stageOutcomes
		.filter((outcome) => outcome.status === 'failed')
		.map((outcome) => outcome.stage)
	for (const chapterId of sample.chapterIds) {
		const perChapter =
			chapterBuckets.get(chapterId) ?? new Map<ReportStage, UsageAcc>()
		const totalUsage = emptyUsage()
		const totalCounts = emptyAgentCounts()
		let totalSeverities: {
			blocker: number
			major: number
			minor: number
		} | null = null
		const byStage: Partial<Record<ReportStage, StageMetrics>> = {}
		const chapterStages = new Set<ReportStage>(perChapter.keys())
		for (const row of agentRunRows) {
			const stage = agentStageToReport(text(row.stage))
			if (stage !== null && text(row.chapter_id) === chapterId)
				chapterStages.add(stage)
		}
		for (const stage of chapterStages) {
			const usage = perChapter.get(stage) ?? emptyUsage()
			const agent = agentFor(stage, chapterId)
			byStage[stage] = composeMetrics(usage, agent.severities, agent.counts)
			mergeUsage(totalUsage, usage)
			mergeAgentCounts(totalCounts, agent.counts)
			totalSeverities = mergeSeverityTallies(totalSeverities, agent.severities)
		}
		byChapter.push({
			chapterId,
			stagesCompleted: okStages,
			stagesFailed: failedStages,
			total: composeMetrics(totalUsage, totalSeverities, totalCounts),
			byStage,
		})
	}

	// Sample-level per-stage aggregates.
	const sampleTotal = emptyUsage()
	const sampleCounts = emptyAgentCounts()
	let sampleSeverities: {
		blocker: number
		major: number
		minor: number
	} | null = null
	const byStage: Partial<Record<ReportStage, StageMetrics>> = {}
	const sampleStages = new Set<ReportStage>(sampleBuckets.keys())
	for (const row of agentRunRows) {
		const stage = agentStageToReport(text(row.stage))
		if (stage !== null) sampleStages.add(stage)
	}
	for (const stage of sampleStages) {
		const usage = sampleBuckets.get(stage) ?? emptyUsage()
		const agent = agentFor(stage, null)
		byStage[stage] = composeMetrics(usage, agent.severities, agent.counts)
		mergeUsage(sampleTotal, usage)
		mergeAgentCounts(sampleCounts, agent.counts)
		sampleSeverities = mergeSeverityTallies(sampleSeverities, agent.severities)
	}
	const failures = sample.stageOutcomes.filter(
		(outcome) => outcome.status === 'failed',
	).length
	const status: SampleMetrics['status'] =
		failures === 0
			? 'ok'
			: sample.chapterIds.length === 0
				? 'failed'
				: 'partial'

	const composedSampleTotal = composeMetrics(
		sampleTotal,
		sampleSeverities,
		sampleCounts,
	)
	const orchestration = hasAgentTables
		? collectOrchestrationMetrics(
				db,
				agentRunRows,
				composedSampleTotal.costUsd,
				sample.chapterIds.length,
			)
		: null

	return {
		sampleId: sample.sampleId,
		title: sample.title,
		status,
		error: null,
		stageOutcomes: sample.stageOutcomes,
		chapterIds: [...sample.chapterIds],
		total: composedSampleTotal,
		byStage,
		byChapter,
		assets: collectAssets(db, sample.workId),
		orchestration,
		artifacts,
		runWallClockMs: sample.runWallClockMs,
	}
}

function percentile(sorted: readonly number[], p: number): number | null {
	if (sorted.length === 0) return null
	const index = Math.min(
		sorted.length - 1,
		Math.max(0, Math.ceil(p * sorted.length) - 1),
	)
	return sorted[index]
}

function collectOrchestrationMetrics(
	db: DatabaseSync,
	rows: readonly AgentRunRow[],
	costUsd: number | null,
	chapterCount: number,
): OrchestrationMetrics {
	let okRuns = 0
	let partialRuns = 0
	let escalatedRuns = 0
	let interruptedRuns = 0
	const scopeCounts = new Map<string, number>()
	const durations: number[] = []
	const runIds: string[] = []

	for (const row of rows) {
		const runId = text(row.run_id)
		if (runId !== null) runIds.push(runId)
		const status = text(row.status)
		if (status === 'ok') okRuns += 1
		else if (status === 'partial') partialRuns += 1
		else if (status === 'escalated') escalatedRuns += 1
		else if (status === 'interrupted') interruptedRuns += 1

		const scopeKey = text(row.scope_key)
		if (scopeKey !== null)
			scopeCounts.set(scopeKey, (scopeCounts.get(scopeKey) ?? 0) + 1)

		if (row.started_at !== null && row.ended_at !== null) {
			const delta = Number(row.ended_at) - Number(row.started_at)
			if (Number.isFinite(delta) && delta >= 0) durations.push(delta)
		}
	}

	let retryEvents = 0
	if (runIds.length > 0) {
		const marks = runIds.map(() => '?').join(',')
		const retryRow = db
			.prepare(
				`SELECT COUNT(*) AS count FROM agent_event WHERE run_id IN (${marks}) AND kind = 'retry'`,
			)
			.get(...runIds) as { count: SqlValue } | undefined
		retryEvents = retryRow ? num(retryRow.count) : 0
	}

	let duplicateScopeRuns = 0
	for (const count of scopeCounts.values()) {
		if (count > 1) duplicateScopeRuns += count - 1
	}

	durations.sort((a, b) => a - b)
	const totalRuns = rows.length
	return {
		totalRuns,
		okRuns,
		partialRuns,
		escalatedRuns,
		interruptedRuns,
		okRate: totalRuns > 0 ? okRuns / totalRuns : null,
		partialRate: totalRuns > 0 ? partialRuns / totalRuns : null,
		retryEvents,
		duplicateScopeRuns,
		runLatencyP50Ms: percentile(durations, 0.5),
		runLatencyP95Ms: percentile(durations, 0.95),
		runDurationsMs: durations,
		costPerChapterUsd:
			costUsd !== null && chapterCount > 0 ? costUsd / chapterCount : null,
	}
}

/**
 * Aggregates per-sample OrchestrationMetrics into a report-level summary.
 * Shared between `collectMetrics` and `pnpm eval merge`.
 */
export function mergeOrchestrationMetrics(
	samples: readonly SampleMetrics[],
): OrchestrationMetrics | null {
	const present = samples
		.map((sample) => sample.orchestration)
		.filter((item): item is OrchestrationMetrics => item != null)
	if (present.length === 0) return null

	let totalRuns = 0
	let okRuns = 0
	let partialRuns = 0
	let escalatedRuns = 0
	let interruptedRuns = 0
	let retryEvents = 0
	let duplicateScopeRuns = 0
	const pooledDurations: number[] = []
	let canPoolDurations = true
	let totalCostUsd = 0
	let sawCost = false
	let totalChapters = 0

	for (const sample of samples) {
		totalChapters += sample.chapterIds.length
		if (sample.total.costUsd !== null) {
			totalCostUsd += sample.total.costUsd
			sawCost = true
		}
		const orch = sample.orchestration
		if (!orch) continue
		totalRuns += orch.totalRuns
		okRuns += orch.okRuns
		partialRuns += orch.partialRuns
		escalatedRuns += orch.escalatedRuns
		interruptedRuns += orch.interruptedRuns
		retryEvents += orch.retryEvents
		duplicateScopeRuns += orch.duplicateScopeRuns
		if (orch.runDurationsMs !== undefined) {
			pooledDurations.push(...orch.runDurationsMs)
		} else if (orch.runLatencyP50Ms !== null || orch.runLatencyP95Ms !== null) {
			canPoolDurations = false
		}
	}

	let runLatencyP50Ms: number | null = null
	let runLatencyP95Ms: number | null = null
	if (canPoolDurations) {
		pooledDurations.sort((a, b) => a - b)
		runLatencyP50Ms = percentile(pooledDurations, 0.5)
		runLatencyP95Ms = percentile(pooledDurations, 0.95)
	} else if (present.length === 1) {
		runLatencyP50Ms = present[0].runLatencyP50Ms
		runLatencyP95Ms = present[0].runLatencyP95Ms
	}

	return {
		totalRuns,
		okRuns,
		partialRuns,
		escalatedRuns,
		interruptedRuns,
		okRate: totalRuns > 0 ? okRuns / totalRuns : null,
		partialRate: totalRuns > 0 ? partialRuns / totalRuns : null,
		retryEvents,
		duplicateScopeRuns,
		runLatencyP50Ms,
		runLatencyP95Ms,
		...(canPoolDurations ? { runDurationsMs: pooledDurations } : {}),
		costPerChapterUsd:
			sawCost && totalChapters > 0 ? totalCostUsd / totalChapters : null,
	}
}

function collectAssets(db: DatabaseSync, workId: string): AssetMetrics {
	const rows = db
		.prepare('SELECT status FROM asset WHERE work_id = ?')
		.all(workId) as unknown as AssetRow[]
	let placeholder = 0
	let failed = 0
	let stale = 0
	for (const row of rows) {
		const status = text(row.status)
		if (status === 'placeholder') placeholder += 1
		else if (status === 'failed') failed += 1
		else if (status === 'stale') stale += 1
	}
	const attentionRows = db
		.prepare(
			"SELECT kind FROM task WHERE work_id = ? AND status = 'needs_attention'",
		)
		.all(workId) as unknown as { kind: SqlValue }[]
	return {
		total: rows.length,
		placeholder,
		placeholderRate: rows.length > 0 ? placeholder / rows.length : null,
		failed,
		stale,
		needsAttention: attentionRows.length,
		assetsNeedingAttention: attentionRows.filter(
			(row) => text(row.kind) === 'image',
		).length,
	}
}
