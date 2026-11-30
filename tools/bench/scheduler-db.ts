/**
 * Scheduler + journal SQLite overhead benchmark (no models, no I/O besides
 * project.db). Usage: pnpm exec tsx tools/bench/scheduler-db.ts
 */
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentRunJournal } from '../../packages/creator/src/agent/journal'
import {
	openProjectDatabase,
	ProjectTasks,
} from '../../packages/creator/src/project/database'
import { ChapterScheduler } from '../../packages/creator/src/scheduler/chapter'
import type { ImageQueueItem } from '../../packages/format/src/model'
import { ScriptedWorker } from '../../tests/fixtures/scheduler/m1b/worker'

const rounds = Number(process.env.ROUNDS ?? 7)

function median(values: number[]) {
	const sorted = [...values].sort((a, b) => a - b)
	return sorted[Math.floor(sorted.length / 2)]
}

function freshDb() {
	const dir = mkdtempSync(join(tmpdir(), 'nl-bench-'))
	const db = openProjectDatabase(join(dir, 'project.db'), true)
	return {
		db,
		done() {
			db.close()
			rmSync(dir, { recursive: true, force: true })
		},
	}
}

/** Full production of a work through the real scheduler with an instant worker. */
async function production(chapters: number, imagesPerChapter: number) {
	const { db, done } = freshDb()
	const workId = randomUUID()
	new ProjectTasks(db).registerWork({ workId, title: 'bench' })
	const chapterIds = Array.from({ length: chapters }, (_, i) => `ch${i + 1}`)
	const manifests: Record<string, ImageQueueItem[]> = {}
	for (const id of chapterIds) {
		const base = `${id}/hero`
		manifests[id] = [
			{ assetId: base, kind: 'character' } as ImageQueueItem,
			...Array.from(
				{ length: imagesPerChapter - 1 },
				(_, i) =>
					({
						assetId: `${base}/v${i}`,
						kind: 'expression',
						baseAssetId: base,
					}) as ImageQueueItem,
			),
		]
	}
	const scheduler = new ChapterScheduler(db, new ScriptedWorker(manifests))
	const started = performance.now()
	scheduler.start(workId, chapterIds)
	scheduler.confirmVisual(workId)
	await scheduler.idle()
	scheduler.continue(workId)
	await scheduler.idle()
	const elapsed = performance.now() - started
	const snapshot = scheduler.snapshot(workId)
	if (snapshot.chapters.some((c) => c.status !== 'published'))
		throw new Error('production did not publish every chapter')
	scheduler.dispose()
	done()
	return elapsed
}

/** One agent run's journal traffic: reuse probe, start, N events, finalize. */
function journal(runs: number, eventsPerRun: number) {
	const { db, done } = freshDb()
	const workId = randomUUID()
	new ProjectTasks(db).registerWork({ workId, title: 'bench' })
	const journal = new AgentRunJournal(db)
	const started = performance.now()
	for (let r = 0; r < runs; r++) {
		const runId = randomUUID()
		const scope = { workId, stage: 'write', key: `write:ch${r}` } as const
		journal.reuse(workId, scope.key, 'hash')
		journal.recordRunning({
			runId,
			scope,
			prompt: { id: 'writer', version: 1 },
			role: 'main',
			model: 'm',
			api: 'a',
			inputHash: 'hash',
			workflowId: runId,
			startedAt: Date.now(),
		} as Parameters<AgentRunJournal['recordRunning']>[0])
		for (let e = 1; e <= eventsPerRun; e++)
			journal.recordEvent(runId, e, 'tool_result', {
				tool: 'read',
				durationMs: 1,
			})
		journal.finalize(runId, {
			status: 'ok',
			resultJson: '{}',
			endedAt: Date.now(),
		})
	}
	const elapsed = performance.now() - started
	done()
	return elapsed
}

const cases: [string, () => Promise<number> | number][] = [
	['production 20 ch × 6 img', () => production(20, 6)],
	['production 80 ch × 6 img', () => production(80, 6)],
	['journal 200 runs × 40 events', () => journal(200, 40)],
]
console.log(`| case | median ms (${rounds} rounds) |\n| --- | ---: |`)
for (const [name, run] of cases) {
	await run()
	const times: number[] = []
	for (let i = 0; i < rounds; i++) times.push(await run())
	console.log(`| ${name} | ${median(times).toFixed(1)} |`)
}
