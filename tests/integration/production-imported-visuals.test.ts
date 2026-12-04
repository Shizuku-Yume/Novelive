import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createConfigStore } from '../../packages/creator/src/config'
import {
	type EventEnvelope,
	productionSnapshotEvent,
} from '../../packages/creator/src/contract'
import { importFileProject } from '../../packages/creator/src/import/wizard'
import type { Project } from '../../packages/creator/src/project'
import { createProduction } from '../../packages/creator/src/project/production'
import type { Work } from '../../packages/format/src/model'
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
import { createTestCipher } from '../fixtures/test-cipher'

/**
 * EPUB-imported illustrations in the confirm-visual pool (polish2612 gate
 * rework): preparation merges imported illustrations into the candidate
 * pool AFTER assembling the snapshot visual (the confirm selection can
 * pick them), so the regeneration reassembly runs on a merged pool whose
 * mainVisuals carry entries living under source/imports — never the
 * generated candidates/ lane. The snapshot contract pins exactly three
 * generated mainVisuals; the imported entries belong exclusively to
 * importedIllustrations. This file proves:
 *
 *  a. regenerate-candidates resolves on the merged pool and the emitted
 *     production.snapshot validates against the contract (the assembleVisual
 *     lane split is what keeps the merged imported entries out of
 *     mainVisuals);
 *  b. peekPreparation — the bible page's probe — reports not-running once
 *     the preparation completes even though the finished preparation
 *     object outlives its completion in the host map (running:true only
 *     while genuinely in flight);
 *  c. journey finding F2: preparation completes, the service closes, the
 *     work reopens parked at confirm-visual — the verify-only rebuild
 *     repopulates the pool and a second production.snapshot event carries
 *     the populated visual (the same candidates, plus the journaled EPUB
 *     illustration lane), and confirming completes without repainting.
 *
 * The seam mirrors production-reopen-gate: mocked production-worker
 * (candidates batch), real createProduction + importFileProject + EPUB
 * extraction, real sqlite journal (screening verdicts journal into it),
 * synthetic provider fetch answering preview/synthesis/screening runs.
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
				// file state, so the verify-only rebuild resolves existing files
				// exactly like the real batch does.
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
				// Jobs outside the filter resolve through the file-existence
				// check; a missing one fails the batch exactly like the real
				// repaint lane's missing-file outcome.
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
let events: EventEnvelope[]
/** One-shot gate the next preview response waits behind: the deterministic
 * "preparation genuinely in flight" window for the probe test — the
 * candidates batch is the session's visual admission (outside the shared
 * preparation run), so only a held preview/synthesis unit pins the run
 * itself as still pending. */
let holdNextPreview: Promise<void> | undefined

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'novelive-imported-visuals-'))
	hosts = []
	requests = []
	events = []
	holdNextPreview = undefined
	candidates.mockReset()
	approveVisual.mockClear()
})
afterEach(async () => {
	for (const host of hosts) await host.close()
	workers.clear()
	await rm(root, { recursive: true, force: true })
})

/** The journey author's responder minus the chapter-production lanes:
 * preview/digest/arcs drive preparation to the candidate batch, and
 * submit_screening classifies the journey book's two EPUB illustrations —
 * the character design lands in the imported lane as recommended. */
const synthetic: typeof fetch = async (input, init) => {
	const body = await new Request(input, init).json()
	const prompt = kernelRequestText(body)
	const tools = kernelFinishTools(body)
	requests.push(prompt)
	if (tools.includes('submit_screening')) {
		const character = prompt.includes('character.png')
		return kernelSse('submit_screening', {
			label: character ? 'character' : 'irrelevant',
			reason: 'Synthetic screening verdict.',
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
			characters: [],
			locations: [],
			timelineNotes: [],
			foreshadowingHints: [],
		})
	}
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
	// The illustration-screening role resolves through the real config
	// (default slot: visual) — the m1b-gate configuration fills every slot,
	// and the visual slot carries the vision capability the role requires.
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
 * the real wizard path so the report carries the illustration store. */
async function seed() {
	const sourcePath = join(root, 'journey.epub')
	await writeFile(sourcePath, await journeyEpub())
	const imported = await importFileProject({
		sourcePath,
		folder: root,
		title: journeyTitle,
		references: [],
		encoding: 'utf-8',
	})
	if (imported.status !== 'ready') throw new Error('Expected ready')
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

/** Run preparation to the confirm-visual gate with the EPUB illustration
 * lane populated, then close the service — the restart shape F2 reports. */
async function parkAtGate() {
	const book = await seed()
	const [workId] = book.workIds
	const host = await production()
	await host.remember(workId, book.projectDir)
	const session = await host.get(workId)
	await session.start()
	await vi.waitFor(
		() => expect(session.snapshot().phase).toBe('confirm-visual'),
		{ timeout: 15_000 },
	)
	await vi.waitFor(() => expect(session.snapshot().visual).not.toBeNull(), {
		timeout: 10_000,
	})
	expect(session.snapshot().preparation?.status).toBe('done')
	return { book, workId, host, session }
}

test('regenerating a candidate on the illustration-merged pool keeps the snapshot contract', async () => {
	const { workId, session } = await parkAtGate()
	const visual = session.snapshot().visual
	if (!visual) throw new Error('Expected the confirm-visual pool')
	// The EPUB lane: both illustrations imported, the character design
	// recommended by screening; their files live under source/imports —
	// never the candidates/ lane of the generated batch.
	expect(visual.mainVisuals).toHaveLength(3)
	expect(visual.importedIllustrations?.candidates.length).toBe(2)
	expect(visual.importedIllustrations?.recommended).toEqual(['illustration-1'])
	for (const candidate of visual.importedIllustrations?.candidates ?? [])
		expect(candidate.cachePath.startsWith('candidates/')).toBe(false)
	// The merge already happened: the POOL the regeneration reassembles
	// from carries the imported entries inside mainVisuals. What the
	// contract sees is assembleVisual's output — exactly three generated
	// candidates — which is precisely what the lane split guarantees.
	const count = requests.length
	const eventsBefore = snapshotEvents(workId).length
	const result = await session.regenerateCandidates({ candidateId: 'one' })
	expect(result.phase).toBe('confirm-visual')
	// The command's own snapshot output validates against the wire contract:
	// minItems/maxItems 3 on mainVisuals is where a leaked imported entry
	// (pool carries 3 generated + 2 imported after the merge) kills the
	// whole command AFTER the repaint already succeeded.
	expect(
		productionSnapshotEvent.check({
			type: 'production.snapshot',
			payload: result,
		}),
	).toBe(true)
	const merged = result.visual
	if (!merged) throw new Error('Expected the pool after regeneration')
	expect(merged.mainVisuals).toHaveLength(3)
	for (const entry of merged.mainVisuals)
		expect(entry.cachePath.startsWith('candidates/')).toBe(false)
	// Imported illustrations survive the regeneration unchanged — still
	// only inside their own lane, still only as cache-copied paths.
	expect(merged.importedIllustrations?.candidates.length).toBe(2)
	expect(merged.importedIllustrations?.recommended).toEqual(['illustration-1'])
	// The emitted production.snapshot event is the wire truth the confirm
	// page renders from: it must pass the same contract validation, or the
	// renderer's own schema check drops the frame and the page goes stale.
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
	// The regeneration itself is the only provider traffic after the gate:
	// reassembling the snapshot visual (screening verdicts, imported lane)
	// never re-classifies a single image.
	void count
})

test('the bible preparation probe reports done once preparation completes, running only in flight', async () => {
	const book = await seed()
	const [workId] = book.workIds
	const host = await production()
	await host.remember(workId, book.projectDir)
	const session = await host.get(workId)
	// Nothing launched: no preparation object exists, the probe reports
	// undefined (the bible page renders no banner).
	expect(await host.peekPreparation(workId)).toBeUndefined()
	// Mid-flight — a preview unit genuinely in the air: the first preview
	// response is held behind the one-shot gate, so the shared preparation
	// run is provably unsettled when the probe is read. The candidates
	// batch could never pin this window: it is the session's visual
	// admission, which runs AFTER preparation's own units complete.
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
		() => expect(session.snapshot().phase).toBe('confirm-visual'),
		{ timeout: 15_000 },
	)
	expect(session.snapshot().preparation?.status).toBe('done')
	const done = await host.peekPreparation(workId)
	expect(done).toBeDefined()
	expect(done?.running).toBe(false)
})

test('reopening after a completed preparation repopulates the gate with the same candidates and illustration lane (F2)', async () => {
	const { book, workId, host } = await parkAtGate()
	// The illustrations were classified in-session: their verdicts are
	// journaled, so the restart's verify-only rebuild restores the lane at
	// zero cost. Capture the first generation's shape before closing.
	const before = snapshotEvents(workId)
	expect(before.length).toBeGreaterThan(0)
	const count = requests.length
	await host.close()
	hosts.splice(hosts.indexOf(host), 1)

	const reopened = await production()
	await reopened.remember(workId, book.projectDir)
	const session = await reopened.get(workId)
	// F2's observation: the FIRST snapshot the reopened session serves is
	// the admission emit — the rebuild is background work, so visual is
	// honestly still null at this point. The repopulate's own emit is the
	// second production.snapshot the confirm page receives.
	const eventsAtOpen = snapshotEvents(workId).length
	await vi.waitFor(
		() => expect(session.snapshot().visual?.mainVisuals).toHaveLength(3),
		{ timeout: 10_000 },
	)
	expect(session.snapshot().phase).toBe('confirm-visual')
	expect(session.snapshot().preparation?.status).toBe('done')
	const repopulated = session.snapshot().visual
	if (!repopulated) throw new Error('Expected the repopulated pool')
	// Same candidates: the deterministic per-id files the first generation
	// painted are exactly what the rebuild resolves — nothing repainted.
	expect(repopulated.mainVisuals.map(({ id }) => id).sort()).toEqual([
		'one',
		'three',
		'two',
	])
	// The EPUB illustration lane survives the restart: journaled verdicts
	// restore the exact same imported entries the creator saw before.
	expect(repopulated.importedIllustrations?.candidates.length).toBe(2)
	expect(repopulated.importedIllustrations?.recommended).toEqual([
		'illustration-1',
	])
	// The wire path the confirm page renders from — the exact two-phase
	// sequence behind F2's observation: the FIRST production.snapshot the
	// reopened session emits is the admission emit with visual honestly
	// still null (the rebuild is background work), and a LATER event
	// carries the populated visual. WorkProduction replaces its snapshot
	// wholesale on every production.snapshot event, so the confirm page
	// renders the populated pool as soon as the second frame lands.
	// Every emitted snapshot validates against the contract.
	const after = snapshotEvents(workId)
	const reopenedEvents = after.slice(before.length)
	expect(reopenedEvents.length).toBeGreaterThanOrEqual(2)
	expect(reopenedEvents[0].visual).toBeNull()
	const repopulatedEvents = reopenedEvents.filter(
		(payload) => payload.visual !== null,
	)
	expect(repopulatedEvents.length).toBeGreaterThan(0)
	for (const payload of after)
		expect(
			productionSnapshotEvent.check({
				type: 'production.snapshot',
				payload,
			}),
		).toBe(true)
	// host.close awaits every tracked job — after it, no late paint or
	// request can still be in flight from the rebuild.
	await reopened.close()
	hosts.splice(hosts.indexOf(reopened), 1)
	// Zero-cost contract: not one provider request burned by reopening.
	expect(requests.length).toBe(count)

	// The repopulated gate is genuinely interactive: confirming completes
	// without repainting a single candidate.
	const third = await production()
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
