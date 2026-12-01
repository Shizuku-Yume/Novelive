/**
 * Metric collection for the evaluation harness — public entry point.
 *
 * Reads the project SQLite database and the artifact files of one finished
 * production run, computes every metric of spec §5 aggregated by stage and
 * chapter, writes `report.json`, and copies the quality artifacts
 * (scripts, bible, asset manifest) into the run output directory for later
 * comparison. The implementation is split by responsibility:
 * - `metrics-input.ts` — input types shared with the run driver
 * - `metrics-aggregate.ts` — usage accumulators and cross-bucket merging
 * - `metrics-agent-events.ts` — agent_run/agent_event extraction
 * - `metrics-artifacts.ts` — quality artifact copying
 * - `metrics-collect.ts` — per-sample collection
 *
 * Everything here is deterministic and offline: no model calls, ever.
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
	composeMetrics,
	emptyAgentCounts,
	emptyUsage,
	mergeTotalMetrics,
} from './metrics-aggregate'
import { copyArtifacts } from './metrics-artifacts'
import { collectSample, mergeOrchestrationMetrics } from './metrics-collect'
import type { CollectInput } from './metrics-input'
import type { EvalReport, SampleMetrics } from './types'
import { REPORT_FORMAT_VERSION } from './types'

export { mergeTotalMetrics } from './metrics-aggregate'
export { mergeOrchestrationMetrics } from './metrics-collect'
export type { CollectInput, CollectSample } from './metrics-input'

/* ------------------------------------------------------------------ *
 * Entry point
 * ------------------------------------------------------------------ */

/**
 * Collects all metrics for one eval run and writes report.json plus the
 * quality artifact copies into `input.outDir`.
 *
 * Layout produced:
 * ```
 * <outDir>/report.json
 * <outDir>/<sampleId>/artifacts/scripts/<chapterId>.nvs
 * <outDir>/<sampleId>/artifacts/previews/<chapterId>.json
 * <outDir>/<sampleId>/artifacts/bible/...
 * <outDir>/<sampleId>/artifacts/bible-manifest.json
 * <outDir>/<sampleId>/artifacts/assets/...
 * <outDir>/<sampleId>/artifacts/asset-manifest.json
 * ```
 *
 * Artifact paths inside report.json are relative to `outDir`.
 */
export async function collectMetrics(input: CollectInput): Promise<EvalReport> {
	await mkdir(input.outDir, { recursive: true })

	const samples: Record<string, SampleMetrics> = {}
	for (const sample of input.samples) {
		const artifacts = await copyArtifacts(
			sample.projectDir,
			sample.volumeId,
			sample.workId,
			sample.chapterIds,
			join(input.outDir, sample.sampleId),
			input.outDir,
		)
		{
			using db = new DatabaseSync(join(sample.projectDir, 'project.db'), {
				readOnly: true,
			})
			samples[sample.sampleId] = collectSample(db, sample, artifacts)
		}
	}

	// A crashed sample is part of the report with zeroed metrics — never
	// silently omitted, or a run with one crashing sample would look
	// complete to merge and compare.
	for (const crash of input.crashed ?? []) {
		samples[crash.sampleId] = {
			sampleId: crash.sampleId,
			title: crash.sampleId,
			status: 'crashed',
			error: crash.error,
			stageOutcomes: [],
			chapterIds: [],
			total: composeMetrics(emptyUsage(), null, emptyAgentCounts()),
			byStage: {},
			byChapter: [],
			assets: {
				total: 0,
				placeholder: 0,
				placeholderRate: null,
				failed: 0,
				stale: 0,
				needsAttention: 0,
				assetsNeedingAttention: 0,
			},
			orchestration: null,
			artifacts: {
				scripts: {},
				bibleManifest: null,
				assetManifest: null,
				previews: {},
			},
			runWallClockMs: 0,
		}
	}

	// Aggregate across samples. Token/request/image counters sum; nullable
	// agent rates pool the per-sample numerator/denominator counts before
	// deriving the rate; the wall clock sums per-sample run times (samples
	// run sequentially in one eval invocation). The cross-bucket merge
	// itself is shared with `pnpm eval merge`.
	const sampleList = Object.values(samples)
	const totalMetrics = mergeTotalMetrics(
		sampleList.map((sample) => sample.total),
	)
	const report: EvalReport = {
		formatVersion: REPORT_FORMAT_VERSION,
		label: input.label,
		startedAt: input.startedAt,
		finishedAt: input.finishedAt ?? new Date().toISOString(),
		source: { commit: input.commit, baseline: input.baseline },
		chaptersPerSample: input.chaptersPerSample,
		stagesRequested: input.stagesRequested,
		caps: input.caps,
		models: input.models,
		samples,
		total: totalMetrics,
		orchestration: mergeOrchestrationMetrics(sampleList),
		totalCostUsd: totalMetrics.costUsd,
		wallClockMs: sampleList.reduce(
			(sum, sample) => sum + sample.runWallClockMs,
			0,
		),
	}

	await writeFile(
		join(input.outDir, 'report.json'),
		`${JSON.stringify(report, null, '\t')}\n`,
	)
	return report
}
