/**
 * Shared types for the evaluation harness (`pnpm eval`).
 *
 * Spec: agent-runtime spec §5. The report written by `pnpm eval run` is the
 * single contract between the driver (run.ts), the metric collector
 * (metrics.ts), and the comparison tool (compare.ts). Keep this file stable;
 * additive optional fields are fine, renaming or removing fields is not.
 */
import type { ChapterPreview } from '@novelive/format/model'

/**
 * Re-exported from `@novelive/format/model` so compare/judge code can load
 * preview artifacts with one import site. Not part of the report schema.
 */
export type { ChapterPreview }

/* ------------------------------------------------------------------ *
 * Pipeline stages
 * ------------------------------------------------------------------ */

/**
 * Canonical pipeline stages in execution order. `--stages` accepts exactly
 * these names. `import` is not a selectable stage (it is always the entry
 * point) but appears in reports because its usage is recorded under the
 * `import`/`preview` purpose in the project database.
 */
export const EVAL_STAGES = [
	'preview',
	'synthesis',
	'writing',
	'review',
	'art',
] as const
export type EvalStage = (typeof EVAL_STAGES)[number]

/** Every stage bucket a report can contain, including `import`. */
export const REPORT_STAGES = ['import', ...EVAL_STAGES] as const
export type ReportStage = (typeof REPORT_STAGES)[number]

/**
 * Maps a usage-row purpose (the `purpose` column of the `usage` table, which
 * records either an import-level phase or a chapter step) to a report stage.
 * `chat` is not part of the production pipeline and is reported under
 * `import` bucket only when it appears; in practice eval runs produce no
 * chat usage.
 */
export const PURPOSE_TO_STAGE: Record<string, ReportStage> = {
	import: 'import',
	preview: 'preview',
	synthesize: 'synthesis',
	write: 'writing',
	review: 'review',
	stage: 'art',
	draw: 'art',
	chat: 'import',
}

/* ------------------------------------------------------------------ *
 * Sample definitions (tools/eval/samples.json)
 * ------------------------------------------------------------------ */

/** One evaluation sample book. */
export type SampleDefinition = {
	/** Short id used with `--samples` and as the key in report.samples. */
	id: string
	/**
	 * Path to the source text file. May be absolute or relative to the
	 * repository root; `~` is expanded to the user's home directory.
	 */
	path: string
	/** Canonical download URL, for provenance; null for local-only files. */
	url: string | null
	/** Lowercase hex sha256 of the file at `path`. */
	sha256: string
	/** ISO 639-ish language tag of the source text, e.g. `zh-CN`, `ja`. */
	language: string
	/** Target production language, e.g. `zh-CN`. */
	targetLanguage: string
	/**
	 * Recommended `--source-chapters` for long books; null or undefined =
	 * use all chapters.
	 */
	sourceChapters?: number | null
	/** One-line description of why this sample is in the set. */
	notes?: string
	/** Display title of the work (samples.json carries it for reference). */
	title?: string
	/** Extra provenance link (e.g. the aozora card page). */
	sourceCard?: string
}

/**
 * tools/eval/samples.json is a bare JSON array of SampleDefinition.
 * (No envelope object — the file is the array.)
 */
export type SamplesFile = SampleDefinition[]

/* ------------------------------------------------------------------ *
 * Metrics
 * ------------------------------------------------------------------ */

/**
 * Token / request / cost counters for one aggregation bucket (one stage,
 * or one stage within one chapter). All fields are non-negative numbers;
 * token fields are integer counts.
 */
export type UsageMetrics = {
	/** Total input (prompt) tokens across all text requests. */
	inputTokens: number
	/** Total output (completion) tokens. */
	outputTokens: number
	/** Tokens read from provider prompt cache (anthropic cache_read etc). */
	cacheReadTokens: number
	/** Tokens written into provider prompt cache. */
	cacheWriteTokens: number
	/** Number of text model requests (rows in usage with text usage). */
	textRequests: number
	/** Number of image-generation requests (rows with image_count). */
	imageRequests: number
	/** Total generated image count (sum of image_count). */
	images: number
	/**
	 * Wall-clock milliseconds attributed to this bucket, derived from the
	 * timestamps of usage rows and task start/end times: span from the first
	 * recorded usage row to the last one. 0 when fewer than two rows exist.
	 */
	wallClockMs: number
	/**
	 * Reference cost in USD, summed over rows that carry a known price
	 * (`cost_priced = 1`). null when no row is priced — the common case,
	 * since the relay does not report prices and cost is estimated by
	 * compare/inspect instead. A sum over zero priced rows is reported as
	 * null, not 0, so consumers can distinguish "free" from "unknown".
	 */
	costUsd: number | null
	/**
	 * Cache hit rate: cacheReadTokens / (cacheReadTokens + inputTokens).
	 * null when there were no input tokens at all. Note: uncached input
	 * tokens are the denominator together with cache reads, per provider
	 * semantics where cache-read tokens are billed separately from input.
	 */
	cacheHitRate: number | null
}

/** Metrics the legacy pipeline cannot produce; always null there. */
export type NullableAgentMetrics = {
	/**
	 * First-pass success rate of structured outputs: share of agent runs
	 * whose first finish submission was accepted without schema/verify
	 * rejection. Derived from agent_event verify verdicts. null when the
	 * project database has no agent_run/agent_event tables (legacy pipeline)
	 * or no runs for this bucket.
	 */
	firstPassRate: number | null
	/**
	 * Verify rejection rate: rejected finish submissions / total finish
	 * submissions across runs in this bucket. null for the legacy pipeline.
	 */
	verifyRejectionRate: number | null
	/**
	 * Mean number of repair turns (schema-invalid or verify-rejected
	 * submissions) per run. null for the legacy pipeline.
	 */
	repairTurnsMean: number | null
	/**
	 * Number of review issues found, broken down by severity. null for the
	 * legacy pipeline (its reviewer emits un-severitied issues); the count
	 * still exists there but cannot be split, so the whole field is null.
	 */
	reviewIssuesBySeverity: {
		blocker: number
		major: number
		minor: number
	} | null
	/**
	 * Fix rate of revised issues: issues verified `fixed` in re-review /
	 * issues that entered revision. null for the legacy pipeline, which
	 * never re-reviews after revision.
	 */
	revisionFixRate: number | null
	/**
	 * Mean number of re-review rounds per chapter in this bucket. null for
	 * the legacy pipeline (no re-review loop exists there).
	 */
	reviewRoundsMean: number | null
	/**
	 * Visual-audit first-pass rate: share of images accepted by visual
	 * review on their first audit attempt. Derived from agent events for
	 * painter/reviewer-visual runs. null for the legacy pipeline (the audit
	 * retry loop does not expose per-attempt verdicts).
	 */
	visualAuditFirstPassRate: number | null
}

/**
 * Raw numerator/denominator counts behind every nullable agent rate and
 * mean of one bucket. Present on every bucket written since formatVersion
 * 2; absent in formatVersion 1 reports. Cross-bucket aggregation sums the
 * counts first and derives pooled rates from the merged counts — a rate's
 * weight is its denominator, which is unknowable after finalization
 * (spec finding F9).
 */
export type AgentRateCounts = {
	/** Runs whose first finish submission was accepted. */
	firstPassRuns: number
	/** Runs with at least one first finish submission. */
	finishRuns: number
	/** Finish submissions accepted by verify. */
	verifyAccepted: number
	/** Finish submissions rejected by verify. */
	verifyRejected: number
	/** Repair turns across all runs of the bucket. */
	repairTurns: number
	/** Re-review rounds across all runs of the bucket. */
	reviewRounds: number
	/** Revision verdicts judged `fixed`. */
	fixFixed: number
	/** Revision verdicts in total (fixed / not_fixed / regressed). */
	fixTotal: number
	/** Visual audits passed on the first attempt. */
	visualFirst: number
	/** Visual audit attempts in total. */
	visualTotal: number
	/** Runs contributing events to this bucket (mean denominators). */
	runs: number
}

/** All metrics for one aggregation bucket. */
export type StageMetrics = UsageMetrics &
	NullableAgentMetrics & {
		/**
		 * Raw counts behind every rate/mean above; see AgentRateCounts.
		 * Absent in formatVersion 1 reports — consumers must not reconstruct
		 * pooled rates from finalized rates alone.
		 */
		agentRateCounts?: AgentRateCounts
	}

/* ------------------------------------------------------------------ *
 * Quality artifacts
 * ------------------------------------------------------------------ */

/**
 * Relative paths (inside the run output directory) of the quality artifacts
 * copied out of the project for later comparison. null when the artifact
 * does not exist — e.g. stages truncated with `--stages`, or a stage that
 * failed in the baseline run.
 */
export type QualityArtifacts = {
	/** Compiled script (.nvs), concatenated per chapter under scripts/. */
	scripts: Record<string, string | null>
	/** Publication bible directory snapshot (series-level), as a manifest
	 *  listing every copied file path. */
	bibleManifest: string | null
	/** Asset registry copies (asset-registry.json per scope). */
	assetManifest: string | null
	/** Chapter preview JSON files, keyed by chapter id. */
	previews: Record<string, string | null>
}

/* ------------------------------------------------------------------ *
 * Per-chapter and per-sample breakdowns
 * ------------------------------------------------------------------ */

/** Metrics for one chapter, plus per-stage metrics within that chapter. */
export type ChapterMetrics = {
	chapterId: string
	/** Stages that completed for this chapter. */
	stagesCompleted: ReportStage[]
	/** Stages that failed or ended needs_attention. */
	stagesFailed: ReportStage[]
	/** Aggregate over all stages for this chapter. */
	total: StageMetrics
	/** Per-stage breakdown; absent stages are omitted. */
	byStage: Partial<Record<ReportStage, StageMetrics>>
}

/** Asset tallies derived from the asset table and asset registry. */
export type AssetMetrics = {
	/** Total registered assets for the work. */
	total: number
	/** Assets whose final status is `placeholder`. */
	placeholder: number
	/**
	 * Placeholder ratio: placeholder / total. null when total is 0 (no
	 * assets registered — denominator undefined, not a perfect score).
	 */
	placeholderRate: number | null
	/** Assets in `failed` status at the end of the run. */
	failed: number
	/** Assets in `stale` status. */
	stale: number
	/**
	 * Tasks (any kind) in `needs_attention` status at the end of the run.
	 * This is the spec's `needs_attention` count.
	 */
	needsAttention: number
	/** Distinct assets whose image tasks ended in needs_attention. */
	assetsNeedingAttention: number
}

/** Outcome of a single stage for the sample, as observed by the driver. */
export type StageOutcome = {
	stage: ReportStage
	status: 'ok' | 'failed' | 'skipped'
	/** Short error text when status is `failed`; null otherwise. */
	error: string | null
}

/** Orchestration-level quality metrics derived from agent_run / agent_event. */
export type OrchestrationMetrics = {
	/** Total agent runs recorded for this scope. */
	totalRuns: number
	/** Runs finalized with status='ok'. */
	okRuns: number
	/** Runs finalized with status='partial'. */
	partialRuns: number
	/** Runs finalized with status='escalated'. */
	escalatedRuns: number
	/** Runs finalized with status='interrupted'. */
	interruptedRuns: number
	/** Share of finalized runs that ended ok; null when totalRuns === 0. */
	okRate: number | null
	/** Share of finalized runs that ended partial; null when totalRuns === 0. */
	partialRate: number | null
	/** Count of kernel retry events recorded in agent_event. */
	retryEvents: number
	/**
	 * Runs sharing a scope_key with an earlier run in the same work (re-runs
	 * after interruption, material update, or forced retry).
	 */
	duplicateScopeRuns: number
	/** Median (P50) run wall-clock duration in ms; null when no completed durations exist. */
	runLatencyP50Ms: number | null
	/** 95th-percentile (P95) run wall-clock duration in ms; null when no completed durations exist. */
	runLatencyP95Ms: number | null
	/** Sorted per-run wall-clock durations (ms) so multi-sample merges compute exact pooled percentiles. */
	runDurationsMs?: number[]
	/** Reference cost per produced chapter in USD; null when costUsd is null or chapter count is 0. */
	costPerChapterUsd: number | null
}

/** Metrics for one evaluation sample (one imported book). */
export type SampleMetrics = {
	/** Sample id, matching samples.json. */
	sampleId: string
	/** Work title as imported; the sample id when the driver crashed before import. */
	title: string
	/**
	 * Overall status: `ok` when every requested stage finished; `partial`
	 * when some stage failed but artifacts exist; `failed` when the run
	 * could not produce anything (import or preview failure); `crashed`
	 * when the driver itself threw before the sample produced a project
	 * (no metrics exist — every bucket is zeroed).
	 */
	status: 'ok' | 'partial' | 'failed' | 'crashed'
	/**
	 * Driver crash message when status is `crashed`; null otherwise. The
	 * report must carry the reason — a crashed sample that only shows in
	 * stderr is invisible to merge and compare.
	 */
	error: string | null
	/** Per-stage outcomes in pipeline order. */
	stageOutcomes: StageOutcome[]
	/** Chapter ids that entered production, in order. */
	chapterIds: string[]
	/** Aggregate metrics over the whole sample run. */
	total: StageMetrics
	/** Per-stage aggregates over all chapters. */
	byStage: Partial<Record<ReportStage, StageMetrics>>
	/** Per-chapter breakdown. */
	byChapter: ChapterMetrics[]
	/** Asset tallies. */
	assets: AssetMetrics
	/** Orchestration-level run health, latency percentiles, and per-chapter cost; null for legacy DBs. */
	orchestration?: OrchestrationMetrics | null
	/** Copied quality artifacts. */
	artifacts: QualityArtifacts
	/** Wall clock of the whole sample run (import to last stage end), ms. */
	runWallClockMs: number
}

/* ------------------------------------------------------------------ *
 * report.json
 * ------------------------------------------------------------------ */

export const REPORT_FORMAT_VERSION = 2 as const

/** Model configuration actually used for the run (one entry per role). */
export type EvalModelConfig = {
	role: 'main' | 'writing' | 'fast' | 'visual' | 'image' | 'judge'
	model: string
	provider: string
}

/** Caps in force for the run. null = uncapped (not used for eval runs). */
export type EvalCaps = {
	/** Hard token cap (input+output+cache) over the whole run. */
	tokenCap: number | null
	/** Hard cap on generated images. */
	imageCap: number | null
}

export type EvalReport = {
	/**
	 * Report schema version. 2: every StageMetrics bucket carries
	 * `agentRateCounts`, the raw numerators/denominators behind the agent
	 * rates; 1 (legacy): rates exist without counts and cannot be pooled.
	 */
	formatVersion: typeof REPORT_FORMAT_VERSION
	/** `--label` value, e.g. `baseline`. */
	label: string
	/** ISO timestamp when the run started. */
	startedAt: string
	/** ISO timestamp when report.json was written. */
	finishedAt: string
	/** Creator source revision information. */
	source: {
		/** Git commit of the code under evaluation, when known. */
		commit: string | null
		/** Whether the working tree was the unmodified baseline. */
		baseline: boolean
	}
	/** Chapters produced per sample (`--chapters`). */
	chaptersPerSample: number
	/** Stages requested via `--stages` (default: all). */
	stagesRequested: EvalStage[]
	/** Caps in force. */
	caps: EvalCaps
	/** Model configuration in force. */
	models: EvalModelConfig[]
	/** Per-sample results, keyed by sample id. */
	samples: Record<string, SampleMetrics>
	/** Aggregate across all samples. */
	total: StageMetrics
	/** Orchestration-level aggregate across all samples; null when no sample has agent tables. */
	orchestration?: OrchestrationMetrics | null
	/**
	 * Total reference cost in USD across priced rows; null when nothing is
	 * priced (the common case — see UsageMetrics.costUsd).
	 */
	totalCostUsd: number | null
	/** Total wall clock of the eval run, ms. */
	wallClockMs: number
}

/* ------------------------------------------------------------------ *
 * Compare input shape (consumed by compare.ts)
 * ------------------------------------------------------------------ */

/**
 * What compare.ts reads from one run output directory. `report` is the
 * parsed report.json; `dir` is the directory artifacts resolve against.
 * Compare never needs more than this plus the artifact files referenced in
 * `report.samples[*].artifacts`.
 */
export type CompareInput = {
	/** Run output directory passed on the command line. */
	dir: string
	/** Parsed report.json. */
	report: EvalReport
}
