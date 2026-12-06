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
import type { ProductionSession } from '../../packages/creator/src/project/production/types'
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
 *
 * Visual workbench (task 06): the confirm-point-1 gate is gone. Preparation
 * ends with the workbench cards in draft (autoFinalize is off by default),
 * chapter rows exist only after the creator finalizes the style card plus
 * every first-chapter character card — that is the gate the tests below
 * drive where the old flow confirmed a visual pick. The fixture bible is
 * character-less, so finalizing the style card alone flips
 * firstChapterReady and commits the chapter rows.
 */

/** Work identities of inactive queue entries; unavailable bindings carry none. */
function inactiveWorkIds(queue: ProductionQueue) {
	return queue.inactive.flatMap((item) =>
		item.status === 'unavailable' ? [] : [item.link.workId],
	)
}

const workers = new Map<string, ScriptedWorker>()
const setModels = vi.fn()
/** Seeded confirmed style: the series-level entry every inheritance test
 * pre-plants. `writeEntry` installs it (with its reference artwork) at the
 * series level so admission inherits it; `readEntry` asserts the exact
 * entry the style finalize wrote back into the same file. */
const approvedStyle = {
	id: 'style',
	status: 'confirmed' as const,
	description: 'Approved',
	references: [
		{ path: 'assets/style/main-visual.webp', description: 'Main visual' },
	],
}
async function writeEntry(
	project: Project,
	entry: typeof approvedStyle,
	artwork?: Uint8Array,
) {
	await project.write(projectFiles.style({ level: 'series' }), {
		formatVersion: 1,
		entries: [entry],
	})
	await project.writeFile(
		'assets/style/main-visual.webp',
		artwork ?? new Uint8Array([1, 2, 3]),
	)
}
async function readEntry(project: Project) {
	const document = await project.read(projectFiles.style({ level: 'series' }))
	return document.entries.find((entry) => entry.id === 'style')
}
vi.mock('../../packages/creator/src/project/production-worker', () => ({
	productionModels: async () => ({
		// The painter/visual connections are the offline fixture's own: the
		// style finalize's main visual paints for real through the synthetic
		// image endpoint (seedream wire — JSON in both directions).
		organizer: connection,
		director: connection,
		main: { ...configuration.models.main, apiKey: 'offline-placeholder' },
		portrait: { ...configuration.models.main, apiKey: 'offline-placeholder' },
		fast: { ...configuration.models.fast, apiKey: 'offline-placeholder' },
		visual: { ...configuration.models.visual, apiKey: 'offline-placeholder' },
		image: { ...configuration.models.image, family: 'seedream' as const },
	}),
	productionBible: async (project: Project) => {
		// The fixture bible is characterless (the batch lane draws zero
		// costume groups) with one candidate style. When the series-level
		// approved entry exists — pre-planted by an inheritance test or
		// written by the owner's style finalize — admission must resolve it,
		// exactly like the real productionBible's series fallthrough;
		// otherwise entryOwner can never scope the main visual to the
		// series path the snapshot and the consumers read.
		const series = await project
			.read(projectFiles.style({ level: 'series' }))
			.catch(() => undefined)
		const approved = series?.entries.find(
			(entry) => entry.status === 'confirmed' && entry.references?.length,
		)
		return {
			art: {
				style: approved ?? {
					id: 'style',
					status: 'candidate',
					description: 'Candidate',
				},
				// The workbench redraw resolves its character and costume out
				// of this bible; planting costume candidate rows without the
				// matching bible entry would make every redraw a no-op.
				characters: [
					{
						id: 'ada',
						name: 'Ada',
						description: 'A traveler.',
						costumes: [
							{
								id: 'uniform',
								description: 'Travel uniform',
								references: [],
							},
						],
					},
				],
			},
		}
	},
	chapterWorker: (_project: Project, _volumeId: string, work: Work) => ({
		// The workbench never touches the chapter art facade's confirm-point
		// surface; the session still opens one unconditionally, so the mock
		// keeps the seam with no behavior behind it.
		art: () => ({}),
		worker: workers.get(work.workId),
		setModels: () => setModels(work.workId),
		setWork: () => {},
	}),
}))

let root: string
let hosts: ReturnType<typeof createProduction>[]
let requests: string[]
let imageRequests: string[]
let arcsPrompts: string[]
let events: EventEnvelope[]
let hostBusy: Map<ReturnType<typeof createProduction>, boolean>
let laterEntered: ReturnType<typeof Promise.withResolvers<void>>
let laterRelease: ReturnType<typeof Promise.withResolvers<void>> | undefined

beforeEach(async () => {
	root = await tempdir('novelive-series-production-')
	hosts = []
	requests = []
	imageRequests = []
	arcsPrompts = []
	events = []
	hostBusy = new Map()
	laterEntered = Promise.withResolvers<void>()
	laterRelease = undefined
	setModels.mockClear()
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
	const request = new Request(input, init)
	if (new URL(request.url).pathname.includes('/images/')) {
		// Seedream generations carry JSON; the placeholder bytes are the same
		// deterministic fixture image every cassette paints with.
		imageRequests.push(String(new URL(request.url).pathname))
		const body = (await request.json()) as { size?: string }
		if (process.env.TRACE_REQUESTS)
			console.error('IMG', new URL(request.url).pathname, String(body.size))
		const [width, height] = String(body.size).split('x').map(Number)
		return Response.json({
			data: [
				// The pipeline audits transparent sprites (alpha channel, empty
				// frame) and opaque scenes alike; the fixture image carries both
				// shapes in one — alpha with the bar floating inside the frame.
				{
					b64_json: (await picture(width, height, width < height)).toString(
						'base64',
					),
				},
			],
		})
	}
	const body = await new Request(input, init).json()
	const prompt = kernelRequestText(body)
	const tools = kernelFinishTools(body)
	requests.push(prompt)
	if (process.env.TRACE_REQUESTS)
		console.error(
			'REQ',
			prompt.slice(0, 90).replace(/\n/g, ' '),
			'| tools:',
			tools.join(','),
		)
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
	if (tools.includes('submit_image_slots'))
		return kernelSse('submit_image_slots', {
			subject: 'A riverbank.',
			pose: 'empty',
			camera: 'wide',
			lighting: 'daylight',
			mood: 'calm',
		})
	if (tools.includes('submit_visual_audit'))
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
 * Finishing preparation is a whole preparation leg: the volume's chapter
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

/**
 * Preparation is done when the persisted row settles. With autoFinalize off
 * (the default) the workbench cards stay in draft and no chapter rows are
 * committed — the work waits in the workbench, which is exactly what
 * `admit` then drives; with autoFinalize on the cards finalize inside
 * preparation and the chapter rows appear on their own.
 */
async function preparationDone(session: ProductionSession) {
	await vi.waitFor(
		() => expect(session.snapshot().preparation?.status).toBe('done'),
		PREPARATION_WAIT,
	)
}

/**
 * The workbench gate (task 06): finalizing the style card writes the
 * confirmed references and draws the one main visual; with the characterless
 * fixture bible firstChapterReady flips on the same finalize, committing
 * the chapter rows and resuming the scheduler. `style` is the snapshot the
 * finalize returned — the card is final and the gate is up.
 */
async function admit(session: ProductionSession, workId: string) {
	const style = await session.finalizeCard({ workId, cardId: 'style' })
	expect(style.visual?.cards).toEqual([
		expect.objectContaining({ cardId: 'style', status: 'final' }),
	])
	expect(style.visual?.gates).toEqual({
		styleFinal: true,
		firstChapterReady: true,
	})
	return style
}

test('starting shares one preparation across works, gates the sequel behind the owner visual finalize and reuses finished volumes after a restart', async () => {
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
	await preparationDone(first)
	// Preparation is done, but the workbench gate holds: the style card is in
	// draft, no chapter rows exist yet — nothing enters production before
	// the finalize. The owner is no longer a burning 'preparing' row; the
	// sequel still riding the shared run is the visible preparing entry.
	expect(first.snapshot().visual?.cards).toEqual([
		expect.objectContaining({ cardId: 'style', status: 'draft' }),
	])
	expect(first.snapshot().visual?.gates).toEqual({
		styleFinal: false,
		firstChapterReady: false,
	})
	expect(
		first.project.database
			.prepare('SELECT COUNT(*) AS n FROM chapter WHERE work_id = ?')
			.get(a),
	).toMatchObject({ n: 0 })
	expect(inactiveWorkIds(await host.getQueue())).toEqual(
		expect.arrayContaining([b]),
	)
	await admit(first, a)
	await vi.waitFor(async () =>
		expect((await host.getQueue()).active?.link.workId).toBe(a),
	)
	// The owner's finalize released the sequel's volume gate: the shared
	// run is now inside the later volume's preview, still held by the test.
	expect(later.snapshot().preparation).toMatchObject({ status: 'running' })
	laterRelease.resolve()
	await vi.waitFor(() =>
		expect(later.snapshot().preparation?.status).toBe('done'),
	)
	// Inheriting the confirmed style, the sequel finalizes its own cards
	// inside preparation and never burns a candidate batch of its own.
	expect(later.snapshot().visual?.gates).toEqual({
		styleFinal: true,
		firstChapterReady: true,
	})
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
	// One shared preparation: the candidate batch ran exactly once, for the
	// owner.
	expect(inactiveWorkIds(await host.getQueue())).toEqual(
		expect.arrayContaining([a]),
	)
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
	'legacy approved artwork is inherited without replacing it (autoFinalize: %s)',
	async (autoFinalize) => {
		const book = await seed()
		using project = await Project.open(book.projectDir)
		const series = await project.read(projectFiles.series)
		const laterVolume = series.volumeIds[1]
		const id = book.workIds[1]
		const workFile = projectFiles.work(laterVolume, id)
		const work = await project.read(workFile)
		// Migration mapping (task 06): the deleted confirmWithReferences flag
		// inverted into autoFinalize — both values of the legacy switch are
		// exercised through its successor.
		await project.write(workFile, {
			...work,
			settings: { ...work.settings, autoFinalize },
		})
		const wizard = projectFiles.importReport
		const report = {
			...(await project.read(wizard)),
			references: ['source/reference.png'],
		}
		await project.write(wizard, report)
		const artwork = new Uint8Array([1, 2, 3])
		await writeEntry(project, approvedStyle, artwork)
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
		// The approved legacy style is inherited as-is: preparation completes
		// without a confirm gate, and the artwork file is byte-identical
		// whatever the finalize switch.
		await vi.waitFor(
			() =>
				expect(
					(session.snapshot().preparation?.status ?? 'idle') === 'done',
				).toBe(true),
			PREPARATION_WAIT,
		)
		expect(await project.readFile('assets/style/main-visual.webp')).toEqual(
			Buffer.from(artwork),
		)
		// Inheritance finalizes the style card itself (contract §5) — the
		// chapter row committed either way because this series has no
		// first-chapter character cards to wait for.
		expect(session.snapshot().visual?.gates).toEqual({
			styleFinal: true,
			firstChapterReady: true,
		})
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
		await writeEntry(project, approvedStyle)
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
		await writeEntry(project, approvedStyle)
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

test('autoFinalize finalizes inside preparation and keeps every imported reference in order', async () => {
	const book = await seed()
	using project = await Project.open(book.projectDir)
	const [workId] = book.workIds
	const {
		volumeIds: [volumeId],
	} = await project.read(projectFiles.series)
	const file = projectFiles.work(volumeId, workId)
	const work = await project.read(file)
	// Legacy `confirmWithReferences: false` ("don't stop at confirm point 1")
	// maps to autoFinalize on (task 06 migration inverts the flag).
	await project.write(file, {
		...work,
		settings: { ...work.settings, autoFinalize: true },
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
	// Every wizard reference needs a real file behind it: the style finalize
	// installs exactly these paths as the confirmed references.
	for (const [index, path] of references.entries())
		await project.writeFile(path, new Uint8Array([10, index]))
	const host = production()
	await host.remember(workId, book.projectDir)
	const session = await open(host, workId)
	expect(session.snapshot().visual).toBeNull()
	await session.start()
	await preparationDone(session)
	// Auto-finalize ran inside preparation: the style card is final and —
	// the fixture bible carries no first-chapter characters — the whole
	// first-chapter gate flipped, committing the chapter rows without one
	// creator command.
	expect(session.snapshot().visual?.cards).toEqual([
		expect.objectContaining({ cardId: 'style', status: 'final' }),
	])
	expect(session.snapshot().visual?.gates).toEqual({
		styleFinal: true,
		firstChapterReady: true,
	})
	await vi.waitFor(() =>
		expect(workers.get(workId)?.count('write:ch0001')).toBe(1),
	)
	// The confirmed style entry keeps every imported reference in order and
	// every file is byte-identical — nothing is redrawn or dropped on the
	// way through the finalize.
	const entry = await readEntry(project)
	expect(entry?.status).toBe('confirmed')
	expect(entry?.references?.map(({ path }) => path)).toEqual(references)
	for (const [index, path] of references.entries())
		expect(await project.readFile(path)).toEqual(Buffer.from([10, index]))
})

test('a sequel cannot finalize a style card before the first volume and inherits the confirmed style after restart', async () => {
	const book = await seed()
	const host = production()
	for (const id of book.workIds) await host.remember(id, book.projectDir)
	const first = await open(host, book.workIds[0])
	const later = await open(host, book.workIds[1])
	await first.start()
	await later.start()
	await laterEntered.promise
	// The sequel rides the same shared preparation run; volume gates are
	// ordering inside that run, so its persisted state stays a plain running
	// row while the owner reaches the workbench alone.
	expect(later.snapshot().preparation).toMatchObject({ status: 'running' })
	await preparationDone(first)
	// The owner's preparation is done but its workbench gate holds: it is no
	// longer a burning 'preparing' row. The sequel — still riding the shared
	// run behind the owner — is the visible preparing inactive entry.
	expect(inactiveWorkIds(await host.getQueue())).toEqual(
		expect.arrayContaining([book.workIds[1]]),
	)
	// The sequel cannot jump the gate either: it never opened a workbench —
	// its preparation is still parked behind the owner — so it owns no
	// cards at all and finalizing one rejects.
	await expect(
		later.finalizeCard({ workId: book.workIds[1], cardId: 'style' }),
	).rejects.toMatchObject({ code: 'invalid_config' })
	await admit(first, book.workIds[0])
	await later.continue()
	await vi.waitFor(() =>
		expect(later.snapshot().preparation?.status).toBe('done'),
	)
	// Inheritance: the sequel finalizes inside preparation and never burns
	// a candidate batch of its own.
	expect(later.snapshot().visual?.gates).toEqual({
		styleFinal: true,
		firstChapterReady: true,
	})
	await host.close()
	hosts.splice(hosts.indexOf(host), 1)
	const restarted = production()
	// Across a restart both works keep their finalized cards: nothing
	// reverts to draft, nothing repaints.
	expect(
		(await restarted.get(book.workIds[0])).snapshot().visual?.gates,
	).toEqual({
		styleFinal: true,
		firstChapterReady: true,
	})
	expect(
		(await restarted.get(book.workIds[1])).snapshot().visual?.gates,
	).toEqual({
		styleFinal: true,
		firstChapterReady: true,
	})
})

test('workbench finalize validation: unknown cards reject, repeated finalize is idempotent with single side effects', async () => {
	const book = await seed()
	const host = production()
	for (const id of book.workIds) await host.remember(id, book.projectDir)
	const first = await open(host, book.workIds[0])
	// Before preparation registers the cards there is nothing to finalize:
	// the unknown card rejects, exactly like the stale confirm did.
	await expect(
		first.finalizeCard({ workId: book.workIds[0], cardId: 'style' }),
	).rejects.toMatchObject({ code: 'invalid_config' })
	await expect(
		first.finalizeCard({ workId: book.workIds[0], cardId: 'missing' }),
	).rejects.toMatchObject({ code: 'invalid_config' })
	await first.start()
	await preparationDone(first)
	const chapterRowCount = () => {
		const row = first.project.database
			.prepare('SELECT COUNT(*) AS n FROM chapter WHERE work_id = ?')
			.get(book.workIds[0])
		if (!row || typeof row !== 'object' || !('n' in row))
			throw new Error('Missing chapter count row')
		return row.n as number
	}
	// Preparation over, gate still closed: no chapter rows exist.
	expect(chapterRowCount()).toBe(0)
	await admit(first, book.workIds[0])
	await vi.waitFor(() => expect(chapterRowCount()).toBe(2))
	const burnedRequests = requests.length
	// Repeating the finalize is idempotent (not an error): the snapshot
	// stays final, no chapter row duplicates, nothing burns again.
	const again = await first.finalizeCard({
		workId: book.workIds[0],
		cardId: 'style',
	})
	expect(again.visual?.cards).toEqual([
		expect.objectContaining({ cardId: 'style', status: 'final' }),
	])
	expect(chapterRowCount()).toBe(2)
	// The sequel owns no cards at all — its workbench never registered, so
	// a cross-work finalize rejects instead of saving anything.
	const later = await host.get(book.workIds[1])
	await expect(
		later.finalizeCard({ workId: book.workIds[1], cardId: 'style' }),
	).rejects.toMatchObject({ code: 'invalid_config' })
	expect(requests.length).toBe(burnedRequests)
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
	await preparationDone(owner)
	await admit(owner, ownerId)
	await laterEntered.promise
	laterRelease.resolve()
	await vi.waitFor(() =>
		expect(sequel.snapshot().preparation?.status).toBe('done'),
	)
	// Inheriting the confirmed style, the sequel finalizes inside
	// preparation and never opens a draft gate of its own.
	expect(sequel.snapshot().visual?.gates).toEqual({
		styleFinal: true,
		firstChapterReady: true,
	})
	// One candidate batch for the whole series, one arcs run per volume:
	// nothing the stopped owner had already finished ran twice.
	expect(sequel.snapshot().visual?.cards ?? []).toEqual([])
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

test('first-volume preparation failure persists and either work can restart the gate', async () => {
	const book = await seed()
	using seededProject = await Project.open(book.projectDir)
	const [first, later] = book.workIds
	// A corrupted original source fails the volume synthesis — a preparation
	// failure that exists in the new flow exactly like the old batch one.
	// Corrupting (not deleting) keeps the session-open reads intact.
	const file = projectFiles.chapter({
		volumeId: 'v0001',
		workId: first,
		chapterId: 'ch0001',
	})
	const original = await seededProject.readFile(file.path)
	const host = production()
	for (const id of book.workIds) await host.remember(id, book.projectDir)
	const owner = await open(host, first)
	const sequel = await open(host, later)
	// Corrupt after open: the session-open reads already succeeded, so only
	// the preparation pipeline — which reads the chapter off disk — fails.
	await seededProject.writeFile(file.path, '{broken json')
	await owner.start()
	// The synthesis failure surfaces as a persisted preparation failure on
	// the owner — the error is carried on the snapshot.
	await vi.waitFor(
		() =>
			expect(owner.snapshot().preparation).toMatchObject({
				status: 'failed',
			}),
		PREPARATION_WAIT,
	)
	expect(owner.snapshot().preparation?.error).toBeDefined()
	// The sequel starts only after the failure already persists: it rides
	// the finished shared run into the owner's corpse — its own gate is the
	// owner's confirmation, so it cannot burn anything either.
	await sequel.start()
	expect(sequel.snapshot().preparation?.status).not.toBe('failed')
	// The owner retries after the chapter text is restored: the continuation
	// reruns preparation (the journal keeps every valid unit free) and the
	// gate opens.
	await seededProject.writeFile(file.path, original)
	await owner.continue()
	await vi.waitFor(
		() =>
			expect(owner.snapshot().preparation).toMatchObject({ status: 'done' }),
		PREPARATION_WAIT,
	)
	await admit(owner, first)
	await sequel.continue()
	await vi.waitFor(() =>
		expect(sequel.snapshot().preparation?.status).toBe('done'),
	)
	// Inheritance finalizes the sequel's style card inside preparation.
	expect(sequel.snapshot().visual?.gates).toEqual({
		styleFinal: true,
		firstChapterReady: true,
	})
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
	await preparationDone(owner)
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
		await admit(owner, first)
		await refresh
	}
})

test('the sequel painter sends only the approved key visual, not a cached candidate', async () => {
	const book = await seed()
	using seededProject = await Project.open(book.projectDir)
	const [first, later] = book.workIds
	// Creator references make the style finalize write the confirmed entry
	// at the series level — the exact document the real productionBible's
	// series fallthrough resolves for the sequel's painter.
	const references = ['source/first.png']
	const report = {
		...(await seededProject.read(projectFiles.importReport)),
		references,
	}
	await seededProject.write(projectFiles.importReport, report)
	await seededProject.writeFile('source/first.png', new Uint8Array([7]))
	const host = production()
	for (const id of book.workIds) await host.remember(id, book.projectDir)
	const owner = await open(host, first)
	await owner.start()
	await preparationDone(owner)
	const keyVisual = await sharp({
		create: { width: 32, height: 24, channels: 3, background: '#ad592f' },
	})
		.webp()
		.toBuffer()
	await admit(owner, first)
	// The finalize wrote the confirmed style references; the creator then
	// replaces the reference artwork with the real key visual — the file is
	// the same confirmed reference path, so a painter that re-reads it must
	// pick these exact bytes up. That re-read is the point: a cached
	// candidate pool (bytes the batch drew before the swap) must never be
	// what reaches the sequel's painter.
	const confirmed = await readEntry(owner.project)
	const confirmedReferences = confirmed?.references
	expect(confirmedReferences?.length).toBeGreaterThan(0)
	if (!confirmedReferences?.length)
		throw new Error('Expected confirmed style references')
	const referencePath = confirmedReferences[0].path
	await owner.project.writeFile(referencePath, keyVisual)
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
	// The sequel painter runs on the seedream wire — JSON in both
	// directions — so the reference bytes ride the request body itself.
	await config.update({
		...configuration,
		models: {
			...configuration.models,
			image: { ...configuration.models.image, family: 'seedream' as const },
		},
	})
	const paintedReferences: Buffer[][] = []
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init)
		const url = new URL(request.url)
		expect(url.origin).toBe('https://relay.invalid')
		if (url.pathname.includes('/images/')) {
			const body = (await request.json()) as {
				size?: string
				image?: string[]
			}
			paintedReferences.push(
				(body.image ?? []).map((entry) =>
					Buffer.from(entry.replace(/^data:image\/png;base64,/, ''), 'base64'),
				),
			)
			const [width, height] = String(body.size).split('x').map(Number)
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
	// The painter received exactly the key visual's bytes — never the fake
	// draft references, never a stale cached candidate.
	expect(paintedReferences.length).toBeGreaterThan(0)
	expect(paintedReferences[0]).toEqual([
		await sharp(keyVisual).png().toBuffer(),
	])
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
	// Retrying after the fix reuses the same session and finishes
	// preparation into the workbench — no duplicate session, no duplicate
	// preparation; the cards wait in draft for the creator.
	await session.continue()
	await preparationDone(session)
	expect(session.snapshot().visual?.cards).toEqual([
		expect.objectContaining({ cardId: 'style', status: 'draft' }),
	])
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
	await preparationDone(session)
	expect(requests.length).toBeGreaterThan(count)
	expect(session.snapshot().visual?.cards).toEqual([
		expect.objectContaining({ cardId: 'style', status: 'draft' }),
	])
})
/** Plant the workbench rows preparation itself would write (card registration
 * plus one batch candidate version) for a character the characterless
 * fixture bible never draws. The candidate bytes are deterministic
 * placeholders — the redraw tests exercise the session's version and gate
 * machinery, not the painter. Returns the planted v1 candidates. */
async function plantCostumeGroup(project: Project, workId: string) {
	const write = (sql: string, ...params: (string | number)[]) =>
		project.database.prepare(sql).run(...params)
	// visual_card references the work row: planting before the session opens
	// means the open-path insert has not run yet.
	write(
		'INSERT OR IGNORE INTO work (work_id, title, queue_pos, created_at) VALUES (?, ?, 0, 0)',
		workId,
		workId,
	)
	write(
		`INSERT INTO visual_card (work_id, card_id, kind, status, first_chapter, updated_at)
		VALUES (?, 'style', 'style', 'draft', 0, 0)`,
		workId,
	)
	write(
		`INSERT INTO visual_card (work_id, card_id, kind, status, first_chapter, updated_at)
		VALUES (?, 'ada', 'character', 'draft', 1, 0)`,
		workId,
	)
	// The redraw re-reads the base candidate as a reference image — the
	// planted bytes must decode, so they are real sharp-generated webp.
	const planted = await Promise.all(
		[1, 2, 3].map(async (index) => ({
			cachePath: `candidates/characters/ada/uniform/costume-${index}.webp`,
			bytes: new Uint8Array(
				await sharp({
					create: {
						width: 16,
						height: 16,
						channels: 3,
						background: { r: 40 * index, g: 20, b: 90 },
					},
				})
					.webp()
					.toBuffer(),
			),
		})),
	)
	for (const { cachePath, bytes } of planted)
		await project.writeFile(cachePath, bytes)
	for (const [index, { cachePath }] of planted.entries())
		write(
			`INSERT INTO visual_candidate
				(work_id, card_id, costume_id, version, candidate_index, cache_path, source, created_at)
			VALUES (?, 'ada', 'uniform', 1, ?, ?, 'batch', 0)`,
			workId,
			index + 1,
			cachePath,
		)
	return planted
}

test('redrawing a costume group appends a noted version on the chosen base and rejects unknown bases', async () => {
	const book = await seed()
	using project = await Project.open(book.projectDir)
	const [first] = book.workIds
	// The fixture bible is characterless, so preparation's batch lane draws
	// zero costume groups. Planting the rows its own registration writes
	// drives the session-level redraw machinery end to end.
	const firstVersion = await plantCostumeGroup(project, first)
	const host = production()
	await host.remember(first, book.projectDir)
	const session = await open(host, first)
	const redrawInput = {
		workId: first,
		cardId: 'ada',
		costumeId: 'uniform',
		baseVersion: 1,
		baseCandidateIndex: 2,
		note: '发色再深一点',
		count: 2,
	}
	// Gate ordering: the character card cannot finalize while the style
	// card is still draft, and a redraw while the style is draft rejects
	// with the style gate's own code — no candidate is burned either way.
	await expect(
		session.finalizeCard({ workId: first, cardId: 'ada' }),
	).rejects.toMatchObject({ code: 'visual_style_not_final' })
	await expect(session.redrawCandidates(redrawInput)).rejects.toMatchObject({
		code: 'visual_style_not_final',
	})
	await session.finalizeCard({ workId: first, cardId: 'style' })
	// Unknown cards and unknown base versions reject instead of drawing.
	await expect(
		session.redrawCandidates({ ...redrawInput, cardId: 'missing' }),
	).rejects.toMatchObject({ code: 'invalid_config' })
	await expect(
		session.redrawCandidates({ ...redrawInput, baseVersion: 9 }),
	).rejects.toMatchObject({ code: 'invalid_config' })
	const drawing = await session.redrawCandidates(redrawInput)
	const inFlight = drawing.visual?.groups.find(
		(item) => item.cardId === 'ada' && item.costumeId === 'uniform',
	)
	expect(inFlight?.drawing).toBe(true)
	// Exactly one new version, appended on the recorded base — v1's three
	// candidates stay byte-identical, history is never rewritten.
	await vi.waitFor(() => {
		const settled = session
			.snapshot()
			.visual?.groups.find(
				(item) => item.cardId === 'ada' && item.costumeId === 'uniform',
			)
		expect(settled?.drawing).toBeUndefined()
	}, PREPARATION_WAIT)
	const group = session
		.snapshot()
		.visual?.groups.find(
			(item) => item.cardId === 'ada' && item.costumeId === 'uniform',
		)
	expect(group?.versions).toHaveLength(2)
	// 快照的 cachePath 是内容寻址的缓存副本（服务 novelive://cache 的
	// resourceUrl，contract.md Revision）——工程内路径只留在数据库行。
	// 版本身份按 candidateIndex/字节内容对齐验证，不走路径比对：v1 的
	// 三张候选顺序与内容不变（历史不被重写），路径形状是缓存副本。
	expect(
		group?.versions[0]?.candidates.map(({ candidateIndex }) => candidateIndex),
	).toEqual(firstVersion.map((_, index) => index + 1))
	for (const candidate of group?.versions[0]?.candidates ?? [])
		expect(candidate.cachePath).toMatch(/^production\/[0-9a-f]{64}\.webp$/)
	expect(group?.versions[1]).toMatchObject({
		version: 2,
		note: '发色再深一点',
		base: { version: 1, candidateIndex: 2 },
	})
	expect(group?.versions[1]?.candidates).toHaveLength(2)
	expect(
		group?.versions[1]?.candidates.every(({ source }) => source === 'redraw'),
	).toBe(true)
	for (const { cachePath, bytes } of firstVersion)
		expect(await project.readFile(cachePath)).toEqual(Buffer.from(bytes))
	// The note joins the workbench timeline and the character card can now
	// finalize — candidates exist and the style card is final.
	expect(session.snapshot().visual?.notes).toEqual([
		expect.objectContaining({
			cardId: 'ada',
			costumeId: 'uniform',
			note: '发色再深一点',
		}),
	])
	const finalized = await session.finalizeCard({ workId: first, cardId: 'ada' })
	expect(finalized.visual?.cards).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ cardId: 'ada', status: 'final' }),
		]),
	)
})

test('restarting parked in the workbench keeps the draft cards at zero model cost and the finalize works', async () => {
	const book = await seed()
	const host = production()
	const [first] = book.workIds
	await host.remember(first, book.projectDir)
	const session = await open(host, first)
	await session.start()
	await preparationDone(session)
	// The workbench parked in draft is the gate the restart must reproduce.
	expect(session.snapshot().visual?.cards).toEqual([
		expect.objectContaining({ cardId: 'style', status: 'draft' }),
	])
	await host.close()
	hosts.splice(hosts.indexOf(host), 1)
	const restarted = production()
	await restarted.remember(first, book.projectDir)
	const reopened = await restarted.get(first)
	// The cards are read back out of the project database: the open alone
	// repopulates the workbench snapshot, burning nothing.
	expect(reopened.snapshot().visual?.cards).toEqual([
		expect.objectContaining({ cardId: 'style', status: 'draft' }),
	])
	const burnedRequests = requests.length
	const resumed = await reopened.continue()
	// continue() converges journaled at zero cost: the persisted preparation
	// row is already done, so the relaunch short-circuits and not one
	// provider request leaves the process — the card is still draft.
	expect(resumed.visual?.cards).toEqual([
		expect.objectContaining({ cardId: 'style', status: 'draft' }),
	])
	expect(requests.length).toBe(burnedRequests)
	// The finalize completes the gate exactly as if the restart never
	// happened: chapter rows commit and production starts.
	await admit(reopened, first)
	expect(
		reopened.project.database
			.prepare('SELECT COUNT(*) AS n FROM chapter WHERE work_id = ?')
			.get(first),
	).toMatchObject({ n: 2 })
	await vi.waitFor(() =>
		expect(workers.get(first)?.count('write:ch0001')).toBe(1),
	)
})

test('finalizing the style card is idempotent: cards, gates and chapter rows settle exactly once', async () => {
	const book = await seed()
	const host = production()
	const [first] = book.workIds
	await host.remember(first, book.projectDir)
	const session = await open(host, first)
	await session.start()
	await preparationDone(session)
	// Before the style finalize the gate is closed: no chapter rows exist
	// and the main-visual surface is empty — the old three-pick candidate
	// set is gone.
	expect(session.snapshot().visual?.mainVisual).toBeUndefined()
	expect(session.snapshot().visual?.mainVisualPending).toBeUndefined()
	const chapterCount = () => {
		const row = session.project.database
			.prepare('SELECT COUNT(*) AS n FROM chapter WHERE work_id = ?')
			.get(first)
		if (!row || typeof row !== 'object' || !('n' in row))
			throw new Error('Missing chapter count row')
		return row.n as number
	}
	expect(chapterCount()).toBe(0)
	await session.finalizeCard({ workId: first, cardId: 'style' })
	await vi.waitFor(() => expect(chapterCount()).toBe(2))
	expect(session.snapshot().visual?.gates).toEqual({
		styleFinal: true,
		firstChapterReady: true,
	})
	// Repeating the finalize is idempotent (not an error): the same final
	// snapshot, no duplicated chapter rows.
	const again = await session.finalizeCard({ workId: first, cardId: 'style' })
	expect(again.visual?.cards).toEqual([
		expect.objectContaining({ cardId: 'style', status: 'final' }),
	])
	expect(chapterCount()).toBe(2)
})

test('finalizing with creator references confirms the entry at the series level with every file intact', async () => {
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
		settings: { ...work.settings, autoFinalize: true },
	})
	// Plant the creator references exactly where the import wizard leaves
	// them — the finalize's confirmed entry must carry these same paths.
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
	for (const [index, path] of references.entries())
		await project.writeFile(path, new Uint8Array([10, index]))
	const host = production()
	await host.remember(workId, book.projectDir)
	const session = await open(host, workId)
	await session.start()
	await preparationDone(session)
	// autoFinalize finalized the style card inside preparation: confirmed
	// entry written at both levels, references in order, files intact.
	expect(session.snapshot().visual?.gates).toEqual({
		styleFinal: true,
		firstChapterReady: true,
	})
	const seriesStyle = await project
		.read(projectFiles.style({ level: 'series' }))
		.catch(() => undefined)
	const confirmed = seriesStyle?.entries.find(
		(entry) => entry.status === 'confirmed',
	)
	expect(confirmed?.references?.map(({ path }) => path)).toEqual(references)
	for (const [index, path] of references.entries())
		expect(await project.readFile(path)).toEqual(Buffer.from([10, index]))
})

test('a failing redraw leaves every version file valid and the gate keeps working', async () => {
	const book = await seed()
	using project = await Project.open(book.projectDir)
	const [first] = book.workIds
	const firstVersion = await plantCostumeGroup(project, first)
	// Corrupting the base candidate bytes after planting forces the redraw's
	// reference load to fail — the honest failure path of the redraw lane.
	await project.writeFile(firstVersion[1].cachePath, new Uint8Array([0, 1, 2]))
	const host = production()
	await host.remember(first, book.projectDir)
	const session = await open(host, first)
	await session.finalizeCard({ workId: first, cardId: 'style' })
	// The provider melts down mid-batch: the redraw is asynchronous, so the
	// failure lands in the background — history must stay exactly the valid
	// v1, no half-written v2 rows, every byte intact.
	await session.redrawCandidates({
		workId: first,
		cardId: 'ada',
		costumeId: 'uniform',
		baseVersion: 1,
		baseCandidateIndex: 2,
		note: '发色再深一点',
		count: 2,
	})
	await vi.waitFor(() => {
		const group = session
			.snapshot()
			.visual?.groups.find(
				(item) => item.cardId === 'ada' && item.costumeId === 'uniform',
			)
		expect(group?.drawing).toBeUndefined()
	}, PREPARATION_WAIT)
	const group = session
		.snapshot()
		.visual?.groups.find(
			(item) => item.cardId === 'ada' && item.costumeId === 'uniform',
		)
	expect(group?.versions).toHaveLength(1)
	// The candidates the redraw never touched stay byte-identical.
	for (const { cachePath, bytes } of [firstVersion[0], firstVersion[2]])
		expect(await project.readFile(cachePath)).toEqual(Buffer.from(bytes))
	// The workbench keeps working after the failure: the character card
	// still finalizes — its valid v1 candidates never stopped existing.
	const finalized = await session.finalizeCard({ workId: first, cardId: 'ada' })
	expect(finalized.visual?.cards).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ cardId: 'ada', status: 'final' }),
		]),
	)
})

test('production.stop aborts an in-flight redraw batch', async () => {
	const book = await seed()
	using project = await Project.open(book.projectDir)
	const [first] = book.workIds
	await plantCostumeGroup(project, first)
	const host = production()
	await host.remember(first, book.projectDir)
	const session = await open(host, first)
	await session.finalizeCard({ workId: first, cardId: 'style' })
	const snapshot = await session.redrawCandidates({
		workId: first,
		cardId: 'ada',
		costumeId: 'uniform',
		baseVersion: 1,
		baseCandidateIndex: 1,
		note: '发色再深一点',
		count: 2,
	})
	// The command answered while the batch is still in flight — the group
	// carries the drawing marker the page disables its redraw entry on.
	expect(
		snapshot.visual?.groups.find(
			(item) => item.cardId === 'ada' && item.costumeId === 'uniform',
		)?.drawing,
	).toBe(true)
	// Stopping the work must abort the in-flight redraw — honest stop means
	// no image calls keep burning after the answer, and the group settles
	// out of its drawing state without appending a half-drawn version.
	await session.stop()
	await vi.waitFor(() => {
		const group = session
			.snapshot()
			.visual?.groups.find(
				(item) => item.cardId === 'ada' && item.costumeId === 'uniform',
			)
		expect(group?.drawing).toBeUndefined()
	}, PREPARATION_WAIT)
	expect(
		session
			.snapshot()
			.visual?.groups.find(
				(item) => item.cardId === 'ada' && item.costumeId === 'uniform',
			)?.versions,
	).toHaveLength(1)
})
test('opening a session alone never counts toward production busy, while preparation and the queue do', async () => {
	// Busy accounting contract (session open ≠ production running): the exit
	// confirmation must not fire just because a work page/editor is open.
	// (a) get() alone stays not-busy; (b) an active preparation flips busy
	// on; (c) once preparation settles into the workbench the preparation
	// work itself is finished — busy drops back while the session stays
	// open.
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
	// (c) Preparation settling into the workbench means its own work is
	// done — the draft cards wait for the creator, not actively producing.
	// Busy drops back to false even though the session is still open and
	// the gate blocks progress.
	await preparationDone(session)
	await vi.waitFor(() => expect(hostBusy.get(host)).toBe(false))
	// Finalizing the visual cards lets chapter production onto the work
	// queue: the queue being busy drives busy true again — still
	// independent of whether any session is open.
	const worker = workers.get(a)
	if (!worker) throw new Error('Missing fixture worker')
	worker.hold('write:ch0001')
	await admit(session, a)
	await vi.waitFor(() => expect(hostBusy.get(host)).toBe(true))
	expect((await host.getQueue()).active?.link.workId).toBe(a)
	// Finishing the queue empties the last busy source: not busy again,
	// session still open throughout.
	worker.release('write:ch0001')
	worker.release('write:ch0002')
	await vi.waitFor(() => expect(hostBusy.get(host)).toBe(false))
})
