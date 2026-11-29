/**
 * Metric collection for the evaluation harness.
 *
 * Reads the project SQLite database (usage, task, asset, run tables; plus
 * the agent-runtime `agent_run`/`agent_event` tables when they exist) and
 * the artifact files of one finished production run, computes every metric
 * of spec §5 aggregated by stage and chapter, writes `report.json`, and
 * copies the quality artifacts (scripts, bible, asset manifest) into the
 * run output directory for later comparison.
 *
 * Everything here is deterministic and offline: no model calls, ever.
 *
 * Attribution: usage rows carry no chapter column. Chapter attribution of
 * the per-chapter stages (write/review/stage/draw) uses the `run` table —
 * every scheduler run records `ref` = chapter id for chapter runs and
 * `started_at`/`ended_at`; a usage row belongs to the chapter whose run
 * interval contains its timestamp. Overlapping intervals (parallel image
 * work) are resolved in favour of the run whose kind matches the usage
 * purpose: image usage prefers image runs, text usage chapter runs.
 */
import type { Dirent } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { projectFiles } from '@novelive/format/model'
import type {
	AssetMetrics,
	ChapterMetrics,
	EvalCaps,
	EvalModelConfig,
	EvalReport,
	EvalStage,
	OrchestrationMetrics,
	QualityArtifacts,
	ReportStage,
	SampleMetrics,
	StageMetrics,
	StageOutcome,
} from './types'
import { PURPOSE_TO_STAGE, REPORT_FORMAT_VERSION } from './types'

/* ------------------------------------------------------------------ *
 * Input
 * ------------------------------------------------------------------ */

/** One finished sample run, as observed by the driver. */
export type CollectSample = {
	/** Sample id matching samples.json. */
	sampleId: string
	/** Absolute path of the project directory (contains project.db). */
	projectDir: string
	/** Work id inside the project. */
	workId: string
	/** Volume id inside the project. */
	volumeId: string
	/** Chapter ids that entered production, in order. */
	chapterIds: string[]
	/** Per-stage outcomes observed by the driver. */
	stageOutcomes: StageOutcome[]
	/** Wall clock of the sample run (import to last stage end), ms. */
	runWallClockMs: number
	/** Work title as imported. */
	title: string
}

export type CollectInput = {
	/** `--label` value. */
	label: string
	/** Run output directory; report.json and artifact copies land here. */
	outDir: string
	/** ISO timestamp when the run started. */
	startedAt: string
	/** Chapters per sample (`--chapters`). */
	chaptersPerSample: number
	/** Stages requested via `--stages`. */
	stagesRequested: EvalStage[]
	/** Caps in force during the run. */
	caps: EvalCaps
	/** Model configuration in force during the run. */
	models: EvalModelConfig[]
	/** Git commit of the evaluated code, when known. */
	commit: string | null
	/** True when the evaluated tree is the unmodified baseline. */
	baseline: boolean
	/** One entry per imported sample. */
	samples: CollectSample[]
	/** ISO timestamp for report finalization; defaults to now. */
	finishedAt?: string
}

/* ------------------------------------------------------------------ *
 * SQLite row shapes (raw; STRICT tables yield number | bigint | null)
 * ------------------------------------------------------------------ */

type SqlValue = string | number | bigint | null

type UsageRow = {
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

type RunRow = {
	run_id: SqlValue
	kind: SqlValue
	ref: SqlValue
	started_at: SqlValue
	ended_at: SqlValue
}

type AssetRow = {
	status: SqlValue
}

type AgentRunRow = {
	run_id: SqlValue
	stage: SqlValue
	chapter_id: SqlValue
	scope_key: SqlValue
	status: SqlValue
	started_at: SqlValue
	ended_at: SqlValue
}

function text(value: SqlValue): string | null {
	if (value === null) return null
	return typeof value === 'bigint' ? String(value) : String(value)
}

function num(value: SqlValue): number {
	if (value === null) return 0
	return Number(value)
}

/* ------------------------------------------------------------------ *
 * Metric aggregation
 * ------------------------------------------------------------------ */

/** Nullable agent-loop metrics; every field null in the legacy pipeline. */
type AgentNullables = {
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

function nullAgentMetrics(): AgentNullables {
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
type UsageAcc = {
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

function emptyUsage(): UsageAcc {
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

function addUsageRow(target: UsageAcc, row: UsageRow) {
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

function mergeUsage(target: UsageAcc, source: UsageAcc) {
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

function usageFields(usage: UsageAcc) {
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

function composeMetrics(usage: UsageAcc, agent: AgentNullables): StageMetrics {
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
function mergeAgentMetrics(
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

/* ------------------------------------------------------------------ *
 * agent_run / agent_event extraction (new pipeline only)
 * ------------------------------------------------------------------ */

function tableExists(db: DatabaseSync, name: string): boolean {
	return (
		db
			.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
			.get(name) !== undefined
	)
}

/**
 * Derives agent-loop metrics from agent_event rows of the given runs.
 *
 * Event kinds consumed (written by the agent kernel, spec §2.6):
 * - `finish`        payload `{ ok: boolean, first: boolean }` — one per finish
 *                   submission; `first` marks the first submission of a run
 * - `verify`        payload `{ accepted: number, rejected: number }` — verify
 *                   verdict counts per finish submission
 * - `repair`        one row per repair turn (schema-invalid or verify-rejected
 *                   resubmission)
 * - `review_issue`  payload `{ severity: 'blocker'|'major'|'minor' }`
 * - `review_round`  one row per re-review round
 * - `verify_fix`    payload `{ verdict: 'fixed'|'not_fixed'|'regressed' }`
 * - `visual_audit`  payload `{ firstPass: boolean }`
 *
 * Unknown kinds are ignored, keeping this forward-compatible.
 */
function agentMetricsFromEvents(
	db: DatabaseSync,
	runIds: readonly string[],
): AgentNullables {
	const result = nullAgentMetrics()
	if (runIds.length === 0) return result
	const marks = runIds.map(() => '?').join(',')
	const rows = db
		.prepare(
			`SELECT run_id, kind, payload_json FROM agent_event WHERE run_id IN (${marks}) ORDER BY run_id, seq`,
		)
		.all(...runIds) as unknown as {
		run_id: SqlValue
		kind: SqlValue
		payload_json: SqlValue
	}[]

	// firstPassRate is per run: numerator = runs whose first:true finish had
	// ok:true, denominator = runs having any first:true finish event.
	const runsFirstPass = new Set<string>()
	const runsWithFirstFinish = new Set<string>()
	let verifyAccepted = 0
	let verifyRejected = 0
	let repairTurns = 0
	const runsSeen = new Set<string>()
	const severities = { blocker: 0, major: 0, minor: 0 }
	let sawSeverity = false
	let fixFixed = 0
	let fixTotal = 0
	let reviewRounds = 0
	let visualFirst = 0
	let visualTotal = 0

	for (const row of rows) {
		if (row.kind === 'cache' || row.kind === 'model_attempt') continue
		const runId = text(row.run_id)
		if (runId !== null) runsSeen.add(runId)
		let payload: Record<string, unknown> = {}
		if (row.payload_json !== null) {
			try {
				const parsed: unknown = JSON.parse(String(row.payload_json))
				if (
					parsed !== null &&
					typeof parsed === 'object' &&
					!Array.isArray(parsed)
				)
					payload = { ...(parsed as Record<string, unknown>) }
			} catch {
				continue
			}
		}
		switch (text(row.kind)) {
			case 'finish': {
				if (payload.first === true) {
					if (runId !== null) {
						runsWithFirstFinish.add(runId)
						if (payload.ok === true) runsFirstPass.add(runId)
					}
				}
				break
			}
			case 'verify':
				verifyAccepted +=
					typeof payload.accepted === 'number' ? payload.accepted : 0
				verifyRejected +=
					typeof payload.rejected === 'number' ? payload.rejected : 0
				break
			case 'repair':
				repairTurns += 1
				break
			case 'review_issue':
				if (
					payload.severity === 'blocker' ||
					payload.severity === 'major' ||
					payload.severity === 'minor'
				) {
					severities[payload.severity] += 1
					sawSeverity = true
				}
				break
			case 'review_round':
				reviewRounds += 1
				break
			case 'verify_fix':
				fixTotal += 1
				if (payload.verdict === 'fixed') fixFixed += 1
				break
			case 'visual_audit':
				visualTotal += 1
				if (payload.firstPass === true) visualFirst += 1
				break
		}
	}

	if (runsWithFirstFinish.size > 0)
		result.firstPassRate = runsFirstPass.size / runsWithFirstFinish.size
	if (verifyAccepted + verifyRejected > 0)
		result.verifyRejectionRate =
			verifyRejected / (verifyAccepted + verifyRejected)
	if (runsSeen.size > 0) result.repairTurnsMean = repairTurns / runsSeen.size
	if (sawSeverity) result.reviewIssuesBySeverity = severities
	if (fixTotal > 0) result.revisionFixRate = fixFixed / fixTotal
	if (runsSeen.size > 0 && reviewRounds > 0)
		result.reviewRoundsMean = reviewRounds / runsSeen.size
	if (visualTotal > 0)
		result.visualAuditFirstPassRate = visualFirst / visualTotal
	return result
}

function agentStageToReport(stage: string | null): ReportStage | null {
	switch (stage) {
		case 'preview':
			return 'preview'
		case 'synthesis':
		case 'synthesize':
			return 'synthesis'
		case 'writing':
		case 'write':
			return 'writing'
		case 'review':
			return 'review'
		case 'art':
		case 'stage':
		case 'draw':
			return 'art'
		default:
			return null
	}
}

/* ------------------------------------------------------------------ *
 * Artifact copying
 * ------------------------------------------------------------------ */

async function copyIfExists(
	source: string,
	target: string,
): Promise<string | null> {
	try {
		await mkdir(join(target, '..'), { recursive: true })
		await copyFile(source, target)
		return target
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
		throw error
	}
}

async function listRecursive(dir: string): Promise<string[]> {
	const out: string[] = []
	async function walk(current: string, prefix: string) {
		let entries: Dirent[]
		try {
			entries = await readdir(current, { withFileTypes: true })
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
			throw error
		}
		for (const entry of entries) {
			const relative = prefix ? `${prefix}/${entry.name}` : entry.name
			if (entry.isDirectory()) await walk(join(current, entry.name), relative)
			else if (entry.isFile()) out.push(relative)
		}
	}
	await walk(dir, '')
	return out.sort()
}

/**
 * Copies the quality artifacts of one sample into
 * `<outDir>/<sampleId>/artifacts/`:
 * - `scripts/<chapterId>.nvs` — every scene of the chapter concatenated, or
 *   `source/production/<chapterId>/draft.nvs` when staging has not written scene files yet
 * - `previews/<chapterId>.json` — chapter preview documents
 * - `bible/…` — every bible document of every scope (series, volume, work)
 *   plus the glossaries, mirroring the project's scoped layout
 * - `assets/…` — asset-registry.json copies per scope
 * - `bible-manifest.json` / `asset-manifest.json` — lists of copied files
 *
 * Returned paths are relative to `outDir` so report.json stays relocatable.
 */
async function copyArtifacts(
	projectDir: string,
	volumeId: string,
	workId: string,
	chapterIds: readonly string[],
	sampleOutDir: string,
	outDir: string,
): Promise<QualityArtifacts> {
	const artifactsDir = join(sampleOutDir, 'artifacts')
	const rel = (absolute: string) => absolute.slice(outDir.length + 1)

	const scripts: Record<string, string | null> = {}
	for (const chapterId of chapterIds) {
		const ref = { volumeId, workId, chapterId }
		let sceneIds: string[] = []
		try {
			const raw = await readFile(
				join(projectDir, projectFiles.chapter(ref).path),
				'utf8',
			)
			const chapter: unknown = JSON.parse(raw)
			if (
				chapter !== null &&
				typeof chapter === 'object' &&
				'sceneIds' in chapter &&
				Array.isArray(chapter.sceneIds) &&
				chapter.sceneIds.every((scene) => typeof scene === 'string')
			)
				sceneIds = chapter.sceneIds as string[]
		} catch {
			sceneIds = []
		}
		const parts: string[] = []
		for (const sceneId of sceneIds) {
			try {
				parts.push(
					await readFile(
						join(projectDir, projectFiles.scene(ref, sceneId)),
						'utf8',
					),
				)
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
			}
		}
		if (parts.length === 0) {
			try {
				const draft = await readFile(
					join(projectDir, 'source', 'production', chapterId, 'draft.nvs'),
					'utf8',
				)
				if (draft.trim().length > 0) parts.push(draft)
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
			}
		}
		if (parts.length === 0) {
			scripts[chapterId] = null
			continue
		}
		const target = join(artifactsDir, 'scripts', `${chapterId}.nvs`)
		await mkdir(join(target, '..'), { recursive: true })
		await writeFile(target, parts.join('\n\n'))
		scripts[chapterId] = rel(target)
	}

	const previews: Record<string, string | null> = {}
	for (const chapterId of chapterIds) {
		const copied = await copyIfExists(
			join(projectDir, projectFiles.preview(chapterId).path),
			join(artifactsDir, 'previews', `${chapterId}.json`),
		)
		previews[chapterId] = copied === null ? null : rel(copied)
	}

	// Bible and asset registries exist at three scopes: series (project
	// root), volume, and work. Copy whatever exists at each scope.
	const scopes = [
		{ prefix: '', dir: projectDir },
		{
			prefix: `volumes/${volumeId}/`,
			dir: join(projectDir, 'volumes', volumeId),
		},
		{
			prefix: `volumes/${volumeId}/works/${workId}/`,
			dir: join(projectDir, 'volumes', volumeId, 'works', workId),
		},
	]

	const bibleFiles: string[] = []
	for (const { prefix, dir } of scopes) {
		for (const file of await listRecursive(join(dir, 'bible'))) {
			const copied = await copyIfExists(
				join(dir, 'bible', file),
				join(artifactsDir, 'bible', `${prefix}bible`, file),
			)
			if (copied !== null) bibleFiles.push(rel(copied))
		}
		const glossary = await copyIfExists(
			join(dir, 'glossary.json'),
			join(artifactsDir, 'bible', `${prefix}glossary.json`),
		)
		if (glossary !== null) bibleFiles.push(rel(glossary))
	}
	let bibleManifest: string | null = null
	if (bibleFiles.length > 0) {
		const manifestPath = join(artifactsDir, 'bible-manifest.json')
		await mkdir(artifactsDir, { recursive: true })
		await writeFile(manifestPath, `${JSON.stringify(bibleFiles, null, '\t')}\n`)
		bibleManifest = rel(manifestPath)
	}

	const assetFiles: string[] = []
	for (const { prefix, dir } of scopes) {
		const copied = await copyIfExists(
			join(dir, 'assets', 'asset-registry.json'),
			join(artifactsDir, 'assets', `${prefix}asset-registry.json`),
		)
		if (copied !== null) assetFiles.push(rel(copied))
	}
	let assetManifest: string | null = null
	if (assetFiles.length > 0) {
		const manifestPath = join(artifactsDir, 'asset-manifest.json')
		await mkdir(artifactsDir, { recursive: true })
		await writeFile(manifestPath, `${JSON.stringify(assetFiles, null, '\t')}\n`)
		assetManifest = rel(manifestPath)
	}

	return { scripts, bibleManifest, assetManifest, previews }
}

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
	// an image run, text usage inside a chapter run. Fall back to any
	// chapter-scoped run containing the timestamp.
	let fallback: string | null = null
	for (const run of runs) {
		if (run.ref === null || at < run.start || at > run.end) continue
		if (isImage && run.kind === 'image') return run.ref
		if (!isImage && run.kind === 'chapter') return run.ref
		if (fallback === null) fallback = run.ref
	}
	return fallback
}

function collectSample(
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
	const agentFor = (stage: ReportStage | null, chapterId: string | null) => {
		if (!hasAgentTables) return nullAgentMetrics()
		return agentMetricsFromEvents(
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
		let totalAgent = nullAgentMetrics()
		let stageCount = 0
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
			byStage[stage] = composeMetrics(usage, agent)
			mergeUsage(totalUsage, usage)
			totalAgent = mergeAgentMetrics(totalAgent, agent, {
				target: stageCount,
				source: 1,
			})
			stageCount += 1
		}
		byChapter.push({
			chapterId,
			stagesCompleted: okStages,
			stagesFailed: failedStages,
			total: composeMetrics(totalUsage, totalAgent),
			byStage,
		})
	}

	// Sample-level per-stage aggregates.
	const sampleTotal = emptyUsage()
	let sampleAgent = nullAgentMetrics()
	let sampleStageCount = 0
	const byStage: Partial<Record<ReportStage, StageMetrics>> = {}
	const sampleStages = new Set<ReportStage>(sampleBuckets.keys())
	for (const row of agentRunRows) {
		const stage = agentStageToReport(text(row.stage))
		if (stage !== null) sampleStages.add(stage)
	}
	for (const stage of sampleStages) {
		const usage = sampleBuckets.get(stage) ?? emptyUsage()
		const agent = agentFor(stage, null)
		byStage[stage] = composeMetrics(usage, agent)
		mergeUsage(sampleTotal, usage)
		sampleAgent = mergeAgentMetrics(sampleAgent, agent, {
			target: sampleStageCount,
			source: 1,
		})
		sampleStageCount += 1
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

	const composedSampleTotal = composeMetrics(sampleTotal, sampleAgent)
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

	// Aggregate across samples. Token/request/image counters sum; nullable
	// agent metrics merge as per-sample means; the wall clock sums per-sample
	// run times (samples run sequentially in one eval invocation). The
	// cross-bucket merge itself is shared with `pnpm eval merge`.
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
