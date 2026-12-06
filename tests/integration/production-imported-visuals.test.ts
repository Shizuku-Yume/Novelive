import { readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createConfigStore } from '../../packages/creator/src/config'
import {
	type EventEnvelope,
	productionSnapshotEvent,
} from '../../packages/creator/src/contract'
import {
	importFileProject,
	reviseTxtProject,
} from '../../packages/creator/src/import/wizard'
import { Project } from '../../packages/creator/src/project'
import { createProduction } from '../../packages/creator/src/project/production'
import { projectFiles, type Work } from '../../packages/format/src/model'
import { connection } from '../fixtures/cassettes/m1a-synthesis/fixture'
import { configuration } from '../fixtures/cassettes/m1b-gate/fixture'
import {
	isDigestRequest,
	isPreviewSegmentRequest,
	kernelFinishTools,
	kernelRequestText,
	kernelSse,
} from '../fixtures/kernel-sse'
import { ScriptedWorker } from '../fixtures/scheduler/m1b/worker'
import { journeyEpub, journeyTitle } from '../fixtures/source/polish-journey'
import { tempdir } from '../fixtures/tempdir'
import { createTestCipher } from '../fixtures/test-cipher'

/**
 * EPUB-imported illustrations in the visual workbench (visual-direction
 * task 06; the successor of the confirm-point-1 imported-illustrations
 * lane this file originally pinned): the crop pass turns a selected EPUB
 * illustration into per-character full-body/face references, and the
 * costume batch's first candidate for a crop-bearing character is the
 * `costume-epub-<hash>` edit — journaled with `source: 'epub'` inside the
 * character's costume group, never anywhere near the style lane. The
 * singular main visual the new flow draws after style finalize is a fresh
 * paint under `assets/style/` — imported illustration bytes can never
 * surface there. This file proves:
 *
 *  a. redrawCandidates on the epub-bearing costume group appends a new
 *     version whose redrawn candidates are all `source: 'redraw'` while
 *     the journaled epub entries stay byte-untouched in their original
 *     version (the redraw lane never re-edits an imported design), and
 *     the emitted production.snapshot validates against the contract;
 *  b. peekPreparation — the bible page's probe — reports not-running once
 *     the preparation completes even though the finished preparation
 *     object outlives its completion in the host map (running:true only
 *     while genuinely in flight);
 *  c. journey finding F2: preparation completes, the service closes, the
 *     work reopens — the workbench snapshot repopulates with the same
 *     versions and epub candidates at zero cost (everything journaled),
 *     a second production.snapshot event carries the populated visual,
 *     and the card-finalize → production-start lane completes without
 *     repainting a single candidate.
 *
 * The seam mirrors production-reopen-gate: pipeline/art/visual-workbench
 * mocked at the batch level (the costume batch writes the real layout —
 * `costume-epub-<hash>` first when the illustration reference is passed,
 * plain `costume-N` otherwise), real createProduction + importFileProject
 * + EPUB extraction + crop pass, real sqlite journal, synthetic provider
 * fetch answering preview/synthesis/crop-boxing runs. `autoFinalize` is
 * off in every seeded work (the default): preparation ends with cards in
 * draft and chapter production uncommitted — the workbench's honest
 * waiting state — and the tests drive the finalize commands explicitly.
 */

const workers = new Map<string, ScriptedWorker>()
const costumeBatch = vi.fn<(workId: string) => void | Promise<void>>()
const redrawBatch = vi.fn<() => void | Promise<void>>()
const styleSampleBatch = vi.fn<() => void | Promise<void>>()
const mainVisualDraw = vi.fn<() => void | Promise<void>>()

async function candidateBytes(generation: number, seed: number) {
	return sharp({
		create: {
			width: 8,
			height: 8,
			channels: 3,
			background: {
				r: (seed * 20) % 255,
				g: (generation * 40) % 255,
				b: seed,
			},
		},
	})
		.png()
		.toBuffer()
}

vi.mock('../../packages/creator/src/pipeline/art/visual-workbench', () => ({
	drawCostumeBatch: async (
		ctx: {
			project: Project
			options: { signal?: AbortSignal }
		},
		_bible: unknown,
		character: { id: string },
		costume: { id: string },
		options?: { count?: number; illustration?: { cachePath: string } },
	) => {
		await costumeBatch(batchWorkId)
		ctx.options.signal?.throwIfAborted()
		const generation = costumeBatch.mock.calls.filter(
			([id]) => id === batchWorkId,
		).length
		const count = options?.count ?? 3
		const candidates: { cachePath: string }[] = []
		for (const index of Array.from({ length: count }, (_, i) => i + 1)) {
			// The real batch's EPUB lane: with an illustration identity
			// reference the first candidate is a costume-epub edit (content
			// key hashes the illustration — the hash itself is irrelevant
			// here, the lane marker is what the session reads).
			const name =
				index === 1 && options?.illustration
					? `costume-epub-deadbeef${index}.webp`
					: `costume-${index}.webp`
			const cachePath = `candidates/characters/${character.id}/${costume.id}/${name}`
			try {
				await ctx.project.readFile(cachePath)
			} catch {
				await ctx.project.writeFile(
					cachePath,
					await candidateBytes(generation, index),
				)
			}
			candidates.push({ cachePath })
		}
		return { candidates, failed: 0 }
	},
	redrawCostumeBatch: async (
		ctx: {
			project: Project
			options: { signal?: AbortSignal }
		},
		_bible: unknown,
		character: { id: string },
		costume: { id: string },
		input: { count: number; version: number; baseCachePath: string },
	) => {
		await redrawBatch()
		ctx.options.signal?.throwIfAborted()
		const generation = redrawBatch.mock.calls.length
		const candidates: { cachePath: string }[] = []
		for (const index of Array.from({ length: input.count }, (_, i) => i + 1)) {
			const cachePath = `candidates/characters/${character.id}/${costume.id}/redraw-v${input.version}-${index}.webp`
			try {
				await ctx.project.readFile(cachePath)
			} catch {
				await ctx.project.writeFile(
					cachePath,
					await candidateBytes(generation, index + 10),
				)
			}
			candidates.push({ cachePath })
		}
		return { candidates, failed: 0 }
	},
	drawStyleSampleBatch: async (
		ctx: {
			project: Project
			options: { signal?: AbortSignal }
		},
		_bible: unknown,
		input: {
			version: number
			count: number
			note?: string
			baseCachePath?: string
		},
	) => {
		await styleSampleBatch()
		ctx.options.signal?.throwIfAborted()
		const generation = styleSampleBatch.mock.calls.length
		const candidates: { cachePath: string }[] = []
		for (const index of Array.from({ length: input.count }, (_, i) => i + 1)) {
			const id = `00000000000${index}`.slice(-12)
			const cachePath = `candidates/style/sample/v${input.version}/${id}.webp`
			try {
				await ctx.project.readFile(cachePath)
			} catch {
				await ctx.project.writeFile(
					cachePath,
					await candidateBytes(generation, index + 40),
				)
			}
			candidates.push({ cachePath })
		}
		return { candidates, failed: 0 }
	},
	// session.ts resolves the main visual path through the same seam before
	// drawing (and again when probing on reopen): a mock factory without the
	// path export makes the job throw before the draw is ever reached. The
	// resolution mirrors the real one's deterministic outcome for this
	// fixture's shape — the seeded style entry is work-level, so the owner
	// hierarchy collapses to the project root and the singular visual lands
	// at the same `assets/style/main-visual.webp` the mocked draw writes.
	mainVisualPath: async () => 'assets/style/main-visual.webp',
	drawMainVisual: async (ctx: {
		project: Project
		options: { signal?: AbortSignal }
	}) => {
		await mainVisualDraw()
		ctx.options.signal?.throwIfAborted()
		const cachePath = 'assets/style/main-visual.webp'
		try {
			await ctx.project.readFile(cachePath)
			return { cachePath }
		} catch {
			// fall through to the paint below
		}
		await ctx.project.writeFile(
			cachePath,
			await candidateBytes(mainVisualDraw.mock.calls.length, 99),
		)
		return { cachePath }
	},
}))

vi.mock('../../packages/creator/src/project/production-worker', () => ({
	productionModels: async () => ({
		organizer: connection,
		director: connection,
		image: { concurrency: 1 },
	}),
	productionBible: async () => ({
		art: {
			style: { id: 'style', status: 'candidate', description: 'Candidate' },
			characters: [adaCharacter],
		},
	}),
	chapterWorker: (_project: Project, _volumeId: string, work: Work) => ({
		art: () => ({}),
		worker: workers.get(work.workId),
		setModels: () => {},
		setWork: () => {},
	}),
}))

// The bible carries ada as a major character first seen in the work's
// first chapter with one costume, so the workbench registers her card,
// the crop pass closes its character id set around her, and her costume
// group is where the epub candidate lands.
const adaCharacter = {
	id: 'ada',
	status: 'candidate' as const,
	name: 'Ada',
	aliases: [],
	major: true,
	firstSeenChapter: 'ch0001',
	costumes: [{ id: 'uniform', description: '蓝色制服' }],
}

let root: string
let hosts: ReturnType<typeof createProduction>[]
let requests: string[]
let events: EventEnvelope[]
/** The work id the mocked batches attribute their invocations to: the
 * paint context carries no work identity, and this seam's book is
 * single-work. */
let batchWorkId = ''
/** One-shot gate the next preview response waits behind: the deterministic
 * "preparation genuinely in flight" window for the probe test. */
let holdNextPreview: Promise<void> | undefined
/** 下一次框选请求返回空 sightings（装饰性上传认不出书中角色）。 */
let cropEmptySightings = false
let cropRequests = 0

beforeEach(async () => {
	root = await tempdir('novelive-imported-visuals-')
	hosts = []
	requests = []
	events = []
	batchWorkId = ''
	holdNextPreview = undefined
	cropEmptySightings = false
	cropRequests = 0
	costumeBatch.mockReset()
	redrawBatch.mockReset()
	styleSampleBatch.mockReset()
	mainVisualDraw.mockReset()
})
afterEach(async () => {
	for (const host of hosts) await host.close()
	workers.clear()
	await rm(root, { recursive: true, force: true })
})

/** Provider responder: preparation preview/digest/arcs, plus the crop
 * pass's submit_crops for the selected character illustration — one
 * character, full-body and face boxes on the normalized grid. */
const synthetic: typeof fetch = async (input, init) => {
	const body = await new Request(input, init).json()
	const prompt = kernelRequestText(body)
	const tools = kernelFinishTools(body)
	requests.push(prompt)
	if (tools.includes('submit_crops')) {
		// 只有书中插图里认得出角色：视觉想法的装饰性上传（封面/场景
		// 参考）框不出任何书中角色——这正是裁切把上传分成人物参考与
		// 画风参考两条车道的输入。哪些输入图认不出角色由测试按图序
		// 指定：裁切按输入逐张请求，请求顺序即输入顺序（插图在前、
		// 上传在后）。
		cropRequests += 1
		const empty = cropEmptySightings && cropRequests > 1
		return kernelSse('submit_crops', {
			colorMode: 'color',
			characters: empty
				? []
				: [
						{
							characterId: 'ada',
							body: { ymin: 100, xmin: 250, ymax: 933, xmax: 800 },
							face: { ymin: 117, xmin: 325, ymax: 350, xmax: 675 },
							confidence: 0.9,
						},
					],
		})
	}
	if (isPreviewSegmentRequest(body)) {
		// The probe test arms a one-shot gate: the first preview response
		// waits behind it, pinning the shared preparation genuinely in
		// flight for the running:true observation.
		const gate = holdNextPreview
		holdNextPreview = undefined
		if (gate) await gate
		return kernelSse('submit_preview', {
			summary: 'Arrival',
			characters: [
				{
					name: 'Ada',
					aliases: [],
					description: 'The traveler.',
					evidence: [
						/^\[(\S+)\] /m.exec(kernelRequestText(body))?.[1] ?? '',
					].filter(Boolean),
				},
			],
			locations: [],
			timelineNotes: [],
			foreshadowingHints: [],
		})
	}
	if (tools.includes('submit_importance_verdicts'))
		return kernelSse('submit_importance_verdicts', {
			verdicts: [{ id: 'ada', keep: true, reason: 'Point of view.' }],
		})
	if (tools.includes('submit_entity_card'))
		return kernelSse('submit_entity_card', {
			aliases: [],
			description: 'Ada the traveler.',
			evidence: [],
			relations: [],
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

async function production() {
	const config = createConfigStore(
		join(root, 'profile'),
		createTestCipher(),
		true,
	)
	// The crop pass resolves its vision connection through the real config
	// (the illustration-screening role): the fixture configuration fills
	// every slot, and the visual slot carries the vision capability the
	// role requires.
	await config.update(configuration)
	const host = createProduction(
		join(root, 'profile'),
		config,
		{ mode: 'record', directory: join(root, 'cassettes'), fetch: synthetic },
		(event) => events.push(event),
		() => {},
		{ tokens: 2_000_000, images: 50 },
	)
	hosts.push(host)
	return host
}

/** The journey book: a two-chapter EPUB with exactly two inline
 * illustrations (one character design, one decorative), imported through
 * the real wizard path. The character illustration is selected in the
 * wizard so the crop pass runs over it. */
async function seed() {
	const sourcePath = join(root, 'journey.epub')
	await writeFile(sourcePath, await journeyEpub())
	const imported = await importFileProject({
		sourcePath,
		folder: root,
		title: journeyTitle,
		encoding: 'utf-8',
	})
	if (imported.status !== 'ready') throw new Error('Expected ready')
	await reviseTxtProject(imported.projectDir, imported.layout, [
		'illustration-1',
	])
	for (const id of imported.workIds) workers.set(id, new ScriptedWorker())
	return imported
}

/** Snapshots of this work the host published, in emission order. */
function snapshotEvents(workId: string) {
	return events.flatMap((envelope) => {
		const { event } = envelope
		if (!productionSnapshotEvent.check(event)) return []
		if (event.payload.workId !== workId) return []
		return [event.payload]
	})
}

/** Run preparation to completion, then finalize the style card — the
 * creator action that unleashes the first costume batch in the
 * autoFinalize-off shape (spec: 画风定稿才画造型候选). The batch paints
 * the epub-bearing costume group asynchronously; the helper settles once
 * the epub candidate is journaled. Returns with the character card still
 * draft and chapter production uncommitted. */
async function prepareToWorkbench() {
	const book = await seed()
	const [workId] = book.workIds
	batchWorkId = workId
	const host = await production()
	await host.remember(workId, book.projectDir)
	const session = await host.get(workId)
	await session.start()
	await vi.waitFor(
		() => expect(session.snapshot().preparation?.status).toBe('done'),
		{ timeout: 15_000 },
	)
	// autoFinalize is off: preparation ends with every card in draft and
	// not one costume candidate painted. Finalizing the style card is the
	// explicit creator action that triggers the first costume batch —
	// exactly the workbench flow the migrated assertions pin.
	expect(
		session.snapshot().visual?.cards.every((card) => card.status === 'draft'),
	).toBe(true)
	await session.finalizeCard({ workId, cardId: 'style' })
	await vi.waitFor(
		() =>
			expect(
				(session.snapshot().visual?.groups ?? []).some((group) =>
					group.versions.some((version) =>
						version.candidates.some((candidate) => candidate.source === 'epub'),
					),
				),
			).toBe(true),
		{ timeout: 10_000 },
	)
	return { book, workId, host, session }
}

test('redrawing on the epub-bearing costume group appends a redraw version and keeps the epub history untouched', async () => {
	const { workId, session } = await prepareToWorkbench()
	const visual = session.snapshot().visual
	if (!visual) throw new Error('Expected the populated workbench')
	// The EPUB lane in the new shape: the crop-bearing character's costume
	// group carries exactly one candidate with source 'epub' — the batch's
	// costume-epub edit — inside version 1; every other candidate is the
	// plain generated batch.
	const group = visual.groups.find((entry) =>
		entry.versions.some((version) =>
			version.candidates.some((candidate) => candidate.source === 'epub'),
		),
	)
	if (!group) throw new Error('Expected the epub-bearing costume group')
	expect(group.cardId).toBe('ada')
	const [first] = group.versions
	const epubCandidates = first.candidates.filter(
		(candidate) => candidate.source === 'epub',
	)
	expect(epubCandidates).toHaveLength(1)
	// The snapshot rewrites cachePath into the content-addressed cache copy
	// (`production/<sha256>.webp`) for the serving layer — the epub lane
	// marker is the journaled `source: 'epub'` field (the durable record),
	// never the display path, so the copy carries no lane signal.
	expect(epubCandidates[0].cachePath).toMatch(/^production\/[a-f0-9]+\.webp$/)
	expect(epubCandidates[0].source).toBe('epub')
	// The epub edit lives in the deterministic candidates/ lane of the
	// generated batch layout — it is a generated image derived from the
	// illustration, never the imported file itself: nothing under
	// source/imports surfaces as a candidate anywhere in the workbench.
	for (const entry of visual.groups)
		for (const version of entry.versions)
			for (const candidate of version.candidates)
				expect(candidate.cachePath.startsWith('source/')).toBe(false)
	// The singular main visual is the one thing the style lane draws on
	// finalize: it lives in the generated assets/style lane — never an
	// imported illustration path, never the EPUB lane's cache layout. The
	// snapshot cachePath is the cache copy; the on-disk file keeps the
	// deterministic project path downstream consumers read.
	expect(visual.mainVisual?.cachePath).toMatch(/^production\/[a-f0-9]+\.webp$/)

	// The redraw command runs on the epub-bearing group based on the epub
	// candidate itself. The redrawn version appends; the journaled epub
	// entry is never re-edited, only referenced as the base.
	const baseIndex = epubCandidates[0].candidateIndex
	const eventsBefore = snapshotEvents(workId).length
	const result = await session.redrawCandidates({
		workId,
		cardId: group.cardId,
		costumeId: group.costumeId,
		baseVersion: first.version,
		baseCandidateIndex: baseIndex,
		note: '照着插图再画一版',
		count: 2,
	})
	// The command answers immediately with the drawing flag; the repaint
	// settles asynchronously behind it.
	const resultGroup = result.visual?.groups.find(
		(entry) =>
			entry.cardId === group.cardId && entry.costumeId === group.costumeId,
	)
	expect(resultGroup?.drawing).toBe(true)
	await vi.waitFor(
		() => {
			const settled = session
				.snapshot()
				.visual?.groups.find(
					(entry) =>
						entry.cardId === group.cardId &&
						entry.costumeId === group.costumeId,
				)
			expect(settled?.versions.length).toBe(2)
			expect(settled?.drawing).toBeUndefined()
		},
		{ timeout: 10_000 },
	)
	const after = session.snapshot().visual
	const settledGroup = after?.groups.find(
		(entry) =>
			entry.cardId === group.cardId && entry.costumeId === group.costumeId,
	)
	if (!settledGroup) throw new Error('Expected the settled costume group')
	const [original, redrawn] = settledGroup.versions
	// The epub history is untouched: version 1 still carries exactly the
	// same epub candidate at the same deterministic path.
	const originalEpub = original.candidates.filter(
		(candidate) => candidate.source === 'epub',
	)
	expect(originalEpub).toHaveLength(1)
	expect(originalEpub[0].cachePath).toBe(epubCandidates[0].cachePath)
	// The new version is redraw-only: every candidate journaled as redraw,
	// the note and base pointer recording the epub candidate it derived
	// from — the merge never re-tags an epub entry as redrawn and never
	// duplicates it into the new version.
	expect(redrawn.version).toBe(2)
	expect(redrawn.note).toBe('照着插图再画一版')
	expect(redrawn.base).toEqual({
		version: first.version,
		candidateIndex: baseIndex,
	})
	expect(redrawn.candidates).toHaveLength(2)
	for (const candidate of redrawn.candidates)
		expect(candidate.source).toBe('redraw')
	expect(
		redrawn.candidates.some(
			(candidate) => candidate.cachePath === epubCandidates[0].cachePath,
		),
	).toBe(false)
	// Every production.snapshot emitted for this work validates against the
	// wire contract — the frame the workbench page renders from.
	await vi.waitFor(() =>
		expect(snapshotEvents(workId).length).toBeGreaterThan(eventsBefore),
	)
	for (const payload of snapshotEvents(workId))
		expect(
			productionSnapshotEvent.check({
				type: 'production.snapshot',
				payload,
			}),
		).toBe(true)
})

test('the bible preparation probe reports done once preparation completes, running only in flight', async () => {
	const book = await seed()
	const [workId] = book.workIds
	batchWorkId = workId
	const host = await production()
	await host.remember(workId, book.projectDir)
	const session = await host.get(workId)
	// Nothing launched: no preparation object exists, the probe reports
	// undefined (the bible page renders no banner).
	expect(await host.peekPreparation(workId)).toBeUndefined()
	// Mid-flight — a preview unit genuinely in the air: the first preview
	// response is held behind the one-shot gate, so the shared preparation
	// run is provably unsettled when the probe is read.
	const previewHeld = Promise.withResolvers<void>()
	holdNextPreview = previewHeld.promise
	await session.start()
	try {
		await vi.waitFor(() => expect(requests.length).toBeGreaterThan(0))
		expect(await host.peekPreparation(workId)).toEqual({ running: true })
	} finally {
		previewHeld.resolve()
	}
	// The preparation object is never evicted on success — it outlives its
	// completion for the session's own reuse. Once the run completes the
	// probe must report NOT running (done carries no detail), or the bible
	// banner never clears while the app lives.
	await vi.waitFor(
		() => expect(session.snapshot().preparation?.status).toBe('done'),
		{ timeout: 15_000 },
	)
	const done = await host.peekPreparation(workId)
	expect(done).toBeDefined()
	expect(done?.running).toBe(false)
})

test('reopening after a completed preparation repopulates the workbench with the same versions and epub candidates at zero cost (F2)', async () => {
	const { book, workId, host } = await prepareToWorkbench()
	// The crop pass ran in-session: its verdicts and the candidate versions
	// are journaled, so the restart restores the exact same workbench at
	// zero cost. Capture the first generation's shape before closing.
	const before = snapshotEvents(workId)
	expect(before.length).toBeGreaterThan(0)
	const count = requests.length
	const batches = costumeBatch.mock.calls.length
	await host.close()
	hosts.splice(hosts.indexOf(host), 1)

	const reopened = await production()
	await reopened.remember(workId, book.projectDir)
	const session = await reopened.get(workId)
	// F2's observation: the FIRST snapshot the reopened session serves is
	// the admission emit — rebuilding is not a session-open cost, the
	// workbench state is already the SQLite truth. What the reopen must
	// never do is paint or call a model.
	const visual = session.snapshot().visual
	if (!visual) throw new Error('Expected the repopulated workbench')
	expect(session.snapshot().preparation?.status).toBe('done')
	// Same versions: the journaled candidate rows the first generation
	// wrote are exactly what the repopulated snapshot carries.
	const group = visual.groups.find((entry) =>
		entry.versions.some((version) =>
			version.candidates.some((candidate) => candidate.source === 'epub'),
		),
	)
	if (!group) throw new Error('Expected the epub-bearing group after reopen')
	expect(group.versions).toHaveLength(1)
	const epub = group.versions[0].candidates.filter(
		(candidate) => candidate.source === 'epub',
	)
	expect(epub).toHaveLength(1)
	expect(epub[0].cachePath).toMatch(/^production\/[a-f0-9]+\.webp$/)
	// The reopened workbench repopulates the exact card states the first
	// generation latched: style final (finalizing nothing on reopen), ada
	// still draft — the first-chapter gate honestly closed, chapter rows
	// uncommitted.
	expect(visual.cards.find((card) => card.cardId === 'style')?.status).toBe(
		'final',
	)
	expect(visual.cards.find((card) => card.cardId === 'ada')?.status).toBe(
		'draft',
	)
	expect(visual.gates).toEqual({ styleFinal: true, firstChapterReady: false })
	// host.close awaits every tracked job — after it, no late paint or
	// request can still be in flight from the reopen.
	await reopened.close()
	hosts.splice(hosts.indexOf(reopened), 1)
	// Zero-cost contract: not one provider request, not one batch burned
	// by reopening.
	expect(requests.length).toBe(count)
	expect(costumeBatch.mock.calls.length).toBe(batches)

	// The repopulated workbench is genuinely interactive after a fresh
	// open: finalizing the character card installs the costume candidates
	// and the first-chapter gate flips production on — no candidate
	// repainted anywhere. The singular main visual already rides the
	// repopulated snapshot: a fresh generated paint from the first
	// generation, never an imported illustration path.
	const third = await production()
	await third.remember(workId, book.projectDir)
	const session2 = await third.get(workId)
	expect(session2.snapshot().visual?.mainVisual?.cachePath).toMatch(
		/^production\/[a-f0-9]+\.webp$/,
	)
	await session2.finalizeCard({ workId, cardId: 'ada' })
	const worker = workers.get(workId)
	if (!worker) throw new Error('Missing fixture worker')
	await vi.waitFor(() => expect(worker.count('write:ch0001')).toBe(1), {
		timeout: 15_000,
	})
	expect(session2.snapshot().visual?.gates).toEqual({
		styleFinal: true,
		firstChapterReady: true,
	})
	// The finalizes repainted no candidate: the batch count is untouched,
	// and the only new provider traffic is the text preparation nothing —
	// finalizing is installation, not generation.
	expect(costumeBatch.mock.calls.length).toBe(batches)
	const installed = session2
		.snapshot()
		.visual?.groups.find((entry) => entry.cardId === 'ada')
	expect(installed?.current).toBeDefined()
})

test('finalizing with visual-idea uploads confirms references into assets/style/local/ and never at the source paths', async () => {
	// spec「导出作品包不带用户上传的原图」：视觉想法拖入的参考图落在
	// source/references/visual-NN（原文可随包导出），定稿必须把上传复制
	// 进 assets/style/local/（导出始终跳过）并改写引用——确认的
	// references 里一个 source/references/visual- 路径都不留。
	const sourcePath = join(root, 'journey.epub')
	await writeFile(sourcePath, await journeyEpub())
	const upload = join(root, 'creator-upload.png')
	await writeFile(
		upload,
		await sharp({
			create: { width: 2, height: 2, channels: 3, background: '#406080' },
		})
			.png()
			.toBuffer(),
	)
	const imported = await importFileProject({
		sourcePath,
		folder: root,
		title: journeyTitle,
		encoding: 'utf-8',
	})
	if (imported.status !== 'ready') throw new Error('Expected ready')
	await reviseTxtProject(
		imported.projectDir,
		imported.layout,
		['illustration-1'],
		undefined,
		undefined,
		{ references: [upload] },
	)
	for (const id of imported.workIds) workers.set(id, new ScriptedWorker())
	const [workId] = imported.workIds
	batchWorkId = workId
	const host = await production()
	await host.remember(workId, imported.projectDir)
	const session = await host.get(workId)
	// 裁切索引对这张上传没有任何角色 sighting：它是装饰性参考图，
	// 按画风参考候选进确认条目（合成响应按请求序返回空 sightings——
	// 插图在前、上传在后）。
	cropEmptySightings = true
	await session.start()
	await vi.waitFor(
		() => expect(session.snapshot().preparation?.status).toBe('done'),
		{ timeout: 15_000 },
	)
	using project = await Project.open(imported.projectDir)
	await session.finalizeCard({ workId, cardId: 'style' })
	await vi.waitFor(
		() =>
			expect(
				session.snapshot().visual?.cards.find((card) => card.cardId === 'style')
					?.status,
			).toBe('final'),
		{ timeout: 10_000 },
	)
	const seriesDocument = await project
		.read(projectFiles.style({ level: 'series' }))
		.catch(() => undefined)
	const {
		volumeIds: [volumeId],
	} = await project.read(projectFiles.series)
	const workDocument = await project
		.read(projectFiles.style({ level: 'work', volumeId, workId }))
		.catch(() => undefined)
	const confirmed =
		seriesDocument?.entries.find((entry) => entry.status === 'confirmed') ??
		workDocument?.entries.find((entry) => entry.status === 'confirmed')
	if (!confirmed?.references?.length)
		throw new Error('Expected confirmed style references')
	const paths = confirmed.references.map(({ path }) => path)
	// 上传的引用指向 assets/style/local/ 下的内容寻址复制，标记 origin
	// 'original'；source/references/visual- 路径一个不留。插图副本不是
	// 用户上传，保持原路径引用。
	expect(
		paths.some((path) => path.startsWith('source/references/visual-')),
	).toBe(false)
	const localized = confirmed.references.filter((reference) =>
		reference.path.startsWith('assets/style/local/visual-'),
	)
	expect(localized).toHaveLength(1)
	expect(localized[0].origin).toBe('original')
	expect(await project.readFile(localized[0].path)).toEqual(
		await readFile(upload),
	)
	expect(paths).toContain('source/references/illustration-1.png')
	// 重跑幂等：再次定稿不新增复制、引用路径不变。
	const before = await readdir(join(imported.projectDir, 'assets/style/local'))
	await session.finalizeCard({ workId, cardId: 'style' })
	expect(
		await readdir(join(imported.projectDir, 'assets/style/local')),
	).toEqual(before)
})
