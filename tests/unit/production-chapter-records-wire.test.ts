import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { CommandOutput } from '../../packages/creator/src/contract'
import { openProjectDatabase } from '../../packages/creator/src/project/database'
import {
	type CreatorRuntime,
	createCreatorRuntime,
} from '../../packages/creator/src/runtime'
import { model } from '../fixtures/cassettes/m2-chat/fixture'
import { ref, seed } from '../fixtures/project-schema/seed'
import { createTestCipher } from '../fixtures/test-cipher'

/**
 * IPC-09 wire-level regression: journal-backed chapter records must survive a
 * creator restart. The in-memory event buffer (`events.list`) evaporates when
 * the runtime dies; `agentTrace.chapterRecords` reads the persisted run
 * journal in project.db, so a brand-new runtime on the same data directory
 * still answers the write/review/stage history.
 */

let directory: string
let dataDir: string

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), 'novelive-records-wire-'))
	dataDir = join(directory, 'data')
	await mkdir(join(dataDir, 'projects'), { recursive: true })
	const projectDir = join(directory, 'project')
	await seed(projectDir)
	await writeFile(join(dataDir, 'projects', ref.workId), projectDir)
})
afterEach(async () => {
	await rm(directory, { recursive: true, force: true })
})

async function wireRuntime(): Promise<CreatorRuntime> {
	const runtime = createCreatorRuntime({
		dataDir,
		generation: 1,
		cipher: createTestCipher(),
		keychainAvailable: true,
		onEvent: () => {},
	})
	await runtime.config.update({
		models: { main: { ...model, inheritFast: false } },
	})
	return runtime
}

function seedJournalRun(row: {
	runId: string
	stage: string
	scopeKey: string
	status: 'ok' | 'partial' | 'escalated' | 'interrupted'
	reason?: string
	startedAt: number
	endedAt: number
}) {
	// Same insert shape the kernel writes (see agent/journal.ts), straight into
	// the project database the runtime serves — no model calls involved.
	using db = openProjectDatabase(
		join(directory, 'project', 'project.db'),
		false,
	)
	db.prepare(
		`INSERT INTO agent_run
			(run_id, work_id, stage, scope_key, chapter_id,
			 prompt_id, prompt_version, role, model, api, input_hash,
			 status, reason, started_at, ended_at)
			VALUES (?, ?, ?, ?, ?, 'prompt.test', 1, 'writer', 'faux', 'faux', 'hash',
				?, ?, ?, ?)`,
	).run(
		row.runId,
		ref.workId,
		row.stage,
		row.scopeKey,
		ref.chapterId,
		row.status,
		row.reason ?? null,
		row.startedAt,
		row.endedAt,
	)
}

test('agentTrace.chapterRecords survives a full creator restart on the same project db', async () => {
	const first = await wireRuntime()
	try {
		seedJournalRun({
			runId: 'r-write-before',
			stage: 'write',
			scopeKey: 'write:ch1:plan',
			status: 'ok',
			startedAt: 1_000,
			endedAt: 1_900,
		})
		seedJournalRun({
			runId: 'r-review-before',
			stage: 'review',
			scopeKey: 'review:fidelity:ch1:1',
			status: 'escalated',
			reason: '审稿校验耗尽',
			startedAt: 2_000,
			endedAt: 2_800,
		})
		// Sanity: the first runtime already answers the records.
		const before = (await first.registry.run(
			'agentTrace.chapterRecords',
			{ workId: ref.workId, chapterId: ref.chapterId },
			new AbortController().signal,
		)) as CommandOutput<'agentTrace.chapterRecords'>
		expect(before.records).toHaveLength(2)
	} finally {
		await first.shutdown()
	}

	// The restart: a brand-new runtime over the same data directory — the
	// in-memory event buffer is gone with the old process, the journal is not.
	const second = await wireRuntime()
	try {
		const after = (await second.registry.run(
			'agentTrace.chapterRecords',
			{ workId: ref.workId, chapterId: ref.chapterId },
			new AbortController().signal,
		)) as CommandOutput<'agentTrace.chapterRecords'>
		expect(after.records).toEqual([
			{
				step: 'write',
				status: 'done',
				runId: 'r-write-before',
				seq: 1_000,
				at: new Date(1_900).toISOString(),
			},
			{
				step: 'review',
				status: 'failed',
				detail: '审稿校验耗尽',
				runId: 'r-review-before',
				seq: 2_000,
				at: new Date(2_800).toISOString(),
			},
		])
		// The event buffer of the fresh runtime is empty for this work — proof
		// the records above come from the journal, not from replayed events.
		const events = (await second.registry.run(
			'events.list',
			{ scope: 'work', scopeId: ref.workId, afterSeq: 0 },
			new AbortController().signal,
		)) as CommandOutput<'events.list'>
		expect(events.events).toEqual([])
	} finally {
		await second.shutdown()
	}
})

test('agentTrace.chapterRecords rejects unknown works with not_found across the wire', async () => {
	const runtime = await wireRuntime()
	try {
		await expect(
			runtime.registry.run(
				'agentTrace.chapterRecords',
				// A UUID-shaped but unbound work id: passes input validation,
				// the binding lookup must answer not_found (not a crash).
				{
					workId: '00000000-0000-4000-8000-000000000000',
					chapterId: ref.chapterId,
				},
				new AbortController().signal,
			),
		).rejects.toMatchObject({ code: 'not_found' })
	} finally {
		await runtime.shutdown()
	}
})

test('agentTrace.chapterRecords returns schema-valid empty records before any run', async () => {
	const runtime = await wireRuntime()
	try {
		// Empty journal → empty records. The registry validates the output
		// against the contract schema itself; an invalid shape would throw
		// internal before the caller ever sees it.
		const result = (await runtime.registry.run(
			'agentTrace.chapterRecords',
			{ workId: ref.workId, chapterId: ref.chapterId },
			new AbortController().signal,
		)) as CommandOutput<'agentTrace.chapterRecords'>
		expect(result.records).toEqual([])
	} finally {
		await runtime.shutdown()
	}
})
