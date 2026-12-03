import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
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
import { createTestCipher } from '../fixtures/test-cipher'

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
			candidates: async () => {
				await candidates(work.workId, signal, project)
				await project.writeFile(
					'assets/candidate.png',
					new Uint8Array([1, 2, 3]),
				)
				return {
					mainVisuals: ['one', 'two', 'three'].map((id) => ({
						id,
						cachePath: 'assets/candidate.png',
					})),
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
	root = await mkdtemp(join(tmpdir(), 'novelive-series-production-'))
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

test('onReady offers works before later synthesis, shares concurrent preparation, yields confirmation slots and resumes persisted volumes', async () => {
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
	const first = host.get(a)
	const duplicate = host.get(a)
	const later = host.get(b)
	let laterReady = false
	void later.then(
		() => {
			laterReady = true
		},
		() => {},
	)
	await laterEntered.promise
	const initial = await first
	expect(await duplicate).toBe(initial)
	expect(laterReady).toBe(false)
	expect(inactiveWorkIds(await host.getQueue())).toEqual([a])
	await initial.confirm({
		workId: a,
		mainVisualId: 'one',
		supplementalIds: [],
		characters: [],
	})
	await vi.waitFor(async () =>
		expect((await host.getQueue()).active?.link.workId).toBe(a),
	)
	expect(laterReady).toBe(false)
	laterRelease.resolve()
	const second = await later
	expect(second.snapshot().visual).toBeNull()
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
	await initial.continue()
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
	await second.continue()
	await vi.waitFor(async () =>
		expect(
			(await host.getQueue()).inactive.every((item) => item.status === 'done'),
		).toBe(true),
	)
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
	expect((await restarted.getQueue()).inactive).toHaveLength(2)
	expect(requests).toHaveLength(count)
})

test('opening the first work prepares each volume in its own work language', async () => {
	const book = await seed()
	using project = await Project.open(book.projectDir)
	const series = await project.read(projectFiles.series)
	const path = projectFiles.work(series.volumeIds[1], book.workIds[1])
	await project.write(path, { ...(await project.read(path)), language: 'ja' })
	const host = production()
	for (const id of book.workIds) await host.remember(id, book.projectDir)
	await host.get(book.workIds[0])
	await laterEntered.promise
	await vi.waitFor(() => expect(arcsPrompts).toHaveLength(2))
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
		const session = await host.get(id)
		expect(session.snapshot().visual).toBeNull()
		await vi.waitFor(() => expect(worker.count('write:ch0003')).toBe(1))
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
		await vi.waitFor(() => expect(worker.count('write:ch0001')).toBe(1))
		scheduler.dispose()
		await scheduler.idle()
	}
	const host = production()
	for (const id of book.workIds) await host.remember(id, book.projectDir)
	const first = await host.get(a)
	expect(first.snapshot().status).toBe('stopped')
	const sequel = await host.get(b)
	expect(sequel.snapshot()).toMatchObject({ status: 'stopped', chapters: [] })
	expect((await host.getQueue()).inactive).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				link: expect.objectContaining({ workId: b }),
				reason: 'crashed',
			}),
		]),
	)
	expect(requests).toEqual([])
	expect(workers.get(b)?.count('write:ch0003')).toBe(0)
	await first.continue()
	await vi.waitFor(() => expect(worker.count('write:ch0001')).toBe(2))
	worker.release('write:ch0001')
	await vi.waitFor(() => expect(hostBusy.get(host)).toBe(false))
	expect(sequel.snapshot()).toMatchObject({ status: 'stopped', chapters: [] })
	expect(requests).toEqual([])
	await sequel.continue()
	await laterEntered.promise
	await vi.waitFor(() => expect(workers.get(b)?.count('write:ch0003')).toBe(1))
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
	await expect(third.continue()).rejects.toMatchObject({
		code: 'invalid_config',
		message: expect.stringContaining('归来'),
	})
	expect(requests).toEqual([])
	expect(third.snapshot()).toMatchObject({ status: 'stopped', chapters: [] })
	await (await host.get(b)).continue()
	await third.continue()
	await vi.waitFor(() => expect(workers.get(c)?.count('write:ch0005')).toBe(1))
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
	await host.get(workId)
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
	let laterReady = false
	const later = host.get(book.workIds[1])
	void later.then(
		() => {
			laterReady = true
		},
		() => {},
	)
	const first = await host.get(book.workIds[0])
	await laterEntered.promise
	await vi.waitFor(() => expect(hostBusy.get(host)).toBe(false))
	expect(laterReady).toBe(false)
	expect(first.snapshot().phase).toBe('confirm-visual')
	expect(candidates.mock.calls.map(([id]) => id)).toEqual([book.workIds[0]])
	expect(inactiveWorkIds(await host.getQueue())).toEqual([book.workIds[0]])
	await first.confirm({
		workId: book.workIds[0],
		mainVisualId: 'one',
		supplementalIds: [],
		characters: [],
	})
	expect((await later).snapshot().visual).toBeNull()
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
	const first = await host.get(book.workIds[0])
	const input = {
		workId: book.workIds[0],
		mainVisualId: 'one',
		supplementalIds: [],
		characters: [],
	}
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

test('closing while a sequel waits for series approval cancels its unopened gate', async () => {
	const book = await seed()
	const host = production()
	for (const id of book.workIds) await host.remember(id, book.projectDir)
	const later = host.get(book.workIds[1])
	const cancelled = expect(later).rejects.toMatchObject({ code: 'cancelled' })
	await host.get(book.workIds[0])
	await laterEntered.promise
	await vi.waitFor(() => expect(hostBusy.get(host)).toBe(false))
	await host.close()
	await cancelled
	hosts.splice(hosts.indexOf(host), 1)
	expect(candidates.mock.calls.map(([id]) => id)).toEqual([book.workIds[0]])
})

test('closing aborts running visual work and waits for its cleanup before closing the database', async () => {
	const book = await seed()
	const host = production()
	const [first] = book.workIds
	await host.remember(first, book.projectDir)
	const entered = Promise.withResolvers<void>()
	const aborted = Promise.withResolvers<void>()
	const cleanup = Promise.withResolvers<void>()
	candidates.mockImplementationOnce(async (_id, signal, project) => {
		if (!signal || !project) throw new Error('Missing visual job context')
		signal.addEventListener('abort', () => aborted.resolve(), { once: true })
		entered.resolve()
		await cleanup.promise
		expect(project.database.prepare('SELECT 1 AS open').get()).toEqual({
			open: 1,
		})
		signal.throwIfAborted()
	})
	const cancelled = expect(host.get(first)).rejects.toMatchObject({
		code: 'cancelled',
	})
	await entered.promise
	const closed = vi.fn()
	const closing = host.close().then(closed)
	try {
		await vi.waitFor(() => expect(hostBusy.get(host)).toBe(false))
		await aborted.promise
		expect(closed).not.toHaveBeenCalled()
	} finally {
		cleanup.resolve()
	}
	await cancelled
	await closing
	hosts.splice(hosts.indexOf(host), 1)
})

test('first-volume candidate failure rejects the waiting sequel and either work can restart the gate', async () => {
	const book = await seed()
	const [first, later] = book.workIds
	const original = production()
	for (const id of book.workIds) await original.remember(id, book.projectDir)
	await original.get(first)
	await original.close()
	hosts.splice(hosts.indexOf(original), 1)
	candidates.mockClear()

	const host = production()
	const failure = new Error('first visual generation failed')
	candidates.mockImplementationOnce(async () => {
		throw failure
	})
	await expect(host.get(later)).rejects.toBe(failure)
	const retry = host.get(later)
	const owner = await host.get(first)
	expect(owner.snapshot().phase).toBe('confirm-visual')
	await owner.confirm({
		workId: first,
		mainVisualId: 'one',
		supplementalIds: [],
		characters: [],
	})
	expect((await retry).snapshot().visual).toBeNull()
	expect(candidates.mock.calls.map(([id]) => id)).toEqual([first, first])
})

test('refreshing saved settings does not wait for a sequel to finish visual admission', async () => {
	const book = await seed()
	const host = production()
	const [first, later] = book.workIds
	for (const id of book.workIds) await host.remember(id, book.projectDir)
	const pending = host.get(later)
	const ready = vi.fn()
	void pending.then(ready, () => {})
	const owner = await host.get(first)
	await vi.waitFor(() => expect(hostBusy.get(host)).toBe(false))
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
		expect(ready).not.toHaveBeenCalled()
		expect(setModels.mock.calls).toEqual([[first]])
	} finally {
		await owner.confirm({
			workId: first,
			mainVisualId: 'one',
			supplementalIds: [],
			characters: [],
		})
		await pending
		await refresh
	}
})

test('the sequel painter sends only the approved key visual, not a cached candidate', async () => {
	const book = await seed()
	const host = production()
	const [first, later] = book.workIds
	for (const id of book.workIds) await host.remember(id, book.projectDir)
	const owner = await host.get(first)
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
	await expect(host.get(book.workId)).rejects.toMatchObject({ code: 'ENOENT' })
	await project.writeFile(path, body)
	expect((await host.get(book.workId)).snapshot().phase).toBe('confirm-visual')
})
