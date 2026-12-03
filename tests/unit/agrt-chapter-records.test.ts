import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { listChapterStepRecords } from '../../packages/creator/src/agent/trace.js'
import { openProjectDatabase } from '../../packages/creator/src/project/database.js'

/**
 * Seeds the journal tables the way the kernel writes them: INSERT with status
 * 'running', then UPDATE to the terminal status. Timestamps are hand-picked so
 * ordering and the derived ISO `at` can be asserted exactly.
 */
function insertRun(
	db: DatabaseSync,
	row: {
		runId: string
		stage: string
		scopeKey: string
		chapterId?: string
		assetId?: string
		reusedFromRunId?: string
		status: 'running' | 'ok' | 'partial' | 'escalated' | 'interrupted'
		reason?: string
		startedAt: number
		endedAt?: number
	},
) {
	db.prepare(
		`INSERT INTO agent_run
			(run_id, work_id, stage, scope_key, chapter_id, asset_id, reused_from_run_id,
			 prompt_id, prompt_version, role, model, api, input_hash,
			 status, reason, started_at, ended_at)
			VALUES (?, 'w1', ?, ?, ?, ?, ?, 'prompt.test', 1, 'writer', 'faux', 'faux', 'hash',
				?, ?, ?, ?)`,
	).run(
		row.runId,
		row.stage,
		row.scopeKey,
		row.chapterId ?? null,
		row.assetId ?? null,
		row.reusedFromRunId ?? null,
		row.status,
		row.reason ?? null,
		row.startedAt,
		row.endedAt ?? null,
	)
}

describe('listChapterStepRecords', () => {
	let directory: string
	let db: DatabaseSync | undefined
	const open = () => openProjectDatabase(join(directory, 'project.db'), true)
	const seed = (row: Parameters<typeof insertRun>[1]) => {
		if (!db) throw new Error('database closed')
		insertRun(db, row)
	}
	const recordsOf = (chapterId: string) => {
		if (!db) throw new Error('database closed')
		return listChapterStepRecords(db, { workId: 'w1', chapterId })
	}
	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), 'agrt-chapter-records-'))
		db = open()
	})
	afterEach(async () => {
		db?.close()
		db = undefined
		await rm(directory, { recursive: true, force: true })
	})

	it('rebuilds write/review/stage records per chapter from the journal', () => {
		seed({
			runId: 'r-write-1',
			stage: 'write',
			scopeKey: 'write:ch01:plan',
			chapterId: 'ch01',
			status: 'interrupted',
			startedAt: 1_000,
			endedAt: 1_500,
		})
		seed({
			runId: 'r-write-2',
			stage: 'write',
			scopeKey: 'write:ch01:plan',
			chapterId: 'ch01',
			status: 'ok',
			startedAt: 2_000,
			endedAt: 2_900,
		})
		seed({
			runId: 'r-review-1',
			stage: 'review',
			scopeKey: 'review:fidelity:ch01:1',
			chapterId: 'ch01',
			status: 'escalated',
			reason: '审稿校验耗尽',
			startedAt: 3_000,
			endedAt: 3_600,
		})
		seed({
			runId: 'r-stage-1',
			stage: 'stage',
			scopeKey: 'direct:ch01:scene:0',
			chapterId: 'ch01',
			status: 'running',
			startedAt: 4_000,
		})
		// Another chapter's runs and volume-level stages must not leak in.
		seed({
			runId: 'r-write-other',
			stage: 'write',
			scopeKey: 'write:ch02:plan',
			chapterId: 'ch02',
			status: 'ok',
			startedAt: 5_000,
			endedAt: 5_100,
		})
		// Cache-reuse bookkeeping rows are not real executions: the kernel writes
		// them when a rerun is served from the journal. The reused 'partial' one
		// would surface as a phantom failed record if not filtered.
		seed({
			runId: 'r-write-reuse',
			stage: 'write',
			scopeKey: 'write:ch01:plan',
			chapterId: 'ch01',
			reusedFromRunId: 'r-write-2',
			status: 'ok',
			startedAt: 2_500,
			endedAt: 2_500,
		})
		seed({
			runId: 'r-review-reuse',
			stage: 'review',
			scopeKey: 'review:fidelity:ch01:1',
			chapterId: 'ch01',
			reusedFromRunId: 'r-review-1',
			status: 'partial',
			reason: '复用部分结果',
			startedAt: 3_500,
			endedAt: 3_500,
		})
		seed({
			runId: 'r-preview',
			stage: 'preview',
			scopeKey: 'preview:ch01',
			chapterId: 'ch01',
			status: 'ok',
			startedAt: 500,
			endedAt: 800,
		})
		seed({
			runId: 'r-draw',
			stage: 'draw',
			scopeKey: 'painter:asset-1:1',
			assetId: 'asset-1',
			status: 'ok',
			startedAt: 6_000,
			endedAt: 6_100,
		})

		const records = recordsOf('ch01')
		expect(records).toEqual([
			{
				step: 'write',
				status: 'cancelled',
				seq: 1_000,
				at: new Date(1_500).toISOString(),
			},
			{
				step: 'write',
				status: 'done',
				seq: 2_000,
				at: new Date(2_900).toISOString(),
			},
			{
				step: 'review',
				status: 'failed',
				detail: '审稿校验耗尽',
				seq: 3_000,
				at: new Date(3_600).toISOString(),
			},
			{
				step: 'stage',
				status: 'running',
				seq: 4_000,
				at: new Date(4_000).toISOString(),
			},
		])
	})

	it('maps partial runs to failed without detail when no reason is stored', () => {
		seed({
			runId: 'r-partial',
			stage: 'write',
			scopeKey: 'write:ch01:plan',
			chapterId: 'ch01',
			status: 'partial',
			startedAt: 1_000,
			endedAt: 1_200,
		})
		const records = recordsOf('ch01')
		expect(records).toEqual([
			{
				step: 'write',
				status: 'failed',
				seq: 1_000,
				at: new Date(1_200).toISOString(),
			},
		])
		expect(records[0]).not.toHaveProperty('detail')
	})

	it('survives a simulated creator restart: records persist in project.db', () => {
		seed({
			runId: 'r-before-restart',
			stage: 'review',
			scopeKey: 'review:style:ch01:2',
			chapterId: 'ch01',
			status: 'ok',
			startedAt: 7_000,
			endedAt: 7_700,
		})
		// The simulated creator crash closes the database handle.
		db?.close()
		// Reopening the existing database uses create=false (migrations already
		// ran at creation); the records survive because the journal is persisted,
		// unlike the in-memory chapterRecords map.
		db = openProjectDatabase(join(directory, 'project.db'), false)
		expect(recordsOf('ch01')).toEqual([
			{
				step: 'review',
				status: 'done',
				seq: 7_000,
				at: new Date(7_700).toISOString(),
			},
		])
	})
})
