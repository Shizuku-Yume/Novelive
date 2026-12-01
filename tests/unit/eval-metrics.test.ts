/**
 * Unit tests for tools/eval/metrics.ts with synthetic project databases.
 * Everything runs offline; no model calls, no cassettes needed.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { loadScript } from '../../tools/eval/lib/compare-orchestrate'
import {
	type CollectSample,
	collectMetrics,
	mergeOrchestrationMetrics,
} from '../../tools/eval/metrics'
import type { EvalReport, SampleMetrics } from '../../tools/eval/types'

let directory: string
let projectDir: string
let outDir: string

const workId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
const volumeId = 'vol1'

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), 'novelive-eval-metrics-'))
	projectDir = join(directory, 'project')
	outDir = join(directory, 'out')
	await mkdir(projectDir, { recursive: true })
})

afterEach(async () => {
	await rm(directory, { recursive: true, force: true })
})

/* -------------------------------------------------------------- *
 * Fixture helpers
 * -------------------------------------------------------------- */

function createProjectDb(options: { agentTables?: boolean } = {}) {
	const path = join(projectDir, 'project.db')
	{
		using db = new DatabaseSync(path)
		db.exec(`
			CREATE TABLE work (
				work_id TEXT PRIMARY KEY, title TEXT NOT NULL, queue_pos INTEGER NOT NULL,
				status TEXT NOT NULL DEFAULT 'queued', pause_reason TEXT, awaiting_task TEXT,
				settings_rev INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
			) STRICT;
			CREATE TABLE run (
				run_id TEXT PRIMARY KEY, work_id TEXT NOT NULL, kind TEXT NOT NULL, ref TEXT,
				status TEXT NOT NULL, owner_pid INTEGER, suspended_at INTEGER,
				resume_attempts INTEGER NOT NULL DEFAULT 0,
				started_at INTEGER NOT NULL, ended_at INTEGER,
				usage_input INTEGER, usage_output INTEGER, usage_cache_read INTEGER,
				usage_cache_write INTEGER, usage_reasoning INTEGER, image_count INTEGER,
				cost_usd REAL, cost_priced INTEGER NOT NULL DEFAULT 0,
				error_type TEXT, error_message TEXT, meta TEXT
			) STRICT;
			CREATE TABLE task (
				task_id TEXT PRIMARY KEY, work_id TEXT NOT NULL, kind TEXT NOT NULL,
				ref_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
				phase TEXT NOT NULL DEFAULT 'queued', priority INTEGER NOT NULL DEFAULT 0,
				seq INTEGER NOT NULL UNIQUE, attempts INTEGER NOT NULL DEFAULT 0,
				desensitized INTEGER NOT NULL DEFAULT 0, error_type TEXT, input_hash TEXT,
				settings_rev INTEGER, run_id TEXT, starts INTEGER NOT NULL DEFAULT 0,
				done_once INTEGER NOT NULL DEFAULT 0,
				created_at INTEGER NOT NULL, started_at INTEGER, ended_at INTEGER
			) STRICT;
			CREATE TABLE asset (
				work_id TEXT NOT NULL, asset_key TEXT NOT NULL, kind TEXT NOT NULL,
				base_key TEXT, status TEXT NOT NULL DEFAULT 'pending',
				draw_count INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 0,
				chapter_id TEXT, PRIMARY KEY (work_id, asset_key)
			) STRICT;
			CREATE TABLE usage (
				usage_id TEXT PRIMARY KEY, work_id TEXT NOT NULL, step_id TEXT,
				at INTEGER NOT NULL, slot TEXT NOT NULL, role TEXT, purpose TEXT,
				provider_name TEXT, model TEXT NOT NULL,
				usage_input INTEGER, usage_output INTEGER, usage_cache_read INTEGER,
				usage_cache_write INTEGER, usage_reasoning INTEGER, image_count INTEGER,
				cost_usd REAL, cost_priced INTEGER NOT NULL DEFAULT 0
			) STRICT;
		`)
		if (options.agentTables) {
			db.exec(`
				CREATE TABLE agent_run (
					run_id TEXT PRIMARY KEY, parent_run_id TEXT, work_id TEXT NOT NULL,
					stage TEXT NOT NULL, scope_key TEXT NOT NULL, chapter_id TEXT,
					scene_id TEXT, asset_id TEXT, prompt_id TEXT, prompt_version INTEGER,
					role TEXT, model TEXT, input_hash TEXT, status TEXT NOT NULL,
					result_json TEXT, unresolved_json TEXT, usage_json TEXT,
					cache_read INTEGER, cache_write INTEGER,
					started_at INTEGER NOT NULL, ended_at INTEGER
				) STRICT;
				CREATE TABLE agent_event (
					run_id TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL,
					payload_json TEXT, at INTEGER NOT NULL,
					PRIMARY KEY (run_id, seq)
				) STRICT;
			`)
		}
		db.prepare(
			'INSERT INTO work (work_id, title, queue_pos, created_at) VALUES (?, ?, 0, 0)',
		).run(workId, '测试作品')
	}
	return path
}

function insertUsage(
	dbPath: string,
	row: {
		id: string
		at: number
		purpose: string
		model?: string
		input?: number
		output?: number
		cacheRead?: number
		cacheWrite?: number
		images?: number
		costUsd?: number
		priced?: boolean
	},
) {
	using db = new DatabaseSync(dbPath)
	if (row.images !== undefined) {
		db.prepare(
			`INSERT INTO usage (usage_id, work_id, at, slot, purpose, model, image_count, cost_usd, cost_priced)
			 VALUES (?, ?, ?, 'image', ?, ?, ?, ?, ?)`,
		).run(
			row.id,
			workId,
			row.at,
			row.purpose,
			row.model ?? 'gpt-image-2.6-sunburst',
			row.images,
			row.costUsd ?? null,
			row.priced ? 1 : 0,
		)
		return
	}
	db.prepare(
		`INSERT INTO usage (usage_id, work_id, at, slot, purpose, model, usage_input, usage_output, usage_cache_read, usage_cache_write, cost_usd, cost_priced)
		 VALUES (?, ?, ?, 'main', ?, ?, ?, ?, ?, ?, ?, ?)`,
	).run(
		row.id,
		workId,
		row.at,
		row.purpose,
		row.model ?? 'devin-swe-2-1',
		row.input ?? 0,
		row.output ?? 0,
		row.cacheRead ?? 0,
		row.cacheWrite ?? 0,
		row.costUsd ?? null,
		row.priced ? 1 : 0,
	)
}

function insertRun(
	dbPath: string,
	row: {
		id: string
		kind: string
		ref: string
		startedAt: number
		endedAt: number | null
	},
) {
	using db = new DatabaseSync(dbPath)
	db.prepare(
		'INSERT INTO run (run_id, work_id, kind, ref, status, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
	).run(row.id, workId, row.kind, row.ref, 'done', row.startedAt, row.endedAt)
}

function insertAsset(dbPath: string, key: string, status: string) {
	using db = new DatabaseSync(dbPath)
	db.prepare(
		'INSERT INTO asset (work_id, asset_key, kind, status) VALUES (?, ?, ?, ?)',
	).run(workId, key, 'base', status)
}

function insertTask(
	dbPath: string,
	row: { id: string; kind: string; refId: string; status: string; seq: number },
) {
	using db = new DatabaseSync(dbPath)
	db.prepare(
		'INSERT INTO task (task_id, work_id, kind, ref_id, status, seq, created_at) VALUES (?, ?, ?, ?, ?, ?, 0)',
	).run(row.id, workId, row.kind, row.refId, row.status, row.seq)
}

function insertAgentRun(
	dbPath: string,
	row: { id: string; stage: string; chapterId: string | null },
) {
	using db = new DatabaseSync(dbPath)
	db.prepare(
		'INSERT INTO agent_run (run_id, work_id, stage, scope_key, chapter_id, status, started_at) VALUES (?, ?, ?, ?, ?, ?, 0)',
	).run(row.id, workId, row.stage, 'scope', row.chapterId, 'ok')
}

function insertAgentEvent(
	dbPath: string,
	row: { runId: string; seq: number; kind: string; payload?: unknown },
) {
	using db = new DatabaseSync(dbPath)
	db.prepare(
		'INSERT INTO agent_event (run_id, seq, kind, payload_json, at) VALUES (?, ?, ?, ?, 0)',
	).run(
		row.runId,
		row.seq,
		row.kind,
		row.payload === undefined ? null : JSON.stringify(row.payload),
	)
}

async function writeProjectFiles(files: Record<string, string>) {
	for (const [path, content] of Object.entries(files)) {
		const target = join(projectDir, path)
		await mkdir(join(target, '..'), { recursive: true })
		await writeFile(target, content)
	}
}

function sampleInput(overrides: Partial<CollectSample> = {}): CollectSample {
	return {
		sampleId: 'yesou',
		projectDir,
		workId,
		volumeId,
		chapterIds: ['ch1', 'ch2'],
		stageOutcomes: [
			{ stage: 'preview', status: 'ok', error: null },
			{ stage: 'synthesis', status: 'ok', error: null },
			{ stage: 'writing', status: 'ok', error: null },
			{ stage: 'review', status: 'ok', error: null },
			{ stage: 'art', status: 'ok', error: null },
		],
		runWallClockMs: 60_000,
		title: '测试作品',
		...overrides,
	}
}

async function run(input: {
	samples: CollectSample[]
	crashed?: readonly { sampleId: string; error: string }[]
	label?: string
}): Promise<{ report: EvalReport; reportPath: string }> {
	const report = await collectMetrics({
		label: input.label ?? 'test',
		outDir,
		startedAt: new Date('2026-11-27T10:00:00Z').toISOString(),
		chaptersPerSample: 2,
		stagesRequested: ['preview', 'synthesis', 'writing', 'review', 'art'],
		caps: { tokenCap: 15_000_000, imageCap: 30 },
		models: [
			{
				role: 'main',
				model: 'devin-swe-2-1',
				provider: 'openai-responses',
			},
		],
		commit: '4785e07',
		baseline: true,
		samples: input.samples,
		crashed: input.crashed,
		finishedAt: new Date('2026-11-27T11:00:00Z').toISOString(),
	})
	return { report, reportPath: join(outDir, 'report.json') }
}

/* -------------------------------------------------------------- *
 * Usage aggregation
 * -------------------------------------------------------------- */

describe('usage aggregation', () => {
	test('sums tokens, cache, requests and images by stage', async () => {
		const dbPath = createProjectDb()
		insertUsage(dbPath, {
			id: 'u1',
			at: 1000,
			purpose: 'preview',
			input: 100,
			output: 50,
			cacheRead: 20,
			cacheWrite: 10,
		})
		insertUsage(dbPath, {
			id: 'u2',
			at: 2000,
			purpose: 'preview',
			input: 200,
			output: 80,
			cacheRead: 30,
			cacheWrite: 0,
		})
		insertUsage(dbPath, {
			id: 'u3',
			at: 3000,
			purpose: 'synthesize',
			input: 500,
			output: 200,
		})
		insertUsage(dbPath, {
			id: 'u4',
			at: 4000,
			purpose: 'write',
			input: 700,
			output: 300,
			cacheRead: 100,
		})
		insertUsage(dbPath, { id: 'u5', at: 5000, purpose: 'draw', images: 2 })

		const { report } = await run({ samples: [sampleInput()] })
		const sample = report.samples.yesou

		const preview = sample.byStage.preview
		expect(preview?.inputTokens).toBe(300)
		expect(preview?.outputTokens).toBe(130)
		expect(preview?.cacheReadTokens).toBe(50)
		expect(preview?.cacheWriteTokens).toBe(10)
		expect(preview?.textRequests).toBe(2)
		expect(preview?.wallClockMs).toBe(1000)

		const synthesis = sample.byStage.synthesis
		expect(synthesis?.inputTokens).toBe(500)
		expect(synthesis?.textRequests).toBe(1)

		const art = sample.byStage.art
		expect(art?.images).toBe(2)
		expect(art?.imageRequests).toBe(1)

		expect(sample.total.inputTokens).toBe(1500)
		expect(sample.total.outputTokens).toBe(630)
		expect(sample.total.images).toBe(2)
		expect(sample.total.textRequests).toBe(4)
	})

	test('cache hit rate is cacheRead / (cacheRead + input), null when no input', async () => {
		const dbPath = createProjectDb()
		insertUsage(dbPath, {
			id: 'u1',
			at: 1000,
			purpose: 'write',
			input: 300,
			output: 100,
			cacheRead: 100,
		})
		insertUsage(dbPath, { id: 'u2', at: 2000, purpose: 'draw', images: 1 })

		const { report } = await run({ samples: [sampleInput()] })
		const sample = report.samples.yesou
		expect(sample.byStage.writing?.cacheHitRate).toBeCloseTo(0.25)
		expect(sample.byStage.art?.cacheHitRate).toBeNull()
	})

	test('cost is null when nothing priced and sums priced rows only', async () => {
		const dbPath = createProjectDb()
		insertUsage(dbPath, {
			id: 'u1',
			at: 1000,
			purpose: 'preview',
			input: 100,
			output: 10,
		})
		const first = await run({ samples: [sampleInput()] })
		expect(first.report.samples.yesou.total.costUsd).toBeNull()
		expect(first.report.totalCostUsd).toBeNull()

		await rm(projectDir, { recursive: true, force: true })
		await mkdir(projectDir, { recursive: true })
		const dbPath2 = createProjectDb()
		insertUsage(dbPath2, {
			id: 'u1',
			at: 1000,
			purpose: 'preview',
			input: 100,
			output: 10,
			costUsd: 0.5,
			priced: true,
		})
		insertUsage(dbPath2, {
			id: 'u2',
			at: 2000,
			purpose: 'preview',
			input: 100,
			output: 10,
		})
		const second = await run({ samples: [sampleInput()] })
		expect(second.report.samples.yesou.total.costUsd).toBeCloseTo(0.5)
		expect(second.report.totalCostUsd).toBeCloseTo(0.5)
	})

	test('per-chapter attribution uses run intervals', async () => {
		const dbPath = createProjectDb()
		insertRun(dbPath, {
			id: 'r1',
			kind: 'chapter',
			ref: 'ch1',
			startedAt: 1000,
			endedAt: 4000,
		})
		insertRun(dbPath, {
			id: 'r2',
			kind: 'chapter',
			ref: 'ch2',
			startedAt: 5000,
			endedAt: 8000,
		})
		insertUsage(dbPath, {
			id: 'u1',
			at: 2000,
			purpose: 'write',
			input: 100,
			output: 10,
		})
		insertUsage(dbPath, {
			id: 'u2',
			at: 6000,
			purpose: 'write',
			input: 200,
			output: 20,
		})
		insertUsage(dbPath, {
			id: 'u3',
			at: 3000,
			purpose: 'review',
			input: 50,
			output: 5,
		})

		const { report } = await run({ samples: [sampleInput()] })
		const sample = report.samples.yesou
		const ch1 = sample.byChapter.find((chapter) => chapter.chapterId === 'ch1')
		const ch2 = sample.byChapter.find((chapter) => chapter.chapterId === 'ch2')
		expect(ch1?.total.inputTokens).toBe(150)
		expect(ch2?.total.inputTokens).toBe(200)
		expect(ch1?.byStage.writing?.inputTokens).toBe(100)
		expect(ch1?.byStage.review?.inputTokens).toBe(50)
		expect(ch2?.byStage.writing?.inputTokens).toBe(200)
	})
})

/* -------------------------------------------------------------- *
 * Asset metrics
 * -------------------------------------------------------------- */

describe('asset metrics', () => {
	test('placeholder rate, failed, needs_attention counts', async () => {
		const dbPath = createProjectDb()
		insertAsset(dbPath, 'a1', 'drawn')
		insertAsset(dbPath, 'a2', 'placeholder')
		insertAsset(dbPath, 'a3', 'placeholder')
		insertAsset(dbPath, 'a4', 'failed')
		insertAsset(dbPath, 'a5', 'stale')
		insertTask(dbPath, {
			id: 't1',
			kind: 'image',
			refId: 'a2',
			status: 'needs_attention',
			seq: 1,
		})
		insertTask(dbPath, {
			id: 't2',
			kind: 'chapter',
			refId: 'ch1',
			status: 'needs_attention',
			seq: 2,
		})

		const { report } = await run({ samples: [sampleInput()] })
		const assets = report.samples.yesou.assets
		expect(assets.total).toBe(5)
		expect(assets.placeholder).toBe(2)
		expect(assets.placeholderRate).toBeCloseTo(0.4)
		expect(assets.failed).toBe(1)
		expect(assets.stale).toBe(1)
		expect(assets.needsAttention).toBe(2)
		expect(assets.assetsNeedingAttention).toBe(1)
	})

	test('placeholder rate is null with no assets', async () => {
		createProjectDb()
		const { report } = await run({ samples: [sampleInput()] })
		expect(report.samples.yesou.assets.total).toBe(0)
		expect(report.samples.yesou.assets.placeholderRate).toBeNull()
	})
})

/* -------------------------------------------------------------- *
 * Agent tables absent (legacy pipeline)
 * -------------------------------------------------------------- */

describe('legacy pipeline', () => {
	test('agent-derived metrics are all null without agent tables', async () => {
		const dbPath = createProjectDb()
		insertUsage(dbPath, {
			id: 'u1',
			at: 1000,
			purpose: 'write',
			input: 100,
			output: 10,
		})
		const { report } = await run({ samples: [sampleInput()] })
		const total = report.samples.yesou.total
		expect(total.firstPassRate).toBeNull()
		expect(total.verifyRejectionRate).toBeNull()
		expect(total.repairTurnsMean).toBeNull()
		expect(total.reviewIssuesBySeverity).toBeNull()
		expect(total.revisionFixRate).toBeNull()
		expect(total.reviewRoundsMean).toBeNull()
		expect(total.visualAuditFirstPassRate).toBeNull()
	})
})

/* -------------------------------------------------------------- *
 * Agent event metrics
 * -------------------------------------------------------------- */

describe('agent event metrics', () => {
	test('first-pass rate, verify rejection, repair turns, review metrics', async () => {
		const dbPath = createProjectDb({ agentTables: true })
		insertAgentRun(dbPath, { id: 'ar1', stage: 'writing', chapterId: 'ch1' })
		insertAgentRun(dbPath, { id: 'ar2', stage: 'writing', chapterId: 'ch1' })
		insertAgentEvent(dbPath, {
			runId: 'ar1',
			seq: 1,
			kind: 'finish',
			payload: { ok: true, first: true },
		})
		insertAgentEvent(dbPath, {
			runId: 'ar2',
			seq: 1,
			kind: 'finish',
			payload: { ok: false, first: true },
		})
		insertAgentEvent(dbPath, {
			runId: 'ar2',
			seq: 2,
			kind: 'finish',
			payload: { ok: true, first: false },
		})
		insertAgentEvent(dbPath, {
			runId: 'ar2',
			seq: 3,
			kind: 'verify',
			payload: { accepted: 3, rejected: 1 },
		})
		insertAgentEvent(dbPath, { runId: 'ar2', seq: 4, kind: 'repair' })
		insertAgentEvent(dbPath, { runId: 'ar2', seq: 5, kind: 'repair' })

		insertAgentRun(dbPath, { id: 'ar3', stage: 'review', chapterId: 'ch1' })
		insertAgentEvent(dbPath, {
			runId: 'ar3',
			seq: 1,
			kind: 'review_issue',
			payload: { severity: 'blocker' },
		})
		insertAgentEvent(dbPath, {
			runId: 'ar3',
			seq: 2,
			kind: 'review_issue',
			payload: { severity: 'major' },
		})
		insertAgentEvent(dbPath, {
			runId: 'ar3',
			seq: 3,
			kind: 'review_issue',
			payload: { severity: 'minor' },
		})
		insertAgentEvent(dbPath, { runId: 'ar3', seq: 4, kind: 'review_round' })
		insertAgentEvent(dbPath, {
			runId: 'ar3',
			seq: 5,
			kind: 'verify_fix',
			payload: { verdict: 'fixed' },
		})
		insertAgentEvent(dbPath, {
			runId: 'ar3',
			seq: 6,
			kind: 'verify_fix',
			payload: { verdict: 'not_fixed' },
		})

		insertAgentRun(dbPath, { id: 'ar4', stage: 'art', chapterId: 'ch1' })
		insertAgentEvent(dbPath, {
			runId: 'ar4',
			seq: 1,
			kind: 'visual_audit',
			payload: { firstPass: true },
		})
		insertAgentEvent(dbPath, {
			runId: 'ar4',
			seq: 2,
			kind: 'visual_audit',
			payload: { firstPass: false },
		})

		const { report } = await run({ samples: [sampleInput()] })
		const sample = report.samples.yesou

		expect(sample.total.firstPassRate).not.toBeNull()
		// firstPassRate = runs accepted on first submission / runs with a first
		// finish event: ar1 counts as first-pass, ar2 (rejected once then
		// resubmitted) counts in the denominator but NOT the numerator → 1/2
		const writing = sample.byStage.writing
		expect(writing?.firstPassRate).toBeCloseTo(0.5)
		expect(writing?.verifyRejectionRate).toBeCloseTo(0.25)
		expect(writing?.repairTurnsMean).toBeCloseTo(1)

		const review = sample.byStage.review
		expect(review?.reviewIssuesBySeverity).toEqual({
			blocker: 1,
			major: 1,
			minor: 1,
		})
		expect(review?.revisionFixRate).toBeCloseTo(0.5)

		const art = sample.byStage.art
		expect(art?.visualAuditFirstPassRate).toBeCloseTo(0.5)
	})

	test('reviewRoundsMean is null without review_round events, number with them', async () => {
		const dbPath = createProjectDb({ agentTables: true })
		insertAgentRun(dbPath, { id: 'ar1', stage: 'review', chapterId: 'ch1' })
		insertAgentEvent(dbPath, {
			runId: 'ar1',
			seq: 1,
			kind: 'finish',
			payload: { ok: true, first: true },
		})
		// A review run with no review_round events: reviewRoundsMean is null
		// (no re-review rounds occurred), not zero.
		const first = await run({ samples: [sampleInput()] })
		expect(
			first.report.samples.yesou.byStage.review?.reviewRoundsMean,
		).toBeNull()

		insertAgentEvent(dbPath, { runId: 'ar1', seq: 2, kind: 'review_round' })
		const second = await run({ samples: [sampleInput()] })
		expect(
			second.report.samples.yesou.byStage.review?.reviewRoundsMean,
		).toBeCloseTo(1)
	})

	test('unknown event kinds are ignored', async () => {
		const dbPath = createProjectDb({ agentTables: true })
		insertAgentRun(dbPath, { id: 'ar1', stage: 'writing', chapterId: 'ch1' })
		insertAgentEvent(dbPath, {
			runId: 'ar1',
			seq: 1,
			kind: 'future_kind',
			payload: { anything: true },
		})
		insertAgentEvent(dbPath, {
			runId: 'ar1',
			seq: 2,
			kind: 'finish',
			payload: { ok: true, first: true },
		})
		const { report } = await run({ samples: [sampleInput()] })
		expect(report.samples.yesou.byStage.writing?.firstPassRate).toBe(1)
	})

	test('agent-only stages appear in byStage even without usage rows', async () => {
		// In the new pipeline a stage can have agent runs with no rows in the
		// legacy usage buckets; the stage must still be reported.
		const dbPath = createProjectDb({ agentTables: true })
		insertAgentRun(dbPath, { id: 'ar1', stage: 'review', chapterId: 'ch1' })
		insertAgentEvent(dbPath, {
			runId: 'ar1',
			seq: 1,
			kind: 'finish',
			payload: { ok: true, first: true },
		})
		const { report } = await run({ samples: [sampleInput()] })
		expect(report.samples.yesou.byStage.review?.firstPassRate).toBe(1)
	})

	test('sample total pools event counts across stages, not per-stage rates', async () => {
		// Writing: 1 first-pass out of 1 finish run (rate 1.0); review: 0 out
		// of 9 (rate 0). The sample total must pool counts — (1+0)/(1+9) = 0.1
		// — not average the two per-stage rates (1.0+0)/2 = 0.5, which would
		// weight the single writing run the same as the nine review runs
		// (spec finding F9).
		const dbPath = createProjectDb({ agentTables: true })
		insertAgentRun(dbPath, { id: 'ar1', stage: 'writing', chapterId: 'ch1' })
		insertAgentEvent(dbPath, {
			runId: 'ar1',
			seq: 1,
			kind: 'finish',
			payload: { ok: true, first: true },
		})
		for (let i = 0; i < 9; i++) {
			const runId = `ar-r${i}`
			insertAgentRun(dbPath, { id: runId, stage: 'review', chapterId: 'ch1' })
			insertAgentEvent(dbPath, {
				runId,
				seq: 1,
				kind: 'finish',
				payload: { ok: false, first: true },
			})
		}
		const { report } = await run({ samples: [sampleInput()] })
		const sample = report.samples.yesou
		expect(sample.byStage.writing?.firstPassRate).toBe(1)
		expect(sample.byStage.review?.firstPassRate).toBe(0)
		expect(sample.total.firstPassRate).toBeCloseTo(0.1)
		expect(report.total.firstPassRate).toBeCloseTo(0.1)
	})

	test('chapter total pools event counts across stages within the chapter', async () => {
		// Same shape as the sample-level case but asserted on the chapter
		// breakdown: verify rejection counts pool across writing (1 rejected
		// out of 2) and review (3 rejected out of 30) — pooled 4/32 = 0.125,
		// not the mean of 0.5 and 0.1.
		const dbPath = createProjectDb({ agentTables: true })
		insertAgentRun(dbPath, { id: 'ar1', stage: 'writing', chapterId: 'ch1' })
		insertAgentEvent(dbPath, {
			runId: 'ar1',
			seq: 1,
			kind: 'verify',
			payload: { accepted: 1, rejected: 1 },
		})
		insertAgentRun(dbPath, { id: 'ar2', stage: 'review', chapterId: 'ch1' })
		insertAgentEvent(dbPath, {
			runId: 'ar2',
			seq: 1,
			kind: 'verify',
			payload: { accepted: 27, rejected: 3 },
		})
		const { report } = await run({ samples: [sampleInput()] })
		const chapter = report.samples.yesou.byChapter.find(
			(entry) => entry.chapterId === 'ch1',
		)
		expect(chapter?.byStage.writing?.verifyRejectionRate).toBeCloseTo(0.5)
		expect(chapter?.byStage.review?.verifyRejectionRate).toBeCloseTo(0.1)
		expect(chapter?.total.verifyRejectionRate).toBeCloseTo(0.125)
	})

	test('repair and review-round means pool turn counts over pooled runs', async () => {
		// Writing: 2 repair turns over 1 run (mean 2); review: 1 repair turn
		// over 3 runs (mean 1/3). Sample-level mean must be 3 turns / 4 runs
		// = 0.75, not the mean of means (2 + 1/3) / 2 ≈ 1.17.
		// Runs without any event do not contribute to the mean denominator
		// (unchanged pre-existing semantics), so every review run gets a
		// finish event.
		const dbPath = createProjectDb({ agentTables: true })
		insertAgentRun(dbPath, { id: 'ar1', stage: 'writing', chapterId: 'ch1' })
		insertAgentEvent(dbPath, { runId: 'ar1', seq: 1, kind: 'repair' })
		insertAgentEvent(dbPath, { runId: 'ar1', seq: 2, kind: 'repair' })
		for (let i = 0; i < 3; i++) {
			const runId = `ar-r${i}`
			insertAgentRun(dbPath, { id: runId, stage: 'review', chapterId: 'ch1' })
			insertAgentEvent(dbPath, {
				runId,
				seq: 1,
				kind: 'finish',
				payload: { ok: true, first: true },
			})
		}
		insertAgentEvent(dbPath, { runId: 'ar-r0', seq: 2, kind: 'repair' })
		const { report } = await run({ samples: [sampleInput()] })
		const sample = report.samples.yesou
		expect(sample.byStage.writing?.repairTurnsMean).toBeCloseTo(2)
		expect(sample.byStage.review?.repairTurnsMean).toBeCloseTo(1 / 3)
		expect(sample.total.repairTurnsMean).toBeCloseTo(0.75)
	})

	test('buckets carry their raw rate counts for downstream merging', async () => {
		const dbPath = createProjectDb({ agentTables: true })
		insertAgentRun(dbPath, { id: 'ar1', stage: 'writing', chapterId: 'ch1' })
		insertAgentEvent(dbPath, {
			runId: 'ar1',
			seq: 1,
			kind: 'finish',
			payload: { ok: true, first: true },
		})
		const { report } = await run({ samples: [sampleInput()] })
		const writing = report.samples.yesou.byStage.writing
		expect(writing?.agentRateCounts).toMatchObject({
			firstPassRuns: 1,
			finishRuns: 1,
			runs: 1,
		})
	})

	test('corrupt agent_event payload propagates instead of vanishing', async () => {
		// A payload row that is not valid JSON means the database is corrupt;
		// dropping the row would silently skew every rate derived from it.
		const dbPath = createProjectDb({ agentTables: true })
		insertAgentRun(dbPath, { id: 'ar1', stage: 'writing', chapterId: 'ch1' })
		{
			using db = new DatabaseSync(dbPath)
			db.prepare(
				'INSERT INTO agent_event (run_id, seq, kind, payload_json, at) VALUES (?, ?, ?, ?, 0)',
			).run('ar1', 1, 'finish', '{not json')
		}
		await expect(run({ samples: [sampleInput()] })).rejects.toThrow(
			/not valid JSON/,
		)
	})
})

/* -------------------------------------------------------------- *
 * Artifacts
 * -------------------------------------------------------------- */

describe('artifact copying', () => {
	test('copies scripts, previews, bible and asset registry into the out dir', async () => {
		createProjectDb()
		const ref = `volumes/${volumeId}/works/${workId}/chapters/ch1`
		await writeProjectFiles({
			[`${ref}/chapter.json`]: JSON.stringify({
				formatVersion: 1,
				chapterId: 'ch1',
				title: '第一章',
				sceneIds: ['abcd1234'],
				paragraphIds: ['p0001'],
				cg: [],
			}),
			[`${ref}/abcd1234.nvs`]: 'scene 开场\nsource p0001\n\n: 你好。\n',
			'source/preview/ch1.json': JSON.stringify({ summary: 'test' }),
			'bible/characters/traveler.json': JSON.stringify({ entries: [] }),
			'glossary.json': JSON.stringify({ entries: [] }),
			'assets/asset-registry.json': JSON.stringify({ entries: [] }),
		})

		const { report } = await run({ samples: [sampleInput()] })
		const artifacts = report.samples.yesou.artifacts

		expect(artifacts.scripts.ch1).not.toBeNull()
		const scriptPath = artifacts.scripts.ch1
		expect(typeof scriptPath).toBe('string')
		if (typeof scriptPath === 'string') {
			const content = await readFile(join(outDir, scriptPath), 'utf8')
			expect(content).toContain('你好')
		}
		// ch2 has no files on disk → null
		expect(artifacts.scripts.ch2).toBeNull()

		expect(artifacts.previews.ch1).not.toBeNull()
		expect(artifacts.previews.ch2).toBeNull()

		expect(artifacts.bibleManifest).not.toBeNull()
		if (artifacts.bibleManifest !== null) {
			const manifest: unknown = JSON.parse(
				await readFile(join(outDir, artifacts.bibleManifest), 'utf8'),
			)
			expect(Array.isArray(manifest)).toBe(true)
			if (Array.isArray(manifest)) {
				expect(
					manifest.some((file) => String(file).includes('traveler.json')),
				).toBe(true)
				expect(
					manifest.some((file) => String(file).includes('glossary.json')),
				).toBe(true)
			}
		}

		expect(artifacts.assetManifest).not.toBeNull()
	})

	test('falls back to source/production/<chapterId>/draft.nvs when scene files are absent', async () => {
		createProjectDb()
		const ref = `volumes/${volumeId}/works/${workId}/chapters/ch1`
		await writeProjectFiles({
			[`${ref}/chapter.json`]: JSON.stringify({
				formatVersion: 1,
				chapterId: 'ch1',
				title: '第一章',
				sceneIds: [],
				paragraphIds: ['p0001'],
				cg: [],
			}),
			'source/production/ch1/draft.nvs':
				'scene 开场\nsource p0001\n\n: 草稿剧本。\n',
		})

		const { report } = await run({ samples: [sampleInput()] })
		const scriptPath = report.samples.yesou.artifacts.scripts.ch1
		expect(scriptPath).toBe('yesou/artifacts/scripts/ch1.nvs')
		expect(report.samples.yesou.artifacts.scripts.ch2).toBeNull()
		if (typeof scriptPath === 'string') {
			const loaded = await loadScript({ dir: outDir, report }, 'yesou', 'ch1')
			expect(loaded).toContain('草稿剧本')
		}
	})
})

/* -------------------------------------------------------------- *
 * Status derivation and report shape
 * -------------------------------------------------------------- */

describe('report shape', () => {
	test('failed stage yields partial status when chapters exist', async () => {
		createProjectDb()
		const sample = sampleInput({
			stageOutcomes: [
				{ stage: 'preview', status: 'ok', error: null },
				{ stage: 'synthesis', status: 'ok', error: null },
				{ stage: 'writing', status: 'ok', error: null },
				{ stage: 'review', status: 'failed', error: 'moderation' },
				{ stage: 'art', status: 'skipped', error: null },
			],
		})
		const { report } = await run({ samples: [sample] })
		expect(report.samples.yesou.status).toBe('partial')
	})

	test('failed import with no chapters yields failed status', async () => {
		createProjectDb()
		const sample = sampleInput({
			chapterIds: [],
			stageOutcomes: [
				{ stage: 'preview', status: 'failed', error: 'insufficient context' },
			],
		})
		const { report } = await run({ samples: [sample] })
		expect(report.samples.yesou.status).toBe('failed')
	})

	test('report.json is written with all envelope fields', async () => {
		createProjectDb()
		const { reportPath } = await run({ samples: [sampleInput()] })
		const raw: unknown = JSON.parse(await readFile(reportPath, 'utf8'))
		expect(raw).toMatchObject({
			formatVersion: 2,
			label: 'test',
			chaptersPerSample: 2,
			caps: { tokenCap: 15_000_000, imageCap: 30 },
			source: { commit: '4785e07', baseline: true },
		})
		if (raw !== null && typeof raw === 'object' && 'samples' in raw) {
			expect(Object.keys(raw.samples ?? {})).toEqual(['yesou'])
		}
	})

	test('aggregates across samples', async () => {
		const dbPath = createProjectDb()
		insertUsage(dbPath, {
			id: 'u1',
			at: 1000,
			purpose: 'preview',
			input: 100,
			output: 10,
		})
		// Both samples point at the same synthetic project; the aggregate
		// must sum the per-sample totals.
		const { report } = await run({
			samples: [sampleInput(), sampleInput({ sampleId: 'fusheng' })],
		})
		expect(report.total.inputTokens).toBe(200)
		expect(report.wallClockMs).toBe(120_000)
	})
})

/* -------------------------------------------------------------- *
 * Crashed samples
 * -------------------------------------------------------------- */

describe('crashed samples', () => {
	test('a crashed sample appears in the report with its error and zeroed metrics', async () => {
		createProjectDb()
		const { report } = await run({
			samples: [sampleInput()],
			crashed: [{ sampleId: 'botchan', error: 'watchdog timeout' }],
		})
		const crashed = report.samples.botchan
		expect(crashed.status).toBe('crashed')
		expect(crashed.error).toBe('watchdog timeout')
		expect(crashed.chapterIds).toEqual([])
		expect(crashed.byChapter).toEqual([])
		expect(crashed.total.inputTokens).toBe(0)
		expect(crashed.orchestration).toBeNull()
		expect(crashed.runWallClockMs).toBe(0)
		// The surviving sample is unaffected.
		expect(report.samples.yesou.status).toBe('ok')
		expect(report.samples.yesou.error).toBeNull()
	})

	test('the report on disk carries the crashed sample — a crash is never invisible', async () => {
		createProjectDb()
		const { reportPath } = await run({
			samples: [sampleInput()],
			crashed: [{ sampleId: 'fusheng', error: 'relay connection reset' }],
		})
		const raw = JSON.parse(await readFile(reportPath, 'utf8')) as EvalReport
		expect(raw.samples.fusheng?.status).toBe('crashed')
		expect(raw.samples.fusheng?.error).toBe('relay connection reset')
		expect(Object.keys(raw.samples).sort()).toEqual(['fusheng', 'yesou'])
	})
})

/* -------------------------------------------------------------- *
 * Orchestration metrics (P2-8)
 * -------------------------------------------------------------- */

describe('orchestration metrics', () => {
	test('reports null orchestration metrics on legacy databases without agent tables', async () => {
		createProjectDb({ agentTables: false })
		const { report } = await run({ samples: [sampleInput()] })
		expect(report.samples.yesou.orchestration).toBeNull()
		expect(report.orchestration).toBeNull()
	})

	test('computes run status rates, latency P50/P95, retries, duplicate scope runs, and cost per chapter', async () => {
		const dbPath = createProjectDb({ agentTables: true })
		insertUsage(dbPath, {
			id: 'u-priced',
			at: 1000,
			purpose: 'write',
			input: 1000,
			output: 200,
			costUsd: 0.4,
			priced: true,
		})
		{
			using db = new DatabaseSync(dbPath)
			const insertRun = db.prepare(
				`INSERT INTO agent_run (run_id, work_id, stage, scope_key, chapter_id, status, started_at, ended_at)
				 VALUES (?, ?, 'writing', ?, 'ch1', ?, ?, ?)`,
			)
			insertRun.run('r1', workId, 'write:ch1:s1', 'interrupted', 1000, 1200)
			insertRun.run('r2', workId, 'write:ch1:s1', 'ok', 2000, 2500)
			insertRun.run('r3', workId, 'write:ch1:s2', 'partial', 3000, 4000)
			insertRun.run('r4', workId, 'write:ch1:s3', 'escalated', 5000, 7000)
			db.prepare(
				`INSERT INTO agent_event (run_id, seq, kind, payload_json, at)
				 VALUES ('r2', 1, 'retry', '{"attempt":1}', 2100),
				        ('r3', 1, 'retry', '{"attempt":1}', 3100)`,
			).run()
		}

		const { report } = await run({ samples: [sampleInput()] })
		const orch = report.samples.yesou.orchestration
		expect(orch).toEqual({
			totalRuns: 4,
			okRuns: 1,
			partialRuns: 1,
			escalatedRuns: 1,
			interruptedRuns: 1,
			okRate: 0.25,
			partialRate: 0.25,
			retryEvents: 2,
			duplicateScopeRuns: 1,
			// Durations sorted: [200, 500, 1000, 2000] -> P50=500, P95=2000
			runLatencyP50Ms: 500,
			runLatencyP95Ms: 2000,
			runDurationsMs: [200, 500, 1000, 2000],
			// costUsd 0.4 across 2 chapters (ch1, ch2) -> 0.2 per chapter
			costPerChapterUsd: 0.2,
		})
		expect(report.orchestration).toEqual(orch)
	})

	test('pools raw run durations across samples for exact overall P50/P95', async () => {
		createProjectDb({ agentTables: true })
		const { report } = await run({ samples: [sampleInput()] })
		const base = report.samples.yesou
		const makeSample = (
			sampleId: string,
			durations: number[],
			p50: number,
			p95: number,
		): SampleMetrics => ({
			...base,
			sampleId,
			orchestration: {
				totalRuns: durations.length,
				okRuns: durations.length,
				partialRuns: 0,
				escalatedRuns: 0,
				interruptedRuns: 0,
				okRate: 1,
				partialRate: 0,
				retryEvents: 0,
				duplicateScopeRuns: 0,
				runLatencyP50Ms: p50,
				runLatencyP95Ms: p95,
				runDurationsMs: durations,
				costPerChapterUsd: null,
			},
		})

		// One large slow sample (10 runs @ 1000ms) + two tiny fast samples (1 run @ 100ms each)
		// Median of sample P50s would wrongly be 100; pooled P50 across all 12 runs is 1000.
		const mergedP50 = mergeOrchestrationMetrics([
			makeSample('large', Array(10).fill(1000), 1000, 1000),
			makeSample('tiny1', [100], 100, 100),
			makeSample('tiny2', [100], 100, 100),
		])
		expect(mergedP50?.runLatencyP50Ms).toBe(1000)
		expect(mergedP50?.runLatencyP95Ms).toBe(1000)

		// 1 outlier (5000ms) among 40 total runs (39 @ 100ms):
		// Max of sample P95s would wrongly be 5000; pooled P95 (38th of 40) is 100.
		const mergedP95 = mergeOrchestrationMetrics([
			makeSample('a', [...Array(19).fill(100), 5000], 100, 5000),
			makeSample('b', Array(20).fill(100), 100, 100),
		])
		expect(mergedP95?.runLatencyP50Ms).toBe(100)
		expect(mergedP95?.runLatencyP95Ms).toBe(100)
	})
})
