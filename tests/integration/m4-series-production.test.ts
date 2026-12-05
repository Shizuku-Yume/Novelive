import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createConfigStore } from '../../packages/creator/src/config'
import type { EventEnvelope } from '../../packages/creator/src/contract'
import type { ProductionQueue } from '../../packages/creator/src/contract/queue'
import { importFileProject } from '../../packages/creator/src/import/wizard'
import { Project } from '../../packages/creator/src/project'
import { createProduction } from '../../packages/creator/src/project/production'
import { ChapterScheduler } from '../../packages/creator/src/scheduler/chapter'
import { projectFiles, type Work } from '../../packages/format/src/model'
import { connection } from '../fixtures/cassettes/m1a-synthesis/fixture'
import { picture } from '../fixtures/cassettes/m1b-art/fixture'
import { configuration } from '../fixtures/cassettes/m4-gate/fixture'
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
 * Explicit-start contract (D2): `production.get` only opens the inert
 * session — no preparation, no chapter production, no provider calls. Every
 * flow in this file therefore starts preparation through `session.start()`
 * (or `continue`, which shares the implementation) exactly where the old
 * auto-start behavior was expected, and the assertions keep their original
 * intent: preparation is shared per project, volume gates hold, visual
 * ownership is exclusive, crashes recover honestly.
 */

/** Work identities of inactive queue entries; unavailable bindings carry none. */
function inactiveWorkIds(queue: ProductionQueue) {
	return queue.inactive.flatMap((item) =>
		item.status === 'unavailable' ? [] : [item.link.workId],
	)
}

const workers = new Map<string, ScriptedWorker>()
const setModels = vi.fn()
const candidates =
	vi.fn<
		(
			workId: string,
			signal?: AbortSignal,
			project?: Project,
		) => void | Promise<void>
	>()
const approvedStyle = {
	id: 'style',
	status: 'confirmed' as const,
	description: 'Approved',
	references: [
		{ path: 'assets/style/main-visual.webp', description: 'Main visual' },
	],
}
const approveVisual = vi.fn(
	async (_project: Project, _volumeId: string, ..._choices: unknown[]) =>
		approvedStyle,
)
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
				const filter = args[6] as
					| ((job: { id: string; group: { kind: string } }) => boolean)
					| undefined
				await candidates(work.workId, signal, project)
				const generation = candidates.mock.calls.filter(
					([id]) => id === work.workId,
				).length
				const jobs = ['one', 'two', 'three'].filter(
					(id) => !filter || filter({ id, group: { kind: 'main' } }),
				)
				options?.begin?.(jobs.length)
				const written: { id: string; cachePath: string }[] = []
				for (const id of jobs) {
					// Content depends on the generation counter: a real repaint
					// always produces new bytes, so tests can tell a no-op redraw
					// apart from a fresh file.
					const cachePath = `candidates/style/${id}.webp`
					if (filter) await project.removeFile(cachePath).catch(() => {})
					await project.writeFile(
						cachePath,
						new Uint8Array([generation, id.length, id.charCodeAt(0)]),
					)
					written.push({ id, cachePath })
					options?.jobDone?.(id, false)
				}
				// Unfiltered assembly mirrors the real batch: candidates outside
				// the filter resolve through the file-existence check.
				const missing = ['one', 'two', 'three'].filter(
					(id) => !written.some((entry) => entry.id === id),
				)
				const survivors: { id: string; cachePath: string }[] = []
				for (const id of missing) {
					const cachePath = `candidates/style/${id}.webp`
					try {
						await project.readFile(cachePath)
						survivors.push({ id, cachePath })
					} catch {
						// Missing outside the filter means it never existed.
					}
				}
				return {
					mainVisuals: ['one', 'two', 'three'].map(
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
			confirmVisual: async (...choices: unknown[]) =>
				approveVisual(project, _volumeId, ...choices),
		}),
		worker: workers.get(work.workId),
		setModels: () => setModels(work.workId),
		setWork: () => {},
	}),
}))

let root: string
let hosts: ReturnType<typeof createProduction>[]
let requests: string[]
let arcsPrompts: string[]
let events: EventEnvelope[]
let hostBusy: Map<ReturnType<typeof createProduction>, boolean>
let laterEntered: ReturnType<typeof Promise.withResolvers<void>>
let laterRelease: ReturnType<typeof Promise.withResolvers<void>> | undefined

beforeEach(async () => {
	root = await tempdir('novelive-series-production-')
	hosts = []
	requests = []
	arcsPrompts = []
	events = []
	hostBusy = new Map()
	laterEntered = Promise.withResolvers<void>()
	laterRelease = undefined
	candidates.mockReset()
	setModels.mockClear()
	approveVisual.mockReset()
})
afterEach(async () => {
	laterRelease?.resolve()
	for (const worker of workers.values()) {
		worker.release('write:ch0001')
		worker.release('write:ch0003')
	}
	for (const host of hosts) await host.close()
	vi.unstubAllEnvs()
	workers.clear()
	await rm(root, { recursive: true, force: true })
})

const synthetic: typeof fetch = async (input, init) => {
	const body = await new Request(input, init).json()
	const prompt = kernelRequestText(body)
	const tools = kernelFinishTools(body)
	requests.push(prompt)
	if (isPreviewSegmentRequest(body)) {
		if (prompt.includes('后卷')) {
			laterEntered.resolve()
			await laterRelease?.promise
		}
		return kernelSse('submit_preview', {
			summary: 'Arrival',
			characters: [],
			locations: [],
			timelineNotes: [],
			foreshadowingHints: [],
		})
	}
	if (isDigestRequest(body))
		return kernelSse('submit_digest', { summary: 'Earlier digest' })
	if (tools.includes('submit_volume_arcs')) {
		arcsPrompts.push(prompt)
		const ids = prompt.includes('ch0005')
			? ['ch0005']
			: prompt.includes('ch0003')
				? ['ch0003', 'ch0004']
				: ['ch0001', 'ch0002']
		return kernelSse('submit_volume_arcs', {
			arcs: [
				{
					id: 'arrival_arc',
					title: 'Arrival',
					summary: 'Arrival',
					firstChapterId: ids[0],
					lastChapterId: ids[ids.length - 1],
				},
			],
			timeline: [],
			foreshadowing: [],
			glossary: [],
		})
	}
	throw new Error(`Unexpected request tools: ${tools.join(',')}`)
}
function production() {
	const host = createProduction(
		join(root, 'profile'),
		createConfigStore(join(root, 'profile'), createTestCipher(), true),
		{ mode: 'record', directory: join(root, 'cassettes'), fetch: synthetic },
		(event) => events.push(event),
		(value) => hostBusy.set(host, value),
		{ tokens: 2_000_000, images: 50 },
	)
	hosts.push(host)
	return host
}
async function seed(append = '') {
	const sourcePath = join(root, 'book.txt')
	await writeFile(
		sourcePath,
		`第一卷 出发\n第一章 门\n她推开了门。\n第二章 路\n她走过山路。\n第二卷 归来\n第三章 后卷\n后卷的风吹起。\n第四章 后卷\n后卷的灯亮了。${append}`,
	)
	const imported = await importFileProject({
		sourcePath,
		folder: root,
		title: '系列',
		references: [],
		encoding: 'utf-8',
	})
	if (imported.status !== 'ready') throw new Error('Expected ready')
	for (const id of imported.workIds) workers.set(id, new ScriptedWorker())
	return imported
}

/**
 * Reaching `confirm-visual` is a whole preparation leg: the volume's chapter
 * previews must settle inside the shared series pipeline before screening,
 * the candidate batch and the commit can run. That cost is inherent — the
 * per-work launch latch serializes overlapping legs behind the volume wait —
 * not a regression: measured end to end it is a ~0.7s median that exceeds
 * vitest's 1s `waitFor` default at the tail (p90 ≈ 0.9s, max ≈ 1.5s) exactly
 * when the rest of the suite starves the event loop, while an unloaded run
 * is well under it. The waits below therefore carry an explicit budget in
 * line with the other integration files (production-reopen-gate waits 15s
 * on the same transition); flakiness must never come from the budget, only
 * from a genuine stall — which a generous timeout still fails loudly on.
 */
const PREPARATION_WAIT = { timeout: 15_000 }

/** Inert open (D2): the session exists but nothing burns until start. */
async function open(host: ReturnType<typeof createProduction>, workId: string) {
	const session = await host.get(workId)
	expect(requests).toEqual([])
	return session
}

test('starting shares one preparation across works, gates the sequel behind the owner confirmation and reuses finished volumes after a restart', async () => {
	const book = await seed()
	expect(book.workIds).toHaveLength(2)
	const host = production()
	for (const id of book.workIds) await host.remember(id, book.projectDir)
	laterRelease = Promise.withResolvers<void>()
	const [a, b] = book.workIds
	const firstWorker = workers.get(a)
	const secondWorker = workers.get(b)
	if (!firstWorker || !secondWorker) throw new Error('Missing fixture worker')
	firstWorker.hold('write:ch0001')
	secondWorker.hold('write:ch0003')
	// Opening is inert for both works: no preparation, no provider traffic.
	const first = await open(host, a)
	const duplicate = await host.get(a)
	const later = await open(host, b)
	expect(duplicate).toBe(first)
	expect((await host.getQueue()).inactive).toEqual([])
	// The explicit start launches the shared series preparation; the sequel's
	// own start joins the same run instead of duplicating it.
	await first.start()
	await later.start()
	await laterEntered.promise
	// The sequel rides the same shared preparation: its persisted state is a
	// plain running row (volume gates are ordering inside the series run,
	// not the hard blocked state), and the queue shows it preparing.
	expect(later.snapshot().preparation).toMatchObject({ status: 'running' })
	expect((await host.getQueue()).inactive).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				link: expect.objectContaining({ workId: b }),
				status: 'preparing',
			}),
		]),
	)
	await vi.waitFor(
		() => expect(first.snapshot().phase).toBe('confirm-visual'),
		PREPARATION_WAIT,
	)
	expect(inactiveWorkIds(await host.getQueue())).toEqual(
		expect.arrayContaining([a]),
	)
	await first.confirm({
		workId: a,
		mainVisualId: 'one',
		supplementalIds: [],
		characters: [],
	})
	await vi.waitFor(async () =>
		expect((await host.getQueue()).active?.link.workId).toBe(a),
	)
	// The owner's confirmation released the sequel's volume gate: the shared
	// run is now inside the later volume's preview, still held by the test.
	expect(later.snapshot().preparation).toMatchObject({ status: 'running' })
	laterRelease.resolve()
	await vi.waitFor(() =>
		expect(later.snapshot().preparation?.status).toBe('done'),
	)
	// Inheriting the approved style, the sequel never opened its own visual
	// gate — no candidates burned for it and the form stays null.
	expect(later.snapshot().visual).toBeNull()
	expect(
		(await host.getQueue()).queued.map((item) => item.link.workId),
	).toEqual([b])
	firstWorker.release('write:ch0001')
	await vi.waitFor(async () =>
		expect((await host.getQueue()).active?.link.workId).toBe(b),
	)
	expect((await host.getQueue()).inactive).toMatchObject([
		{ link: { workId: a }, reason: 'confirm_first' },
	])
	await first.continue()
	expect(
		(await host.getQueue()).queued.map((item) => item.link.workId),
	).toEqual([a])
	expect(firstWorker.count('write:ch0002')).toBe(0)
	expect(secondWorker.aborted).toEqual([])
	secondWorker.release('write:ch0003')
	await vi.waitFor(async () =>
		expect(
			(await host.getQueue()).inactive.some(
				(item) =>
					item.status !== 'unavailable' &&
					item.link.workId === a &&
					item.status === 'done',
			),
		).toBe(true),
	)
	await later.continue()
	await vi.waitFor(async () =>
		expect(
			(await host.getQueue()).inactive.every((item) => item.status === 'done'),
		).toBe(true),
	)
	// One shared preparation: candidates ran exactly once, for the owner.
	expect(candidates.mock.calls.map(([id]) => id)).toEqual([a])
	expect(arcsPrompts).toHaveLength(2)
	expect(arcsPrompts[1]).toContain('Earlier digest')
	expect(
		events.some(
			(event) =>
				event.scope === 'app' && event.event.type === 'production.queue',
		),
	).toBe(true)
	await host.close()
	hosts.splice(hosts.indexOf(host), 1)
	const count = requests.length
	const restarted = production()
	await restarted.get(a)
	await restarted.get(b)
	await vi.waitFor(() => expect(hostBusy.get(restarted)).toBe(false))
	// Both works finished; a restart restores them without re-burning a
	// single provider call — the journal made every volume reusable.
	expect((await restarted.getQueue()).inactive).toHaveLength(2)
	expect(requests).toHaveLength(count)
})

test('starting the first work prepares each volume in its own work language', async () => {
	const book = await seed()
	using project = await Project.open(book.projectDir)
	const series = await project.read(projectFiles.series)
	const path = projectFiles.work(series.volumeIds[1], book.workIds[1])
	await project.write(path, { ...(await project.read(path)), language: 'ja' })
	const host = production()
	for (const id of book.workIds) await host.remember(id, book.projectDir)
	const session = await open(host, book.workIds[0])
	await session.start()
	await laterEntered.promise
	await vi.waitFor(() => expect(arcsPrompts).toHaveLength(2), PREPARATION_WAIT)
	// Kernel-era previews carry the work language inside the system-prompt
	// body of the submit_preview run ('write them in <language>'), not in a
	// 'Preview fiction in …' user prefix.
	const previews = requests.filter((prompt) => prompt.includes('write them in'))
	expect(
		previews.filter((prompt) => prompt.includes('write them in zh-CN')),
	).toHaveLength(2)
	expect(
		previews.filter((prompt) => prompt.includes('write them in ja')),
	).toHaveLength(2)
	expect(
		arcsPrompts.map((prompt) => /written in ([^.]+)/.exec(prompt)?.[1]),
	).toEqual(['zh-CN', 'ja'])
})

test.each([true, false])(
	'legacy approved artwork is inherited without replacing it (confirmation enabled: %s)',
	async (confirmWithReferences) => {
		const book = await seed()
		using project = await Project.open(book.projectDir)
		const series = await project.read(projectFiles.series)
		const laterVolume = series.volumeIds[1]
		const id = book.workIds[1]
		const workFile = projectFiles.work(laterVolume, id)
		const work = await project.read(workFile)
		await project.write(workFile, {
			...work,
			settings: { ...work.settings, confirmWithReferences },
		})
		const wizard = projectFiles.importReport
		const report = {
			...(await project.read(wizard)),
			references: ['source/reference.png'],
		}
		await project.write(wizard, report)
		await project.write(projectFiles.style({ level: 'series' }), {
			formatVersion: 1,
			entries: [
				{
					id: 'style',
					status: 'confirmed',
					description: 'Approved',
					references: [
						{
							path: 'assets/style/main-visual.webp',
							description: 'Main visual',
						},
					],
				},
			],
		})
		const artwork = new Uint8Array([1, 2, 3])
		await project.writeFile('assets/style/main-visual.webp', artwork)
		const worker = workers.get(id)
		if (!worker) throw new Error('Missing fixture worker')
		worker.hold('write:ch0003')
		const host = production()
		await host.remember(id, book.projectDir)
		const session = await open(host, id)
		expect(session.snapshot().visual).toBeNull()
		expect(worker.count('write:ch0003')).toBe(0)
		await session.start()
		await vi.waitFor(
			() => expect(worker.count('write:ch0003')).toBe(1),
			PREPARATION_WAIT,
		)
		// The approved legacy style is inherited as-is: no candidate batch, no
		// replacement confirmation, and the artwork file is byte-identical.
		expect(candidates.mock.calls.some(([workId]) => workId === id)).toBe(false)
		expect(approveVisual).not.toHaveBeenCalled()
		expect(await project.readFile('assets/style/main-visual.webp')).toEqual(
			Buffer.from(artwork),
		)
	},
)

test('reconnecting and resuming the first volume leaves an unstarted sequel unprepared after a crash', async () => {
	const book = await seed()
	const [a, b] = book.workIds
	const worker = workers.get(a)
	if (!worker) throw new Error('Missing fixture worker')
	worker.hold('write:ch0001')
	{
		using project = await Project.open(book.projectDir)
		for (const workId of book.workIds)
			project.database
				.prepare(
					'INSERT OR IGNORE INTO work (work_id, title, queue_pos, created_at) VALUES (?, ?, 0, 0)',
				)
				.run(workId, workId)
		await project.write(projectFiles.style({ level: 'series' }), {
			formatVersion: 1,
			entries: [approvedStyle],
		})
		const scheduler = new ChapterScheduler(project.database, worker)
		scheduler.start(a, ['ch0001'])
		scheduler.confirmVisual(a)
		await vi.waitFor(
			() => expect(worker.count('write:ch0001')).toBe(1),
			PREPARATION_WAIT,
		)
		scheduler.dispose()
		await scheduler.idle()
	}
	const host = production()
	for (const id of book.workIds) await host.remember(id, book.projectDir)
	const first = await host.get(a)
	expect(first.snapshot().status).toBe('stopped')
	const sequel = await host.get(b)
	// The sequel never started chapter production; before any preparation
	// start its chapter list is the import's chapters waiting (D5).
	expect(sequel.snapshot()).toMatchObject({ status: 'stopped' })
	expect(sequel.snapshot().preparation).toBeUndefined()
	expect(sequel.snapshot().chapters.map(({ chapterId }) => chapterId)).toEqual([
		'ch0003',
		'ch0004',
	])
	// Both crash-paused works are visible in the queue with the crash reason
	// before anyone touches them — the creator sees what the crash left.
	expect((await host.getQueue()).inactive).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				link: expect.objectContaining({ workId: a }),
				reason: 'crashed',
			}),
			expect.objectContaining({
				link: expect.objectContaining({ workId: b }),
				reason: 'crashed',
			}),
		]),
	)
	// Opening either work is inert: not one provider request happened.
	expect(requests).toEqual([])
	expect(workers.get(b)?.count('write:ch0003')).toBe(0)
	await first.continue()
	await vi.waitFor(
		() => expect(worker.count('write:ch0001')).toBe(2),
		PREPARATION_WAIT,
	)
	worker.release('write:ch0001')
	await vi.waitFor(() => expect(hostBusy.get(host)).toBe(false))
	// Resuming the first volume must not leak preparation into the sequel.
	expect(sequel.snapshot().preparation).toBeUndefined()
	expect(requests).toEqual([])
	await sequel.continue()
	await laterEntered.promise
	await vi.waitFor(
		() => expect(workers.get(b)?.count('write:ch0003')).toBe(1),
		PREPARATION_WAIT,
	)
})

test('cannot resume a later volume before a crash-paused predecessor has a digest', async () => {
	const book = await seed('\n第三卷 重逢\n第五章 重逢\n她们终于重逢。')
	const [a, b, c] = book.workIds
	{
		using project = await Project.open(book.projectDir)
		for (const workId of book.workIds)
			project.tasks.registerWork({ workId, title: workId })
		project.database
			.prepare("UPDATE work SET status = 'paused', pause_reason = 'crashed'")
			.run()
		await project.write(projectFiles.digest('v0001'), {
			formatVersion: 1,
			volumeId: 'v0001',
			summary: 'First volume digest',
		})
		await project.write(projectFiles.style({ level: 'series' }), {
			formatVersion: 1,
			entries: [approvedStyle],
		})
	}
	const host = production()
	for (const id of [a, b, c]) await host.remember(id, book.projectDir)
	const third = await host.get(c)
	expect(requests).toEqual([])
	await third.continue()
	// Volume 2 is crash-paused without a digest, so volume 3's preparation
	// parks behind it — blocked, carrying the owner work to open, burning
	// nothing.
	await vi.waitFor(() =>
		expect(third.snapshot().preparation).toMatchObject({
			status: 'blocked',
			blocked: { kind: 'earlier-volume', workId: b, volumeId: 'v0002' },
		}),
	)
	expect(requests).toEqual([])
	expect(third.snapshot().status).toBe('stopped')
	expect(third.snapshot().chapters.map(({ chapterId }) => chapterId)).toEqual([
		'ch0005',
	])
	await (await host.get(b)).continue()
	// Once the predecessor's preparation resumed, the blocked volume
	// continues into production with every earlier digest in context.
	await third.continue()
	await vi.waitFor(
		() => expect(workers.get(c)?.count('write:ch0005')).toBe(1),
		PREPARATION_WAIT,
	)
	const thirdArcs = arcsPrompts.find((prompt) => prompt.includes('ch0005'))
	expect(thirdArcs).toContain('Earlier volume digests')
	expect(thirdArcs).toContain('First volume digest')
	expect(thirdArcs).toContain('Earlier digest')
})

test('skipping visual confirmation selects all imported references in order', async () => {
	const book = await seed()
	using project = await Project.open(book.projectDir)
	const [workId] = book.workIds
	const {
		volumeIds: [volumeId],
	} = await project.read(projectFiles.series)
	const file = projectFiles.work(volumeId, workId)
	const work = await project.read(file)
	await project.write(file, {
		...work,
		settings: { ...work.settings, confirmWithReferences: false },
	})
	const references = [
		'source/first.png',
		'source/second.png',
		'source/third.png',
	]
	const report = {
		...(await project.read(projectFiles.importReport)),
		references,
	}
	await project.write(projectFiles.importReport, report)
	const host = production()
	await host.remember(workId, book.projectDir)
	const session = await open(host, workId)
	expect(approveVisual).not.toHaveBeenCalled()
	await session.start()
	await vi.waitFor(
		() => expect(approveVisual).toHaveBeenCalled(),
		PREPARATION_WAIT,
	)
	expect(approveVisual).toHaveBeenCalledWith(
		expect.any(Project),
		volumeId,
		expect.anything(),
		{
			mainVisuals: [{ id: 'reference-1', cachePath: references[0] }],
			supplemental: references.slice(1).map((cachePath, index) => ({
				id: `reference-${index + 2}`,
				cachePath,
			})),
			characters: [],
		},
		{
			mainVisualId: 'reference-1',
			supplementalIds: ['reference-2', 'reference-3'],
			characters: [],
		},
	)
})

test('a sequel cannot open a visual gate before the first volume and inherits the approved style after restart', async () => {
	const book = await seed()
	const host = production()
	for (const id of book.workIds) await host.remember(id, book.projectDir)
	const first = await open(host, book.workIds[0])
	const later = await open(host, book.workIds[1])
	expect(candidates).not.toHaveBeenCalled()
	await first.start()
	await later.start()
	await laterEntered.promise
	// The sequel rides the same shared preparation run; volume gates are
	// ordering inside that run, so its persisted state stays a plain running
	// row while the owner reaches the visual gate alone.
	expect(later.snapshot().preparation).toMatchObject({ status: 'running' })
	await vi.waitFor(
		() => expect(first.snapshot().phase).toBe('confirm-visual'),
		PREPARATION_WAIT,
	)
	expect(candidates.mock.calls.map(([id]) => id)).toEqual([book.workIds[0]])
	expect(inactiveWorkIds(await host.getQueue())).toEqual(
		expect.arrayContaining([book.workIds[0]]),
	)
	await first.confirm({
		workId: book.workIds[0],
		mainVisualId: 'one',
		supplementalIds: [],
		characters: [],
	})
	await vi.waitFor(() =>
		expect(later.snapshot().preparation?.status).toBe('done'),
	)
	// Inheritance: the sequel never shows a visual form and never burns a
	// candidate batch of its own.
	expect(later.snapshot().visual).toBeNull()
	expect(approveVisual).toHaveBeenCalledTimes(1)
	await host.close()
	hosts.splice(hosts.indexOf(host), 1)
	const restarted = production()
	expect((await restarted.get(book.workIds[0])).snapshot().visual).toBeNull()
	expect((await restarted.get(book.workIds[1])).snapshot().visual).toBeNull()
	expect(candidates).toHaveBeenCalledTimes(1)
})

test('stale or inherited visual forms are rejected rather than silently accepting unsaved choices', async () => {
	const book = await seed()
	const host = production()
	for (const id of book.workIds) await host.remember(id, book.projectDir)
	const first = await open(host, book.workIds[0])
	const input = {
		workId: book.workIds[0],
		mainVisualId: 'one',
		supplementalIds: [],
		characters: [],
	}
	await expect(first.confirm(input)).rejects.toMatchObject({
		code: 'invalid_config',
	})
	await first.start()
	await vi.waitFor(
		() => expect(first.snapshot().phase).toBe('confirm-visual'),
		PREPARATION_WAIT,
	)
	await first.confirm(input)
	await expect(first.confirm(input)).rejects.toMatchObject({
		code: 'invalid_config',
	})
	const later = await host.get(book.workIds[1])
	await expect(
		later.confirm({ ...input, workId: book.workIds[1] }),
	).rejects.toMatchObject({ code: 'invalid_config' })
	expect(approveVisual).toHaveBeenCalledTimes(1)
	expect(candidates.mock.calls.map(([id]) => id)).toEqual([book.workIds[0]])
})

test('stopping the owner leaves the sequel-consuming shared run alive, and continuing reattaches without duplicating work', async () => {
	const book = await seed()
	const host = production()
	for (const id of book.workIds) await host.remember(id, book.projectDir)
	laterRelease = Promise.withResolvers<void>()
	const [ownerId, sequelId] = book.workIds
	const owner = await open(host, ownerId)
	const sequel = await open(host, sequelId)
	// Both works ride one shared series preparation: the sequel's start joins
	// the owner's run instead of duplicating it.
	await sequel.start()
	await owner.start()
	await vi.waitFor(() => expect(requests.length).toBeGreaterThan(0))
	expect(sequel.snapshot().preparation).toMatchObject({ status: 'running' })
	// The owner's stop detaches only the owner: the sequel still consumes the
	// shared run, so preparation survives underneath it.
	const stopped = await owner.stop()
	expect(stopped.preparationStopped).toBe(true)
	expect(owner.snapshot().preparation).toMatchObject({
		status: 'stopped',
		stopReason: 'user',
	})
	expect(sequel.snapshot().preparation).toMatchObject({ status: 'running' })
	// Continuing the owner reattaches to the same shared run — the journal
	// and the shared synthesis mean no work is duplicated.
	await owner.continue()
	await vi.waitFor(
		() => expect(owner.snapshot().phase).toBe('confirm-visual'),
		PREPARATION_WAIT,
	)
	await owner.confirm({
		workId: ownerId,
		mainVisualId: 'one',
		supplementalIds: [],
		characters: [],
	})
	await laterEntered.promise
	laterRelease.resolve()
	await vi.waitFor(() =>
		expect(sequel.snapshot().preparation?.status).toBe('done'),
	)
	expect(sequel.snapshot().visual).toBeNull()
	// One candidate batch for the whole series, one arcs run per volume:
	// nothing the stopped owner had already finished ran twice.
	expect(candidates.mock.calls.map(([id]) => id)).toEqual([ownerId])
	expect(arcsPrompts).toHaveLength(2)
})

test('closing mid-preparation aborts the in-flight provider call and waits for its cleanup before closing the database', async () => {
	const book = await seed()
	const host = production()
	const [first] = book.workIds
	await host.remember(first, book.projectDir)
	await open(host, first)
	// Start preparation on a fetch that never settles until the test
	// releases it: closing must abort the in-flight request, not abandon it.
	const entered = Promise.withResolvers<void>()
	const release = Promise.withResolvers<void>()
	const aborted = Promise.withResolvers<void>()
	const hanging: typeof fetch = async (input, init) => {
		const request = new Request(input, init)
		request.signal.addEventListener('abort', () => aborted.resolve(), {
			once: true,
		})
		entered.resolve()
		await release.promise
		request.signal.throwIfAborted()
		return synthetic(input, init)
	}
	const hangingHost = createProduction(
		join(root, 'profile-hanging'),
		createConfigStore(join(root, 'profile-hanging'), createTestCipher(), true),
		{ mode: 'record', directory: join(root, 'cassettes'), fetch: hanging },
		(event) => events.push(event),
		() => {},
		{ tokens: 2_000_000, images: 50 },
	)
	hosts.push(hangingHost)
	await hangingHost.remember(first, book.projectDir)
	const hangingSession = await hangingHost.get(first)
	await hangingSession.start()
	await entered.promise
	const closed = vi.fn()
	const closing = hangingHost.close().then(closed)
	hosts.splice(hosts.indexOf(hangingHost), 1)
	try {
		await aborted.promise
		// The abort reached the provider call, but close still waits for the
		// preparation run to unwind before releasing the project database.
		expect(closed).not.toHaveBeenCalled()
	} finally {
		release.resolve()
	}
	await closing
	expect(closed).toHaveBeenCalled()
	// Graceful close is not a failure: the persisted row is never a
	// misleading `failed` — the run was interrupted mid-flight, and startup
	// recovery is what presents the honest stopped/crashed state next launch.
	using project = await Project.open(book.projectDir)
	const row = project.database
		.prepare(
			'SELECT status, stop_reason AS stopReason FROM preparation_state WHERE work_id = ?',
		)
		.get(first) as { status: string; stopReason: string | null } | undefined
	expect(row?.status).not.toBe('failed')
	expect(row?.stopReason).not.toBe('user')
	// A fresh service over the same project recovers the interrupted row as
	// stopped/crashed and burns nothing until the creator continues.
	const restarted = production()
	await restarted.remember(first, book.projectDir)
	const recovered = await restarted.get(first)
	expect(recovered.snapshot().preparation).toMatchObject({
		status: 'stopped',
		stopReason: 'crashed',
	})
})

test('first-volume candidate failure persists the failure and either work can restart the gate', async () => {
	const book = await seed()
	const [first, later] = book.workIds
	const host = production()
	for (const id of book.workIds) await host.remember(id, book.projectDir)
	const owner = await open(host, first)
	const sequel = await open(host, later)
	const failure = new Error('first visual generation failed')
	candidates.mockImplementationOnce(async () => {
		throw failure
	})
	await owner.start()
	// The candidate batch failure surfaces as a persisted preparation
	// failure on the owner — failed stage candidates, error carried.
	await vi.waitFor(
		() =>
			expect(owner.snapshot().preparation).toMatchObject({
				status: 'failed',
				failedStage: 'candidates',
			}),
		PREPARATION_WAIT,
	)
	expect(owner.snapshot().preparation?.error).toBeDefined()
	// The sequel starts only after the failure already persists: it rides
	// the finished shared run into the owner's corpse — its own gate is the
	// owner's confirmation, so it cannot burn anything either.
	await sequel.start()
	expect(candidates.mock.calls.map(([id]) => id)).toEqual([first])
	expect(sequel.snapshot().preparation?.status).not.toBe('failed')
	// The sequel cannot burn anything while blocked behind the failed owner.
	await sequel.continue()
	expect(candidates).toHaveBeenCalledTimes(1)
	// The owner retries: the continuation reruns the candidate batch (the
	// journal keeps every valid unit free) and the gate opens.
	await owner.continue()
	await vi.waitFor(
		() => expect(owner.snapshot().phase).toBe('confirm-visual'),
		PREPARATION_WAIT,
	)
	expect(candidates.mock.calls.map(([id]) => id)).toEqual([first, first])
	await owner.confirm({
		workId: first,
		mainVisualId: 'one',
		supplementalIds: [],
		characters: [],
	})
	await vi.waitFor(() =>
		expect(sequel.snapshot().preparation?.status).toBe('done'),
	)
	expect(sequel.snapshot().visual).toBeNull()
})

test('refreshing saved settings does not wait for a sequel to finish visual admission', async () => {
	const book = await seed()
	const host = production()
	const [first, later] = book.workIds
	for (const id of book.workIds) await host.remember(id, book.projectDir)
	laterRelease = Promise.withResolvers<void>()
	const owner = await open(host, first)
	const sequel = await open(host, later)
	await sequel.start()
	await owner.start()
	await vi.waitFor(
		() => expect(owner.snapshot().phase).toBe('confirm-visual'),
		PREPARATION_WAIT,
	)
	// The sequel rides the owner's shared run — still live while the test
	// holds the later preview — so it never needs its own candidate batch.
	expect(sequel.snapshot().preparation?.status).not.toBe('failed')
	const config = createConfigStore(
		join(root, 'profile'),
		createTestCipher(),
		true,
	)
	await config.update(configuration)
	setModels.mockClear()
	const refreshed = vi.fn()
	const refresh = host.refreshSettings().then(refreshed)
	try {
		await vi.waitFor(() => expect(refreshed).toHaveBeenCalledOnce())
		// Settings refresh reaches the open sessions immediately; the sequel
		// waiting on the owner's shared run cannot hold it up.
		expect(sequel.snapshot().preparation?.status).not.toBe('failed')
		// The contract is per-session, never cross-session ordered: each
		// session applies the refreshed models to its own worker exactly
		// once. The fan-out (host.refreshSettings) runs the sessions'
		// independent asynchronous settings resolutions concurrently — their
		// completion order is scheduling-dependent by design, and no product
		// channel may order one work's worker behind another's, so ordering
		// must not be asserted here. Set-equality per session is exactly the
		// contract: both applications land, neither is duplicated, and the
		// sequel's application arrived even though its visual admission is
		// still parked behind the owner's confirmation (refreshSettings
		// already resolved above while the admission only unblocks in the
		// finally below).
		expect(setModels.mock.calls.flat().sort()).toEqual([first, later].sort())
		expect(setModels.mock.calls).toHaveLength(2)
		for (const call of setModels.mock.calls) expect(call).toHaveLength(1)
	} finally {
		await owner.confirm({
			workId: first,
			mainVisualId: 'one',
			supplementalIds: [],
			characters: [],
		})
		await refresh
	}
})

test('the sequel painter sends only the approved key visual, not a cached candidate', async () => {
	const book = await seed()
	const host = production()
	const [first, later] = book.workIds
	for (const id of book.workIds) await host.remember(id, book.projectDir)
	const owner = await open(host, first)
	await owner.start()
	await vi.waitFor(
		() => expect(owner.snapshot().phase).toBe('confirm-visual'),
		PREPARATION_WAIT,
	)
	const keyVisual = await sharp({
		create: { width: 32, height: 24, channels: 3, background: '#ad592f' },
	})
		.webp()
		.toBuffer()
	approveVisual.mockImplementationOnce(async (project) => {
		await project.writeFile(approvedStyle.references[0].path, keyVisual)
		return approvedStyle
	})
	await owner.confirm({
		workId: first,
		mainVisualId: 'one',
		supplementalIds: [],
		characters: [],
	})
	const { project } = await host.get(later)
	const volumeId = 'v0002'
	const work = await project.read(projectFiles.work(volumeId, later))
	const { chapterWorker, productionModels } = await vi.importActual<
		typeof import('../../packages/creator/src/project/production-worker')
	>('../../packages/creator/src/project/production-worker')
	const config = createConfigStore(
		join(root, 'profile'),
		createTestCipher(),
		true,
	)
	await config.update(configuration)
	const references: Buffer[][] = []
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init)
		const url = new URL(request.url)
		expect(url.origin).toBe('https://relay.invalid')
		if (url.pathname.includes('/images/')) {
			const form = await request.formData()
			references.push(
				await Promise.all(
					form.getAll('image[]').map(async (image) => {
						if (typeof image === 'string')
							throw new Error('Expected painter image input')
						return Buffer.from(await image.arrayBuffer())
					}),
				),
			)
			const [width, height] = String(form.get('size')).split('x').map(Number)
			return Response.json({
				data: [
					{
						b64_json: (await picture(width, height, false)).toString('base64'),
					},
				],
			})
		}
		const body = await request.json()
		const { model } = body
		// Kernel-era painter slots and visual audit answer through tool calls.
		if (model === configuration.models.main.model)
			return kernelSse('submit_image_slots', {
				subject: 'A riverbank.',
				pose: 'empty',
				camera: 'wide',
				lighting: 'daylight',
				mood: 'calm',
			})
		expect(model).toBe(configuration.models.visual.model)
		return kernelSse('submit_visual_audit', {
			identity: 1,
			anchors: 1,
			description: 1,
			style: 1,
			artifacts: 1,
			styleItems: {
				lineWeight: { pass: true, reason: '线条粗细与参考一致。' },
				skin: { pass: true, reason: '肤色与参考一致。' },
				shadowDepth: { pass: true, reason: '暗部深浅与参考一致。' },
				fragmentTexture: { pass: true, reason: '没有参考之外的碎纹理。' },
			},
			failedChecks: [],
			feedback: '',
		})
	}
	const { art, worker } = chapterWorker(
		project,
		volumeId,
		work,
		await productionModels(config),
		{ mode: 'record', directory: join(root, 'sequel-art'), fetch },
	)
	const candidate = {
		id: 'style',
		status: 'candidate' as const,
		description: 'Unapproved draft',
	}
	await project.write(projectFiles.style({ level: 'volume', volumeId }), {
		formatVersion: 1,
		entries: [candidate],
	})
	const [job] = await art().register(
		[{ id: 'sequel-room/day', kind: 'location', description: 'A riverbank' }],
		{ style: candidate, characters: [], locations: [] },
	)
	await project.writeFile(
		`source/production/art/${job.assetId}.json`,
		JSON.stringify({ job }),
	)
	const result = await worker.draw(
		{ assetId: job.assetId, kind: 'base' },
		{
			workId: later,
			desensitized: false,
			signal: new AbortController().signal,
		},
	)
	expect(result.status).toBe('drawn')
	expect(references).toEqual([[await sharp(keyVisual).png().toBuffer()]])
	expect(candidates.mock.calls.map(([id]) => id)).toEqual([first])
})

test('empty queue and failed preparation reject cleanly and can retry without duplicate sessions', async () => {
	const host = production()
	expect(await host.getQueue()).toEqual({
		active: null,
		queued: [],
		inactive: [],
	})
	await expect(host.get('missing')).rejects.toMatchObject({ code: 'not_found' })
	const book = await seed()
	await host.remember(book.workId, book.projectDir)
	using project = await Project.open(book.projectDir)
	const path = projectFiles.chapterText('ch0001')
	const body = await project.readFile(path)
	await rm(join(project.root, path))
	// Opening is inert even for a damaged project — the corruption surfaces
	// when the creator explicitly starts preparation, not on page open.
	const session = await host.get(book.workId)
	expect(requests).toEqual([])
	await session.start()
	await vi.waitFor(() =>
		expect(session.snapshot().preparation).toMatchObject({
			status: 'failed',
		}),
	)
	expect(session.snapshot().preparation?.error?.message ?? '').not.toBe('')
	await project.writeFile(path, body)
	// Retrying after the fix reuses the same session and reaches the visual
	// gate — no duplicate session, no duplicate preparation.
	await session.continue()
	await vi.waitFor(
		() => expect(session.snapshot().phase).toBe('confirm-visual'),
		PREPARATION_WAIT,
	)
	expect(await host.get(book.workId)).toBe(session)
})

test('preparation stop and continue cycle persists honest states through the wire surface', async () => {
	const book = await seed()
	const host = production()
	const [first] = book.workIds
	await host.remember(first, book.projectDir)
	const session = await open(host, first)
	// D2: nothing starts by itself.
	expect(session.snapshot().preparation).toBeUndefined()
	expect((await host.getQueue()).inactive).toEqual([])
	await session.start()
	await vi.waitFor(() => expect(requests.length).toBeGreaterThan(0))
	expect(session.snapshot().preparation).toMatchObject({ status: 'running' })
	// D4: a preparing work is visible in the queue with live counters.
	const preparing = (await host.getQueue()).inactive.find(
		(item) => item.status === 'preparing',
	)
	expect(preparing).toMatchObject({
		link: expect.objectContaining({ workId: first }),
	})
	const stopped = await session.stop()
	expect(stopped).toMatchObject({
		workId: first,
		mode: 'immediate',
		preparationStopped: true,
	})
	expect(session.snapshot().preparation).toMatchObject({
		status: 'stopped',
		stopReason: 'user',
	})
	const count = requests.length
	// Stopped means stopped: the queue still shows the work, but nothing
	// burns until the creator continues.
	expect((await host.getQueue()).inactive).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				link: expect.objectContaining({ workId: first }),
				status: 'preparing',
			}),
		]),
	)
	await session.continue()
	await vi.waitFor(
		() => expect(session.snapshot().phase).toBe('confirm-visual'),
		PREPARATION_WAIT,
	)
	expect(requests.length).toBeGreaterThan(count)
	expect(session.snapshot().preparation?.status).toBe('done')
})

test('regenerating candidates redraws only the targeted ones and reuses the journal for the rest', async () => {
	const book = await seed()
	const host = production()
	const [first] = book.workIds
	await host.remember(first, book.projectDir)
	const session = await open(host, first)
	// Guard: no candidate pool exists before preparation finishes.
	await expect(
		session.regenerateCandidates({ candidateId: 'one' }),
	).rejects.toMatchObject({ code: 'invalid_config' })
	await session.start()
	await vi.waitFor(
		() => expect(session.snapshot().phase).toBe('confirm-visual'),
		PREPARATION_WAIT,
	)
	expect(candidates.mock.calls.map(([id]) => id)).toEqual([first])
	const visual = session.snapshot().visual
	expect(visual?.mainVisuals.map(({ id }) => id)).toEqual([
		'one',
		'two',
		'three',
	])
	// Redrawing one disliked candidate in place leaves the rest of the pool
	// untouched and refreshes the snapshot the page re-renders from.
	const redrawn = await session.regenerateCandidates({ candidateId: 'one' })
	expect(redrawn.visual?.mainVisuals.map(({ id }) => id)).toEqual([
		'one',
		'two',
		'three',
	])
	expect(candidates.mock.calls.map(([id]) => id)).toEqual([first, first])
	// Main-visual regeneration of the whole set works through the same path.
	const repainted = await session.regenerateCandidates({ mainVisual: true })
	expect(repainted.visual?.mainVisuals).toHaveLength(3)
	expect(candidates.mock.calls.map(([id]) => id)).toEqual([first, first, first])
	// A candidate that is not in the pool is rejected, not silently ignored.
	await expect(
		session.regenerateCandidates({ candidateId: 'missing' }),
	).rejects.toMatchObject({ code: 'invalid_config' })
})

test('restart parked at the confirm-visual gate repopulates the pool at zero model cost and confirm works', async () => {
	const book = await seed()
	const host = production()
	const [first] = book.workIds
	await host.remember(first, book.projectDir)
	const session = await open(host, first)
	await session.start()
	await vi.waitFor(
		() => expect(session.snapshot().phase).toBe('confirm-visual'),
		PREPARATION_WAIT,
	)
	expect(session.snapshot().visual?.mainVisuals).toHaveLength(3)
	// Graceful close parked at the gate: the in-memory pool dies with the host.
	await host.close()
	hosts.splice(hosts.indexOf(host), 1)
	const burned = candidates.mock.calls.length
	const restarted = production()
	await restarted.remember(first, book.projectDir)
	const reopened = await restarted.get(first)
	expect(reopened.snapshot().phase).toBe('confirm-visual')
	const burnedRequests = requests.length
	// continue() is what repopulates the gate — from the deterministic
	// on-disk candidate files, without one new provider call.
	const resumed = await reopened.continue()
	expect(resumed.visual?.mainVisuals.map(({ id }) => id)).toEqual([
		'one',
		'two',
		'three',
	])
	expect(requests.length).toBe(burnedRequests)
	// confirm() completes the gate exactly as if the restart never happened.
	await reopened.confirm({
		workId: first,
		mainVisualId: 'one',
		supplementalIds: [],
		characters: [],
	})
	expect(approveVisual).toHaveBeenCalledTimes(1)
	// Zero model cost through the whole restart: not one provider request.
	expect(requests.length).toBe(burnedRequests)
})

test('regenerating candidates repaints only generated targets, replaces their files and never touches source files', async () => {
	const book = await seed()
	const host = production()
	const [first] = book.workIds
	await host.remember(first, book.projectDir)
	const session = await open(host, first)
	await session.start()
	await vi.waitFor(
		() => expect(session.snapshot().phase).toBe('confirm-visual'),
		PREPARATION_WAIT,
	)
	const { project } = session
	// Plant a user-shaped reference file: the regeneration must never touch
	// anything outside the candidates/ area the batch owns.
	await project.writeFile(
		'source/references/user.png',
		new Uint8Array([9, 9, 9]),
	)
	const before = await project.readFile('candidates/style/one.webp')
	const twoBefore = await project.readFile('candidates/style/two.webp')
	const redrawn = await session.regenerateCandidates({ candidateId: 'one' })
	expect(redrawn.visual?.mainVisuals.map(({ id }) => id)).toEqual([
		'one',
		'two',
		'three',
	])
	// Exactly one new batch ran for the target (the generator was invoked
	// for exactly that work again).
	expect(candidates.mock.calls.map(([id]) => id)).toEqual([first, first])
	// The target file was really replaced: new bytes, not a no-op redraw.
	const after = await project.readFile('candidates/style/one.webp')
	expect(Buffer.compare(Buffer.from(before), Buffer.from(after))).not.toBe(0)
	// The untargeted candidate is untouched byte-for-byte.
	expect(
		Buffer.compare(
			Buffer.from(twoBefore),
			Buffer.from(await project.readFile('candidates/style/two.webp')),
		),
	).toBe(0)
	// No backup litter remains after a successful swap.
	await expect(
		project.readFile('candidates/style/one.webp.regen-backup'),
	).rejects.toThrow()
	// User source files are never the batch's property.
	expect(
		Buffer.compare(
			Buffer.from(await project.readFile('source/references/user.png')),
			Buffer.from([9, 9, 9]),
		),
	).toBe(0)
	// Scoped candidate ids: costume candidates reject unscoped lookups of
	// ids that only exist as main visuals when a scope is given — and
	// unknown scoped costumes reject cleanly.
	await expect(
		session.regenerateCandidates({
			candidateId: 'one',
			characterId: 'ada',
			costumeId: 'uniform',
		}),
	).rejects.toMatchObject({ code: 'invalid_config' })
})

test('a failing regeneration batch leaves the gate referencing valid files', async () => {
	const book = await seed()
	const host = production()
	const [first] = book.workIds
	await host.remember(first, book.projectDir)
	const session = await open(host, first)
	await session.start()
	await vi.waitFor(
		() => expect(session.snapshot().phase).toBe('confirm-visual'),
		PREPARATION_WAIT,
	)
	const before = await session.project.readFile('candidates/style/one.webp')
	candidates.mockImplementationOnce(async () => {
		throw new Error('image provider melted down')
	})
	await expect(
		session.regenerateCandidates({ candidateId: 'one' }),
	).rejects.toThrow()
	// The snapshot still lists every candidate, and the target file on disk
	// is the restored original — the pool never references deleted files.
	const snapshot = session.snapshot()
	expect(snapshot.visual?.mainVisuals.map(({ id }) => id)).toEqual([
		'one',
		'two',
		'three',
	])
	expect(
		Buffer.compare(
			Buffer.from(before),
			Buffer.from(await session.project.readFile('candidates/style/one.webp')),
		),
	).toBe(0)
	await expect(
		session.project.readFile('candidates/style/one.webp.regen-backup'),
	).rejects.toThrow()
	// And the gate still works: confirming succeeds after the failure.
	await session.confirm({
		workId: first,
		mainVisualId: 'one',
		supplementalIds: [],
		characters: [],
	})
})

test('production.stop aborts an in-flight regeneration batch', async () => {
	const book = await seed()
	const host = production()
	const [first] = book.workIds
	await host.remember(first, book.projectDir)
	const session = await open(host, first)
	await session.start()
	await vi.waitFor(
		() => expect(session.snapshot().phase).toBe('confirm-visual'),
		PREPARATION_WAIT,
	)
	const entered = Promise.withResolvers<void>()
	candidates.mockImplementationOnce(async (_id, signal) => {
		entered.resolve()
		await new Promise((resolve, reject) => {
			signal?.addEventListener('abort', () => reject(new Error('aborted')), {
				once: true,
			})
		})
	})
	const redraw = session.regenerateCandidates({ mainVisual: true })
	void redraw.catch(() => {})
	await entered.promise
	// Stopping the work must abort the in-flight redraw — honest stop means
	// no image calls keep burning after the answer.
	await session.stop()
	await expect(redraw).rejects.toThrow()
})

test('opening a session alone never counts toward production busy, while preparation and the queue do', async () => {
	// Busy accounting contract (session open ≠ production running): the exit
	// confirmation must not fire just because a work page/editor is open.
	// (a) get() alone stays not-busy; (b) an active preparation flips busy
	// on; (c) once preparation settles at its visual-confirmation gate the
	// preparation work itself is finished — busy drops back while the
	// session stays open.
	const book = await seed()
	const [a] = book.workIds
	const host = production()
	await host.remember(a, book.projectDir)
	// (a) Opening the session is inert: no busy publication, no requests.
	const session = await host.get(a)
	expect(session.snapshot().status).toBe('idle')
	expect(hostBusy.get(host)).toBeFalsy()
	// (b) Explicit start launches preparation: the loading count drives busy
	// true while the series run is in flight.
	await session.start()
	await vi.waitFor(() => expect(hostBusy.get(host)).toBe(true))
	// (c) Preparation reaching the confirm-visual gate means its own work is
	// done — the owner is now awaited, not actively producing. Busy drops
	// back to false even though the session is still open and the gate
	// blocks progress.
	await vi.waitFor(
		() => expect(session.snapshot().phase).toBe('confirm-visual'),
		PREPARATION_WAIT,
	)
	await vi.waitFor(() => expect(hostBusy.get(host)).toBe(false))
	// Confirming the visual lets chapter production onto the work queue: the
	// queue being busy drives busy true again — still independent of whether
	// any session is open.
	const worker = workers.get(a)
	if (!worker) throw new Error('Missing fixture worker')
	worker.hold('write:ch0001')
	await session.confirm({
		workId: a,
		mainVisualId: 'one',
		supplementalIds: [],
		characters: [],
	})
	await vi.waitFor(() => expect(hostBusy.get(host)).toBe(true))
	expect((await host.getQueue()).active?.link.workId).toBe(a)
	// Finishing the queue empties the last busy source: not busy again,
	// session still open throughout.
	worker.release('write:ch0001')
	worker.release('write:ch0002')
	await vi.waitFor(() => expect(hostBusy.get(host)).toBe(false))
})
