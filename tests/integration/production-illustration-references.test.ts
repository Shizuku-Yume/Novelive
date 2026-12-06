import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createConfigStore } from '../../packages/creator/src/config'
import type { EventEnvelope } from '../../packages/creator/src/contract'
import {
	importFileProject,
	reviseTxtProject,
} from '../../packages/creator/src/import/wizard'
import { Project } from '../../packages/creator/src/project'
import { createProduction } from '../../packages/creator/src/project/production'
import type { Work } from '../../packages/format/src/model'
import { formatVersion, projectFiles } from '../../packages/format/src/model'
import { connection } from '../fixtures/cassettes/m1a-synthesis/fixture'
import { configuration } from '../fixtures/cassettes/m1b-gate/fixture'
import {
	isDigestRequest,
	isPreviewSegmentRequest,
	kernelFinishTools,
	kernelRequest,
	kernelRequestText,
	kernelSse,
} from '../fixtures/kernel-sse'
import { ScriptedWorker } from '../fixtures/scheduler/m1b/worker'
import { cropFixtureVerdicts } from '../fixtures/source/illustration-crops/index'
import { journeyEpub, journeyTitle } from '../fixtures/source/polish-journey'
import { tempdir } from '../fixtures/tempdir'
import { createTestCipher } from '../fixtures/test-cipher'

/**
 * 插图人物参考写进设定集（规格「插图人物参考」，task 03）：准备阶段在筛选
 * 之后对每张入选插图框选裁切，每个可识别角色写进一张全身、一张脸部参考，
 * `description` 标明全身 / 脸部与来源插图；多人图按角色拆开。整页插图不再
 * 作为人物参考。这里用真实的 createProduction + 导入 + EPUB 提取跑通准备
 * 流程，模拟 candidate 批与供应商应答，断言写进 bible 角色文件的参考。
 */

const workers = new Map<string, ScriptedWorker>()
const approvedStyle = {
	id: 'style',
	status: 'confirmed' as const,
	description: 'Approved',
	references: [
		{ path: 'assets/style/main-visual.webp', description: 'Main visual' },
	],
}

// The bible carries ada as a major character first seen in the work's first
// chapter, so the crop pass closes its character id set around her.
const adaCharacter = {
	id: 'ada',
	status: 'candidate' as const,
	name: 'Ada',
	aliases: [],
	major: true,
	firstSeenChapter: 'ch0001',
	costumes: [{ id: 'uniform', description: '蓝色制服' }],
}

vi.mock('../../packages/creator/src/project/production-worker', () => ({
	productionModels: async () => ({
		// Crop-bearing entity cards run on the vision-validated
		// `illustration-screening` role connection (spec「插图人物参考」) — never
		// on the text-only director. Preparation resolves that role through the
		// real config store (not this mock): the fixture configuration's legacy
		// visual slot resolves vision-capable as `offline-art-visual`, so the
		// crop-bearing re-authored cards carry their image blocks exactly like
		// production.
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
	chapterWorker: (project: Project, _volumeId: string, work: Work) => ({
		art: (signal?: AbortSignal) => ({
			candidates: async (...args: unknown[]) => {
				const filter = args[6] as
					| ((job: { id: string; group: { kind: string } }) => boolean)
					| undefined
				const options = args[5] as
					| {
							begin?: (total: number) => void
							jobDone?: (id: string, failed: boolean) => void
					  }
					| undefined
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
				return {
					mainVisuals: written,
					characters: [],
					supplemental: [],
				}
			},
			confirmVisual: async () => approvedStyle,
		}),
		worker: workers.get(work.workId),
		setModels: () => {},
		setWork: () => {},
	}),
}))

let root: string
let hosts: ReturnType<typeof createProduction>[]
let requests: string[]
let requestBodies: {
	model: unknown
	tools: string[]
	serialized: string
}[]
beforeEach(async () => {
	root = await tempdir('novelive-illustration-references-')
	hosts = []
	requests = []
	requestBodies = []
})
afterEach(async () => {
	for (const host of hosts) await host.close()
	workers.clear()
	await rm(root, { recursive: true, force: true })
})

/** Provider responder: preparation preview/digest/arcs, screening verdicts
 * for the journey book's two illustrations, and the crop pass's submit_crops
 * for the selected character illustration. The crop verdict mirrors the
 * fixture's solo illustration — one character, full-body and face boxes. */
const synthetic: typeof fetch = async (input, init) => {
	const body = await new Request(input, init).json()
	const prompt = kernelRequestText(body)
	const tools = kernelFinishTools(body)
	requests.push(prompt)
	const kernel = kernelRequest(body)
	requestBodies.push({
		model: kernel.body.model,
		tools,
		serialized: JSON.stringify(kernel.body.messages),
	})
	if (tools.includes('submit_crops')) {
		return kernelSse('submit_crops', cropFixtureVerdicts.solo)
	}
	if (tools.includes('submit_screening')) {
		const character = prompt.includes('character.png')
		return kernelSse('submit_screening', {
			label: character ? 'character' : 'irrelevant',
			reason: 'Synthetic screening verdict.',
			...(character ? { characterId: 'ada' } : {}),
		})
	}
	if (isPreviewSegmentRequest(body))
		return kernelSse('submit_preview', {
			summary: 'Arrival',
			// Ada is seeded so volume synthesis authors her entity card — the
			// crop-bearing re-author pass this test proves end-to-end on the
			// production wiring needs a real card unit to exist.
			characters: [
				{
					name: 'Ada',
					aliases: [],
					description: 'The traveler.',
					// The verifier rejects evidence-free entities and evidence
					// ids outside the segment, so the id is copied from the
					// request's own `[id] text` paragraph lines — whatever the
					// source document's paragraph numbering is, the first cited
					// line is a valid one.
					evidence: [
						/^\[(\S+)\] /m.exec(kernelRequestText(body))?.[1] ?? '',
					].filter(Boolean),
				},
			],
			locations: [],
			timelineNotes: [],
			foreshadowingHints: [],
		})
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
	await config.update(configuration)
	const host = createProduction(
		join(root, 'profile'),
		config,
		{ mode: 'record', directory: join(root, 'cassettes'), fetch: synthetic },
		(_event: EventEnvelope) => {},
		() => {},
		{ tokens: 2_000_000, images: 50 },
	)
	hosts.push(host)
	return host
}

test('preparation writes full-body and face crop references into the bible character', async () => {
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
	// Select the character illustration in the wizard so the crop pass runs
	// over it (the crop pass only reads report.selectedIllustrations).
	await reviseTxtProject(imported.projectDir, imported.layout, [
		'illustration-1',
	])
	for (const id of imported.workIds) workers.set(id, new ScriptedWorker())
	const [workId] = imported.workIds
	// Seed ada as a confirmed series character — the state a series is in
	// when an earlier volume already established her. Synthesis then anchors
	// the cluster to the existing id `ada` instead of minting
	// `new-character-ada`, so the crop pass (which keys its index by bible
	// id) and the entity-card crop lookup (keyed by the same id) close over
	// one character: the re-authored card is genuinely crop-bearing, which
	// is what the wiring assertions below need on the wire.
	{
		using seedProject = await Project.open(imported.projectDir)
		await seedProject.write(
			projectFiles.character({ level: 'series' }, 'ada'),
			{
				formatVersion,
				entries: [
					{
						id: 'ada',
						status: 'confirmed',
						name: 'Ada',
						aliases: [],
						major: true,
						firstSeenChapter: 'ch0001',
						costumes: [],
					},
				],
			},
		)
	}
	const host = await production()
	await host.remember(workId, imported.projectDir)
	const session = await host.get(workId)
	await session.start()
	await vi.waitFor(
		() => expect(session.snapshot().phase).toBe('confirm-visual'),
		{ timeout: 15_000 },
	)

	// The crop pass wrote exactly one full-body and one face reference into
	// ada's bible character file, each naming the source illustration.
	const characterFile = projectFiles.character({ level: 'series' }, 'ada')
	using project = await Project.open(imported.projectDir)
	const document = await project.read(characterFile)
	const ada = document.entries.find((entry) => entry.id === 'ada')
	if (!ada) throw new Error('ada missing from the bible')
	expect(ada.references).toHaveLength(2)
	const [body, face] = ada.references ?? []
	expect(body.path).toMatch(/crops\/illustration-1-ada-body\.png$/)
	expect(body.description).toContain('全身')
	expect(body.description).toContain('illustration-1')
	expect(face.path).toMatch(/crops\/illustration-1-ada-face\.png$/)
	expect(face.description).toContain('脸部')
	expect(face.description).toContain('illustration-1')
	// The whole page is never the reference: neither path is the source
	// illustration itself.
	for (const reference of ada.references ?? [])
		expect(reference.path).not.toBe('source/references/illustration-1.png')
	// The crop files exist on disk as real PNGs.
	for (const reference of ada.references ?? []) {
		const bytes = await project.readFile(reference.path)
		expect((await sharp(bytes).metadata()).format).toBe('png')
	}

	// The production wiring itself: synthesis runs on the text-only director
	// connection, so pi-ai would strip crop images out of any card request
	// that rode it — the crop-bearing re-author must reach the vision model
	// preparation resolves for the `illustration-screening` role. Ada's first
	// card is authored text-only on the director (the crop pass has not run
	// yet when the volume first synthesizes); after the pass lands crops the
	// re-authored card carries the crop image blocks on the vision
	// connection. Both directions are asserted on the wire, not on mocks.
	const cardRequests = requestBodies.filter(({ tools }) =>
		tools.includes('submit_entity_card'),
	)
	const cropBearing = cardRequests.filter(({ serialized }) =>
		serialized.includes('Illustration crop'),
	)
	// The positive proof: the crop pass ran, the re-author fired, and at
	// least one crop-bearing card request exists to assert on — an empty set
	// here would mean the production wiring never actually exercised the
	// vision path.
	expect(cropBearing.length).toBeGreaterThan(0)
	for (const request of cropBearing) {
		expect(request.model).toBe('offline-art-visual')
		expect(request.serialized).toContain('image_url')
	}
	for (const request of cardRequests.filter(
		({ serialized }) => !serialized.includes('Illustration crop'),
	)) {
		// Text-only cards ride the director connection — here the fixture's
		// deliberately text-only `offline-synthesis` — never the vision one.
		expect(request.model).toBe('offline-synthesis')
		expect(request.serialized).not.toContain('image_url')
	}
})
