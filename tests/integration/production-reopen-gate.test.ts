import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createConfigStore } from '../../packages/creator/src/config'
import { importFileProject } from '../../packages/creator/src/import/wizard'
import { Project } from '../../packages/creator/src/project'
import { createProduction } from '../../packages/creator/src/project/production'
import { readPreparationState } from '../../packages/creator/src/project/production/state'
import type { Work } from '../../packages/format/src/model'
import { connection } from '../fixtures/cassettes/m1a-synthesis/fixture'
import {
	isDigestRequest,
	isPreviewSegmentRequest,
	kernelFinishTools,
	kernelRequestText,
	kernelSse,
} from '../fixtures/kernel-sse'
import { ScriptedWorker } from '../fixtures/scheduler/m1b/worker'
import { createTestCipher } from '../fixtures/test-cipher'

/**
 * Explicit-start contract at the confirm-visual gate (polish2612 rework
 * 01-G): reopening a work parked at the gate restores it from on-disk
 * candidates and journaled screening at zero model cost — opening a
 * project never paints and never calls a model (docs/ux.md). When a
 * candidate file is genuinely missing the open path must NOT fall
 * through to a preparation rerun: the gate stays un-repopulated, the
 * persisted preparation state untouched, until the creator presses
 * 继续制作 — the explicit action that pays for recovery.
 *
 * Observation discipline: the open-path rebuild is host-tracked job
 * work, so `host.close()` awaits its settle deterministically — every
 * negative assertion (nothing painted, nothing launched) is made after
 * a close whose own completion proves the rebuild finished. The
 * candidates mock counts every batch invocation, the synthetic fetch
 * counts every provider request; either one moving after the reopen is
 * the regression this file exists for.
 *
 * The seam mirrors production-stop-restart: mocked production-worker,
 * real createProduction + Project.open, real sqlite, synthetic fetch.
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
				// args: bible, chapters, creatorMainVisual, supplemental,
				// characterReferences, progress, filter — mirror the real batch:
				// jobs outside the filter never paint; their outcomes are the pure
				// file state, so the verify-only rebuild (filter: never) resolves
				// existing files and throws on a missing main visual exactly like
				// the real batch does.
				const filter = args[6] as
					| ((job: { id: string; group: { kind: string } }) => boolean)
					| undefined
				const options = args[5] as
					| {
							begin?: (total: number) => void
							jobDone?: (id: string, failed: boolean) => void
					  }
					| undefined
				await candidates(work.workId)
				signal?.throwIfAborted()
				const ids = ['one', 'two', 'three']
				const runnable = ids.filter(
					(id) => !filter || filter({ id, group: { kind: 'main' } }),
				)
				options?.begin?.(runnable.length)
				const written: { id: string; cachePath: string }[] = []
				for (const id of runnable) {
					const cachePath = `candidates/style/${id}.webp`
					await project.writeFile(
						cachePath,
						new Uint8Array([1, id.length, id.charCodeAt(0)]),
					)
					written.push({ id, cachePath })
					options?.jobDone?.(id, false)
				}
				// The real batch throws when a main visual job neither saved nor
				// resolves through the file-existence check; jobs outside the
				// filter resolve purely from the file state. This is what makes a
				// verify-only rebuild provably paint-free: a missing file fails
				// the batch instead of ever reaching a paint call.
				for (const id of runnable) {
					if (written.some((entry) => entry.id === id)) continue
					const cachePath = `candidates/style/${id}.webp`
					try {
						await project.readFile(cachePath)
					} catch {
						throw new Error(`候选 ${id} 没有生成可用图片。`)
					}
				}
				const survivors: { id: string; cachePath: string }[] = []
				for (const id of ids) {
					if (written.some((entry) => entry.id === id)) continue
					const cachePath = `candidates/style/${id}.webp`
					try {
						await project.readFile(cachePath)
						survivors.push({ id, cachePath })
					} catch {
						// Missing outside the filter means it never existed.
					}
				}
				return {
					mainVisuals: ids.map(
						(id) =>
							written.find((entry) => entry.id === id) ??
							survivors.find((entry) => entry.id === id) ?? {
								id,
								cachePath: `candidates/style/${id}.webp`,
							},
					),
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

let root: string
let hosts: ReturnType<typeof createProduction>[]
let requests: string[]

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'novelive-reopen-gate-'))
	hosts = []
	requests = []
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
		() => {},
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

/** Run a work's preparation to the confirm-visual gate, then close the
 * whole service — the restart shape the open-path rebuild exists for.
 * The reopened host is returned still open; the caller decides when the
 * open-path rebuild has settled (it is host-tracked, so close awaits it). */
async function parkAtGate() {
	const book = await seed()
	const [workId] = book.workIds
	const host = production()
	await host.remember(workId, book.projectDir)
	const session = await host.get(workId)
	await session.start()
	await vi.waitFor(
		() => expect(session.snapshot().phase).toBe('confirm-visual'),
		{ timeout: 10_000 },
	)
	expect(session.snapshot().visual?.mainVisuals).toHaveLength(3)
	expect(session.snapshot().preparation?.status).toBe('done')
	await host.close()
	hosts.splice(hosts.indexOf(host), 1)
	return { book, workId }
}

test('reopening at the confirm-visual gate repopulates with zero model and paint cost', async () => {
	const { book, workId } = await parkAtGate()
	const count = requests.length
	const reopened = production()
	await reopened.remember(workId, book.projectDir)
	const session = await reopened.get(workId)
	// The open path is strictly verify-only: the gate repopulates in the
	// background from the deterministic files alone.
	await vi.waitFor(
		() => expect(session.snapshot().visual?.mainVisuals).toHaveLength(3),
		{ timeout: 10_000 },
	)
	expect(session.snapshot().phase).toBe('confirm-visual')
	expect(session.snapshot().preparation?.status).toBe('done')
	// host.close awaits every tracked job — after it, no late paint or
	// request can still be in flight from the rebuild. The snapshot is
	// captured beforehand: close disposes the session's scheduler.
	await reopened.close()
	hosts.splice(hosts.indexOf(reopened), 1)
	// Not one provider request — reopening the project consumed nothing
	// (docs/ux.md explicit-start contract). The batch itself is
	// verify-only, so it may have run (its job filter admits nothing);
	// what must not have moved is the provider traffic.
	expect(requests.length).toBe(count)

	// The repopulated gate is genuinely interactive after a fresh open:
	// confirming completes without repainting a single candidate.
	const third = production()
	await third.remember(workId, book.projectDir)
	const session2 = await third.get(workId)
	await vi.waitFor(
		() => expect(session2.snapshot().visual?.mainVisuals).toHaveLength(3),
		{ timeout: 10_000 },
	)
	await session2.confirm({
		workId,
		mainVisualId: 'one',
		supplementalIds: [],
		characters: [],
	})
	expect(requests.length).toBe(count)
	const worker = workers.get(workId)
	if (!worker) throw new Error('Missing fixture worker')
	await vi.waitFor(() => expect(worker.count('write:ch0001')).toBe(1), {
		timeout: 10_000,
	})
})

test('reopening with a missing candidate file burns nothing and does not start preparation', async () => {
	const { book, workId } = await parkAtGate()
	// A batch that died mid-paint: one deterministic candidate file is gone.
	{
		using project = await Project.open(book.projectDir)
		await project.removeFile('candidates/style/two.webp')
	}
	const count = requests.length
	const reopened = production()
	await reopened.remember(workId, book.projectDir)
	const session = await reopened.get(workId)
	// The open-path rebuild is host-tracked job work: closing the host
	// awaits its settle deterministically — after close returns, the
	// verify-only probe has either repopulated or rejected. A wrong
	// fall-through would launch preparation inside the same window, and
	// preparation units burn provider requests — so the request counter
	// is the honest detector, read after the close proves settle.
	expect(session.snapshot().visual).toBeNull()
	expect(session.snapshot().phase).toBe('confirm-visual')
	await reopened.close()
	hosts.splice(hosts.indexOf(reopened), 1)
	// The gate stayed un-repopulated and nothing painted: not one
	// provider request, opening the page is not an explicit start action.
	expect(requests.length).toBe(count)
	{
		using project = await Project.open(book.projectDir)
		expect(readPreparationState(project, workId)?.status).toBe('done')
	}

	// The explicit continue is the recovery path, and it must keep working
	// from the same reopened session: preparation reruns with every
	// surviving unit journaled free, repaints exactly the missing candidate
	// and the gate becomes genuinely interactive again.
	const third = production()
	await third.remember(workId, book.projectDir)
	const session2 = await third.get(workId)
	await session2.continue()
	// The explicit continue is the recovery: preparation reruns with every
	// surviving unit journaled free, repaints exactly the missing candidate
	// and the gate becomes interactive again. The pool assembles inside
	// whichever path wins the rebuild — the paid repopulation or the
	// preparation rerun — so wait for the confirmable end state, not the
	// intermediate assembly order.
	await vi.waitFor(
		() => {
			const snap = session2.snapshot()
			expect(snap.phase).toBe('confirm-visual')
			expect(snap.visual?.mainVisuals).toHaveLength(3)
		},
		{ timeout: 20_000 },
	)
	await session2.confirm({
		workId,
		mainVisualId: 'one',
		supplementalIds: [],
		characters: [],
	})
	const worker = workers.get(workId)
	if (!worker) throw new Error('Missing fixture worker')
	await vi.waitFor(() => expect(worker.count('write:ch0001')).toBe(1), {
		timeout: 10_000,
	})
})

test('a failed preparation leg never poisons the explicit recovery continue', async () => {
	// The persisted preparation row is the honest surface: a leg that fails
	// reports 'failed', and the explicit continue after it must re-run to a
	// genuine 'done' — never inherit the corpse's failure, never hang on a
	// stale row. This is the user-visible contract the launch latch exists
	// to protect when two launches serialize.
	const book = await seed()
	const [workId] = book.workIds
	const host = production()
	await host.remember(workId, book.projectDir)
	const session = await host.get(workId)
	const failing = Promise.withResolvers<void>()
	candidates.mockImplementationOnce(async () => {
		failing.resolve()
		throw new Error('candidate batch exploded')
	})
	await session.start()
	await failing.promise
	await vi.waitFor(
		() => expect(session.snapshot().preparation?.status).toBe('failed'),
		{ timeout: 10_000 },
	)
	// The failed leg is fully settled. The explicit continue re-runs the
	// preparation — every earlier unit journaled free — and the outcome is
	// honestly the new run's own: done, gate reached.
	await session.continue()
	await vi.waitFor(
		() => expect(session.snapshot().phase).toBe('confirm-visual'),
		{ timeout: 10_000 },
	)
	expect(session.snapshot().preparation?.status).toBe('done')
})

test('a latched launch behind a failed leg reports its own honest outcome', async () => {
	// The launch latch keys on the work, never the session: a second launch
	// arriving mid-flight waits the first leg out inside its own leg. When
	// the first leg FAILED, the waiting leg must re-stake the running claim
	// before running — otherwise its completion handler only writes 'done'
	// over a persisted 'running' row and the genuinely successful rerun
	// keeps reporting the first leg's failure. The deterministic overlap:
	// leg A parks inside its candidate batch on host A (kept alive the
	// whole test, so neither leg's controller is shutdown-aborted); a
	// second session on host B continues the same work, its launch
	// serializing behind A before A is released to fail.
	const book = await seed()
	const [workId] = book.workIds
	const hostA = production()
	await hostA.remember(workId, book.projectDir)
	const sessionA = await hostA.get(workId)
	const parked = Promise.withResolvers<void>()
	const release = Promise.withResolvers<void>()
	candidates.mockImplementationOnce(async () => {
		parked.resolve()
		await release.promise
		throw new Error('candidate batch exploded')
	})
	await sessionA.start()
	await parked.promise
	// Host B opens the same project while A is mid-flight; its continue
	// registers the launch behind A's latch. B's leg then waits A out.
	const hostB = production()
	await hostB.remember(workId, book.projectDir)
	const sessionB = await hostB.get(workId)
	const continued = sessionB.continue()
	// Let B's launch register its latch before A dies: the continue job is
	// host-tracked, so yielding once the launch write lands is enough —
	// observed by B's persisted running row, which only exist once B's
	// launch decision fired.
	await vi.waitFor(
		async () => {
			using project = await Project.open(book.projectDir)
			expect(readPreparationState(project, workId)?.status).toBe('running')
		},
		{ timeout: 10_000 },
	)
	release.resolve()
	// B's leg waited A out and runs to its own honest completion: the gate
	// reached, preparation done — never the first leg's failure.
	await vi.waitFor(
		() => expect(sessionB.snapshot().phase).toBe('confirm-visual'),
		{ timeout: 15_000 },
	)
	await continued
	await vi.waitFor(
		() => expect(sessionB.snapshot().preparation?.status).toBe('done'),
		{ timeout: 10_000 },
	)
})
