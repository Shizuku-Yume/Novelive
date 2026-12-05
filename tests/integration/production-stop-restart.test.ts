import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createConfigStore } from '../../packages/creator/src/config'
import type { EventEnvelope } from '../../packages/creator/src/contract'
import { importFileProject } from '../../packages/creator/src/import/wizard'
import { Project } from '../../packages/creator/src/project'
import { createProduction } from '../../packages/creator/src/project/production'
import { projectFiles, type Work } from '../../packages/format/src/model'
import { connection } from '../fixtures/cassettes/m1a-synthesis/fixture'
import {
	isDigestRequest,
	isPreviewSegmentRequest,
	kernelFinishTools,
	kernelRequestText,
	kernelSse,
} from '../fixtures/kernel-sse'
import { ScriptedWorker } from '../fixtures/scheduler/m1b/worker'
import { tempdir } from '../fixtures/tempdir'
import { createTestCipher } from '../fixtures/test-cipher'

/**
 * DEFECT-1 regression seam (polish2612 rework 01-C/01-D): a production run
 * stopped mid-preparation, closed, reopened and continued must never die on
 * `UNIQUE constraint failed: chapter.work_id, chapter.chapter_id` — the
 * dying leg's abort-oblivious continuation once committed chapter rows
 * underneath the relaunch, and the relaunch's plain INSERT then poisoned
 * the run forever. The same seam covers the liveness contract of the
 * explicit continue: when the restart's preparation is entirely
 * journal-reused, `production.continue` must resolve promptly instead of
 * waiting for a first *new* model unit that never comes.
 *
 * The seam mirrors m4-series-production: mocked production-worker, real
 * createProduction + Project.open, real sqlite, synthetic provider fetch.
 */

const workers = new Map<string, ScriptedWorker>()
const candidates = vi.fn<(workId: string) => void | Promise<void>>()
const approvedStyle = {
	id: 'style',
	status: 'confirmed' as const,
	description: 'Approved',
	references: [
		{ path: 'assets/style/main-visual.webp', description: 'Main visual' },
	],
}
const approveVisual = vi.fn(async () => approvedStyle)
vi.mock('../../packages/creator/src/project/production-worker', () => ({
	productionModels: async () => ({
		organizer: connection,
		director: connection,
		image: { concurrency: 1 },
	}),
	productionBible: async () => ({
		art: {
			style: { id: 'style', status: 'candidate', description: 'Candidate' },
			characters: [],
		},
	}),
	chapterWorker: (project: Project, _volumeId: string, work: Work) => ({
		art: (signal?: AbortSignal) => ({
			candidates: async (...args: unknown[]) => {
				const options = args[5] as
					| {
							begin?: (total: number) => void
							jobDone?: (id: string, failed: boolean) => void
					  }
					| undefined
				await candidates(work.workId)
				signal?.throwIfAborted()
				const jobs = ['one', 'two', 'three']
				options?.begin?.(jobs.length)
				const written: { id: string; cachePath: string }[] = []
				for (const id of jobs) {
					const cachePath = `candidates/style/${id}.webp`
					await project.writeFile(
						cachePath,
						new Uint8Array([1, id.length, id.charCodeAt(0)]),
					)
					written.push({ id, cachePath })
					options?.jobDone?.(id, false)
				}
				return {
					mainVisuals: written,
					characters: [],
					supplemental: [],
				}
			},
			confirmVisual: async () => approveVisual(),
		}),
		worker: workers.get(work.workId),
		setModels: () => {},
		setWork: () => {},
	}),
}))

/**
 * Reaching `confirm-visual` — or even the first candidate batch — is a whole
 * preparation leg: chapter previews, synthesis and screening must settle
 * before the gate or the paint batch can start. That cost is inherent and
 * exceeds vitest's 1s `waitFor` default at the tail when the rest of the
 * suite starves the event loop (see the same note in m4-series-production);
 * an unloaded run is well under it. The waits below therefore carry an
 * explicit budget in line with the other integration files; flakiness must
 * never come from the budget, only from a genuine stall — which a generous
 * timeout still fails loudly on.
 */
const PREPARATION_WAIT = { timeout: 15_000 }

let root: string
let hosts: ReturnType<typeof createProduction>[]
let requests: string[]
let events: EventEnvelope[]

beforeEach(async () => {
	root = await tempdir('novelive-stop-restart-')
	hosts = []
	requests = []
	events = []
	candidates.mockReset()
	approveVisual.mockClear()
})
afterEach(async () => {
	for (const host of hosts) await host.close()
	workers.clear()
	await rm(root, { recursive: true, force: true })
})

const synthetic: typeof fetch = async (input, init) => {
	const body = await new Request(input, init).json()
	const prompt = kernelRequestText(body)
	const tools = kernelFinishTools(body)
	requests.push(prompt)
	if (isPreviewSegmentRequest(body))
		return kernelSse('submit_preview', {
			summary: 'Arrival',
			characters: [],
			locations: [],
			timelineNotes: [],
			foreshadowingHints: [],
		})
	if (isDigestRequest(body))
		return kernelSse('submit_digest', { summary: 'Earlier digest' })
	if (tools.includes('submit_volume_arcs'))
		return kernelSse('submit_volume_arcs', {
			arcs: [
				{
					id: 'arrival_arc',
					title: 'Arrival',
					summary: 'Arrival',
					firstChapterId: 'ch0001',
					lastChapterId: 'ch0002',
				},
			],
			timeline: [],
			foreshadowing: [],
			glossary: [],
		})
	throw new Error(`Unexpected request tools: ${tools.join(',')}`)
}

function production() {
	const host = createProduction(
		join(root, 'profile'),
		createConfigStore(join(root, 'profile'), createTestCipher(), true),
		{ mode: 'record', directory: join(root, 'cassettes'), fetch: synthetic },
		(event) => events.push(event),
		() => {},
		{ tokens: 2_000_000, images: 50 },
	)
	hosts.push(host)
	return host
}

/** Single-volume two-chapter book: the smallest shape that still runs the
 * full preview → synthesis → candidates preparation chain. */
async function seed() {
	const sourcePath = join(root, 'book.txt')
	await writeFile(
		sourcePath,
		'第一卷 出发\n第一章 门\n她推开了门。\n第二章 路\n她走过山路。',
	)
	const imported = await importFileProject({
		sourcePath,
		folder: root,
		title: '纸船',
		references: [],
		encoding: 'utf-8',
	})
	if (imported.status !== 'ready') throw new Error('Expected ready')
	for (const id of imported.workIds) workers.set(id, new ScriptedWorker())
	return imported
}

async function chapterRows(projectDir: string, workId: string) {
	using project = await Project.open(projectDir)
	const rows = project.database
		.prepare(
			'SELECT chapter_id AS chapterId FROM chapter WHERE work_id = ? ORDER BY ord',
		)
		.all(workId) as { chapterId: unknown }[]
	return rows.map((row) => String(row.chapterId))
}

test('stop mid-preparation, close, reopen and continue never poisons the run with duplicate chapter rows', async () => {
	const book = await seed()
	const [workId] = book.workIds
	const host = production()
	await host.remember(workId, book.projectDir)
	const session = await host.get(workId)
	await session.start()
	// Stop while preparation is genuinely mid-flight: at least one provider
	// request is in the air, but the run has not reached the visual gate —
	// the exact shape that used to leave an abort-oblivious continuation
	// committing chapter rows after the relaunch.
	await vi.waitFor(() => expect(requests.length).toBeGreaterThan(0))
	const stopped = await session.stop()
	expect(stopped.preparationStopped).toBe(true)
	expect(session.snapshot().preparation).toMatchObject({
		status: 'stopped',
		stopReason: 'user',
	})
	// Close the whole service mid-unwind — the crash shape the cassette
	// author hit — then reopen a fresh service over the same project.
	await host.close()
	hosts.splice(hosts.indexOf(host), 1)
	const reopened = production()
	await reopened.remember(workId, book.projectDir)
	const session2 = await reopened.get(workId)
	// The explicit continue must resolve (never throw) and the run must
	// finish honestly: preparation done, the visual gate reached, and the
	// chapter rows exactly the work's chapters — no UNIQUE constraint
	// failure, no duplicated rows, no poisoned preparation state.
	await session2.continue()
	await vi.waitFor(
		() => expect(session2.snapshot().phase).toBe('confirm-visual'),
		PREPARATION_WAIT,
	)
	expect(session2.snapshot().preparation?.status).toBe('done')
	using project = await Project.open(book.projectDir)
	const work = await project.read(
		projectFiles.work(
			(await project.read(projectFiles.series)).volumeIds[0],
			workId,
		),
	)
	expect(await chapterRows(book.projectDir, workId)).toEqual(work.chapterIds)
	// The exact collision the cassette author hit, replayed deterministically
	// against the live seam: the stopped leg's abort-oblivious continuation
	// reaches queue.start after the relaunch already committed the same
	// chapters. The idempotent start must absorb the duplicate instead of
	// throwing UNIQUE constraint failed — the PRIMARY KEY can never poison
	// a run, no matter how the launcher races interleave.
	session2.queue.start(workId, work.chapterIds)
	expect(await chapterRows(book.projectDir, workId)).toEqual(work.chapterIds)
	expect(session2.snapshot().preparation?.status).toBe('done')
	// Confirming the gate unblocks production: the run is genuinely alive,
	// not parked on a poisoned queue.
	await session2.confirm({
		workId,
		mainVisualId: 'one',
		supplementalIds: [],
		characters: [],
	})
	const worker = workers.get(workId)
	if (!worker) throw new Error('Missing fixture worker')
	await vi.waitFor(() => expect(worker.count('write:ch0001')).toBe(1))
})

test('continue after stop+restart with fully journaled preparation resolves promptly', async () => {
	const book = await seed()
	const [workId] = book.workIds
	const host = production()
	await host.remember(workId, book.projectDir)
	const session = await host.get(workId)
	// Let the first preparation run nearly complete: every preview and
	// synthesis unit lands in the journal, then stop while the candidate
	// batch is still painting — the restart's preparation is then entirely
	// journal-reused, the exact shape that starved launchedUnderway. The
	// first batch holds inside the mock so the stop provably lands
	// mid-preparation instead of racing its completion.
	const painting = Promise.withResolvers<void>()
	candidates.mockImplementationOnce(() => painting.promise)
	await session.start()
	await vi.waitFor(
		() =>
			expect(candidates.mock.calls.some(([id]) => id === workId)).toBe(true),
		PREPARATION_WAIT,
	)
	const stopping = session.stop()
	// The stop aborts the preparation controller; the held batch observes
	// the abort through the session signal, so release it to let the
	// unwind proceed.
	painting.resolve()
	const stopped = await stopping
	expect(stopped.preparationStopped).toBe(true)
	await host.close()
	hosts.splice(hosts.indexOf(host), 1)
	const count = requests.length
	const reopened = production()
	await reopened.remember(workId, book.projectDir)
	const session2 = await reopened.get(workId)
	// Deterministic event ordering, not a wall-clock timeout: the continue
	// promise must settle before the relaunched preparation finishes
	// settling its journal-reused units — observed by racing the command
	// against the preparation reaching the confirm-visual gate. With the
	// liveness contract broken the command only unblocked at teardown;
	// with it fixed the command resolves first, and the gate arrives after.
	const order: string[] = []
	const continued = session2.continue().then(
		() => order.push('continue'),
		(error) => order.push(`error:${error?.code ?? error}`),
	)
	await vi.waitFor(
		() => expect(session2.snapshot().phase).toBe('confirm-visual'),
		PREPARATION_WAIT,
	)
	order.push('gate')
	await continued
	expect(order[0]).toBe('continue')
	expect(order).toEqual(['continue', 'gate'])
	expect(session2.snapshot().preparation?.status).toBe('done')
	expect(await chapterRows(book.projectDir, workId)).toEqual([
		'ch0001',
		'ch0002',
	])
	// The restart's preparation was fully journaled: not one new provider
	// request burned for preview or synthesis after the restart.
	expect(requests.length).toBe(count)
})
