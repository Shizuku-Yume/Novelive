import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createConfigStore } from '../../packages/creator/src/config'
import type { PermanentFailureReason } from '../../packages/creator/src/contract/production'
import {
	importFileProject,
	type WizardReport,
} from '../../packages/creator/src/import/wizard'
import { Project } from '../../packages/creator/src/project'
import { createProduction } from '../../packages/creator/src/project/production'
import { readPreparationState } from '../../packages/creator/src/project/production/state'
import type { Work } from '../../packages/format/src/model'
import { formatVersion, projectFiles } from '../../packages/format/src/model'
import { connection } from '../fixtures/cassettes/m1a-synthesis/fixture'
import { picture } from '../fixtures/cassettes/m1b-art/fixture'
import { configuration } from '../fixtures/cassettes/m1b-gate/fixture'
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
 * Explicit-start contract of the visual workbench (visual-direction task
 * 06; the successor of the confirm-visual gate rework this file originally
 * pinned): with `autoFinalize: true` preparation paints the costume
 * candidate batch, finalizes every card and starts chapter production in
 * one leg. Closing and reopening the project afterwards repopulates the
 * workbench snapshot — cards, gates, candidate versions, the drawn main
 * visual — purely from the project database and the deterministic
 * candidate files: opening a project never paints and never calls a model
 * (docs/ux.md). When a candidate file is genuinely missing the open path
 * must NOT fall through to a preparation rerun: the workbench simply
 * re-reads its journaled versions (file content is never probed), the
 * persisted preparation state stays untouched, until the creator presses
 * 继续制作 — the explicit action that pays for recovery.
 *
 * What changed shape against the old gate tests: the candidate pool is no
 * longer a session-held assembly that a verify-only rebuild must
 * repopulate — the workbench state IS the SQLite truth, so "repopulation"
 * is pinned as the snapshot carrying the same versions across a reopen at
 * zero provider cost, and the redraw command repainting exactly the
 * missing file through the batch's deterministic-path existence checks.
 *
 * The paint backend is mocked at pipeline/art/visual-workbench (the seam
 * session.ts drives): the costume batch writes deterministic per-candidate
 * files exactly like the real batch's paths, the redraw batch mirrors the
 * real one's `redraw-v<version>-<i>` layout, and the main-visual draw
 * writes the singular `assets/style/main-visual.webp` — with a generation
 * byte in every file so a repaint is provably distinguishable from a
 * reused one. The chapterWorker seam only carries the ScriptedWorker now:
 * the old `art().candidates` mock is dead — nothing in the session
 * consumes it anymore.
 */

const workers = new Map<string, ScriptedWorker>()
/** One invocation per costume batch / redraw batch / main-visual draw,
 * keyed by the batch kind so tests can park and explode individual legs. */
const costumeBatch = vi.fn<(workId: string) => void | Promise<void>>()
const redrawBatch = vi.fn<() => void | Promise<void>>()
const styleSampleBatch = vi.fn<() => void | Promise<void>>()
const mainVisualDraw = vi.fn<() => void | Promise<void>>()

/** 整批失败的造型组 key（cardId/costumeId）：mock 批次对它返回
 * {candidates: [], failed: N} 的落空形状（提供方失败，与爆炸两个形状）。 */
const failedGroups = new Set<string>()
/** 永久性整批失败的造型组 key（cardId/costumeId）：drawCostumeBatch
 * 返回带 permanentFailure 的 {candidates: [], failed: N, permanentFailure}。 */
const permanentGroups = new Map<
	string,
	{ reason: PermanentFailureReason; message: string }
>()
/** 手动重画永久性失败的造型组 key（cardId/costumeId）：redrawCostumeBatch
 * 返回带 permanentFailure 的落空结果，用于覆盖「永久性重败覆写标记」。 */
const permanentRedraws = new Map<
	string,
	{ reason: PermanentFailureReason; message: string }
>()

/** Deterministic candidate bytes with a generation counter: a repaint
 * always produces new bytes, so tests can tell a no-op redraw apart from
 * a fresh file. */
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
		character: { id: string; costumes?: { id: string }[] },
		costume: { id: string },
		options?: { count?: number; illustration?: { cachePath: string } },
	) => {
		const workId = (ctx.options as { workId?: string }).workId ?? batchWorkId
		await costumeBatch(workId)
		ctx.options.signal?.throwIfAborted()
		const count = options?.count ?? 3
		// 整批失败形状（提供方失败）：候选零产出、张数计入 failed——真实
		// 批次的 {candidates: [], failed: N} 落空语义（task06-d），与爆炸
		// （throw 传播杀整批）是两个形状，用例各取其一。
		const permanent = permanentGroups.get(`${character.id}/${costume.id}`)
		if (permanent)
			return { candidates: [], failed: count, permanentFailure: permanent }
		if (failedGroups.has(`${character.id}/${costume.id}`))
			return { candidates: [], failed: count }
		const generation = costumeBatch.mock.calls.filter(
			([id]) => id === workId,
		).length
		const candidates: { cachePath: string }[] = []
		for (const index of Array.from({ length: count }, (_, i) => i + 1)) {
			// Mirror the real batch's identity-reference semantics: with an
			// EPUB illustration reference the first candidate is the
			// costume-epub edit whose content key hashes the illustration.
			const name =
				index === 1 && options?.illustration
					? `costume-epub-${index}.webp`
					: `costume-${index}.webp`
			const cachePath = `candidates/characters/${character.id}/${costume.id}/${name}`
			// The real batch's zero-cost convergence: a file that already
			// exists is reused, never repainted.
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
		const permanent = permanentRedraws.get(`${character.id}/${costume.id}`)
		if (permanent)
			return {
				candidates: [],
				failed: input.count,
				permanentFailure: permanent,
			}
		const generation = redrawBatch.mock.calls.length
		const candidates: { cachePath: string }[] = []
		for (const index of Array.from({ length: input.count }, (_, i) => i + 1)) {
			const cachePath = `candidates/characters/${character.id}/${costume.id}/redraw-v${input.version}-${index}.webp`
			// Same existence-check convergence as the real batch: a repaint
			// only writes files that are missing.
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
		const permanent = permanentGroups.get('style/sample')
		if (permanent)
			return {
				candidates: [],
				failed: input.count,
				permanentFailure: permanent,
			}
		const generation = styleSampleBatch.mock.calls.length
		// Mirror the real batch's layout: candidates/style/sample/v<version>/<id>.webp
		// with random hex ids — the mock makes them deterministic per index.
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
	drawMainVisual: async (
		ctx: {
			project: Project
			options: { signal?: AbortSignal }
		},
		_bible: unknown,
	) => {
		await mainVisualDraw()
		ctx.options.signal?.throwIfAborted()
		const cachePath = 'assets/style/main-visual.webp'
		// The real drawMainVisual returns early when the file exists — the
		// existence check IS the zero-cost restart convergence.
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
		image: { ...mockImageModel },
	}),
	productionBible: async (project: Project) => {
		// The real productionBible re-reads the persisted style entry every
		// call: chooseStyleSample/confirmSeriesStyleReferences writes must be
		// visible to the next read (the sample tier's write-then-confirm
		// sequence depends on it). The base lane style is the candidate the
		// visual lane starts from; a persisted series entry overlays it.
		let style: Record<string, unknown> = {
			id: 'style',
			status: 'candidate',
			description: 'Candidate',
		}
		// Overlay every level like the real resolve chain: series first, then
		// the work-level file wins (chooseStyleSample writes at the entry's
		// owner level — the work for this lane).
		for (const scope of [
			{ level: 'series' as const },
			...(project
				? [{ level: 'work' as const, volumeId: 'v0001', workId: batchWorkId }]
				: []),
		]) {
			try {
				const document = await project.read(projectFiles.style(scope))
				const persisted = document?.entries?.[0] as
					| Record<string, unknown>
					| undefined
				if (persisted) style = { ...style, ...persisted }
			} catch {
				// No persisted style file at this level — next level decides.
			}
		}
		return {
			art: {
				style,
				// The visual lane's bible mirrors what volume synthesis commits:
				// ada is the book's one first-chapter major character, so her card
				// and costume group are what the workbench populates.
				characters: bibleRoster,
			},
		}
	},
	chapterWorker: (_project: Project, _volumeId: string, work: Work) => ({
		// The art service factory survives on the seam (the session creates
		// it per-signal), but the workbench never draws through it — costume
		// batches go through pipeline/art/visual-workbench directly.
		art: () => ({}),
		worker: workers.get(work.workId),
		setModels: () => {},
		setWork: () => {},
	}),
}))

// The visual-lane bible roster: ada is a major character first seen in the
// work's first chapter with one costume, so preparation registers her card
// and paints her costume batch — the versions the reopen tests assert on.
const adaCharacter = {
	id: 'ada',
	status: 'confirmed' as const,
	name: 'Ada',
	aliases: [],
	major: true,
	firstSeenChapter: 'ch0001',
	costumes: [{ id: 'uniform', description: '蓝色制服' }],
}
// 多造型/多角色的用例在准备落齐之后覆写 roster（恢复探针按注册卡 ×
// 设定集造型全集判定缺口，roster 必须在重开探针读到之前换好）。
let bibleRoster = [adaCharacter]
let root: string
let hosts: ReturnType<typeof createProduction>[]
let requests: string[]
/** The work id the mocked batches attribute their invocations to: the
 * paint context carries no work identity, and this seam's books are
 * single-work. */
let batchWorkId = ''
let mockImageModel: {
	model?: string
	family?: 'openai' | 'seedream'
	concurrency: number
} = {
	model: 'offline-art-image',
	family: 'openai',
	concurrency: 1,
}

beforeEach(async () => {
	root = await tempdir('novelive-reopen-gate-')
	hosts = []
	requests = []
	batchWorkId = ''
	costumeBatch.mockReset()
	redrawBatch.mockReset()
	styleSampleBatch.mockReset()
	mainVisualDraw.mockReset()
	bibleRoster = [adaCharacter]
	failedGroups.clear()
	permanentGroups.clear()
	permanentRedraws.clear()
	mockImageModel = {
		model: 'offline-art-image',
		family: 'openai',
		concurrency: 1,
	}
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
			// Ada is seeded so volume synthesis authors her entity card —
			// the costume batch the visual lane paints needs a real roster
			// entry, and the series-level seed anchors synthesis to her id.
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
	// The real config fills every model slot: the crop pass's
	// illustration-screening role resolution and the paint backend's model
	// identities both resolve through it — the mocked batches never reach a
	// provider, but preparation itself resolves the role eagerly.
	await config.update(configuration)
	const host = createProduction(
		join(root, 'profile'),
		config,
		{ mode: 'record', directory: join(root, 'cassettes'), fetch: synthetic },
		() => {},
		() => {},
		{ tokens: 2_000_000, images: 50 },
	)
	hosts.push(host)
	return host
}

/** Single-volume two-chapter book: the smallest shape that still runs the
 * full preview → synthesis preparation chain. `autoFinalize: true` flips
 * preparation into the successor of the old "don't stop at the gate" flow:
 * cards finalize in-leg, so the work reaches chapter production without a
 * creator round-trip — exactly the state the reopen contract protects.
 * The book carries one first-chapter major character (seeded as a series
 * bible entry so synthesis anchors to her id), so the costume batch
 * genuinely paints and the workbench snapshot has real versions to
 * repopulate. */
async function seed(options?: {
	autoFinalize?: boolean
	references?: boolean
}) {
	const sourcePath = join(root, 'book.txt')
	await writeFile(
		sourcePath,
		'第一卷 出发\n第一章 门\n她推开了门。\n第二章 路\n她走过山路。',
	)
	const imported = await importFileProject({
		sourcePath,
		folder: root,
		title: '纸船',
		encoding: 'utf-8',
	})
	if (imported.status !== 'ready') throw new Error('Expected ready')
	{
		using project = await Project.open(imported.projectDir)
		const file = projectFiles.work('v0001', imported.workIds[0])
		const document = await project.read(file)
		await project.write(file, {
			...document,
			settings: {
				...document.settings,
				autoFinalize: options?.autoFinalize ?? true,
			},
		})
		// Seed ada as a confirmed series character with one costume — the
		// state a series is in when an earlier volume already established
		// her. Preparation's costume batch then genuinely paints her first
		// version instead of skipping an empty roster.
		await project.write(projectFiles.character({ level: 'series' }, 'ada'), {
			formatVersion,
			entries: [
				{
					id: 'ada',
					status: 'confirmed',
					name: 'Ada',
					aliases: [],
					major: true,
					firstSeenChapter: 'ch0001',
					costumes: [{ id: 'uniform', description: '蓝色制服' }],
				},
			],
		})
		// Creator-provided style references: confirmSeriesStyleReferences
		// consumes them at style finalize — the singular main visual the new
		// flow draws afterwards is what the workbench snapshot repopulates.
		await project.writeFile(
			'source/references/01.png',
			await sharp(await picture(64, 64, false))
				.png()
				.toBuffer(),
		)
		const reportFile = projectFiles.importReport
		// The wizard report schema is an open object: `references` is a
		// wizard-extension field the schema's static type does not name (the
		// same write pattern m4-series-production uses). The cast names the
		// extension shape once, at the write boundary.
		const report = {
			...(await project.read(reportFile)),
			references:
				options?.references === false ? [] : ['source/references/01.png'],
		} as WizardReport
		await project.write(reportFile, report)
	}
	for (const id of imported.workIds) workers.set(id, new ScriptedWorker())
	return imported
}

/** Run a work's preparation to completion — workbench populated, chapters
 * committed — then close the whole service: the restart shape the
 * zero-cost open contract exists for. The reopened host is returned still
 * open; the caller decides when tracked job work has settled (close
 * awaits it). */
async function produceThroughPreparation() {
	const book = await seed()
	const [workId] = book.workIds
	batchWorkId = workId
	const host = await production()
	await host.remember(workId, book.projectDir)
	const session = await host.get(workId)
	await session.start()
	// With autoFinalize on, the leg runs straight into production: the
	// persisted preparation row flipping to done is the honest signal that
	// the whole leg settled (latch completion writes it), and the first
	// chapter write proves the scheduler resumed off the finalized gate.
	await vi.waitFor(
		() => expect(session.snapshot().preparation?.status).toBe('done'),
		{ timeout: 15_000 },
	)
	const worker = workers.get(workId)
	if (!worker) throw new Error('Missing fixture worker')
	await vi.waitFor(() => expect(worker.count('write:ch0001')).toBe(1), {
		timeout: 15_000,
	})
	const visual = session.snapshot().visual
	if (!visual) throw new Error('Expected the populated workbench')
	expect(visual.gates).toEqual({ styleFinal: true, firstChapterReady: true })
	await host.close()
	hosts.splice(hosts.indexOf(host), 1)
	return { book, workId }
}

test('reopening after preparation repopulates the workbench with zero model and paint cost', async () => {
	const { book, workId } = await produceThroughPreparation()
	const count = requests.length
	const batches = costumeBatch.mock.calls.length
	const draws = mainVisualDraw.mock.calls.length
	expect(draws).toBeGreaterThan(0)

	const reopened = await production()
	await reopened.remember(workId, book.projectDir)
	const session = await reopened.get(workId)
	// The workbench snapshot repopulates from the project database alone:
	// cards final, the singular main visual resolved from its deterministic
	// path — no batch, no draw, not one provider request.
	const visual = session.snapshot().visual
	if (!visual) throw new Error('Expected the repopulated workbench')
	expect(visual.gates).toEqual({ styleFinal: true, firstChapterReady: true })
	expect(visual.cards.every((card) => card.status === 'final')).toBe(true)
	// 快照 cachePath 是内容寻址的缓存副本（服务 novelive://cache），
	// 主视觉的工程内文件仍在 deterministic 的 assets/style/main-visual.webp——
	// 重画零成本由下面的 draw 计数不变钉死。
	expect(visual.mainVisual?.cachePath).toMatch(/^production\/[a-f0-9]+\.webp$/)
	expect(session.snapshot().preparation?.status).toBe('done')
	// Chapter production resumed through the restart recovery, not through
	// any visual re-confirmation: the write step continues on the reopened
	// host without further provider traffic beyond what the first leg
	// already burned.
	await reopened.close()
	hosts.splice(hosts.indexOf(reopened), 1)
	expect(requests.length).toBe(count)
	expect(costumeBatch.mock.calls.length).toBe(batches)
	expect(mainVisualDraw.mock.calls.length).toBe(draws)

	// The repopulated workbench is genuinely interactive after a fresh
	// open: restoring the installed candidate through the workbench command
	// surface completes without repainting anything.
	const third = await production()
	await third.remember(workId, book.projectDir)
	const session2 = await third.get(workId)
	const groups = session2.snapshot().visual?.groups ?? []
	expect(groups.length).toBeGreaterThan(0)
	const [group] = groups
	const current = group.current
	if (!current) throw new Error('Expected an installed current candidate')
	const restored = await session2.restoreVersion({
		workId,
		cardId: group.cardId,
		costumeId: group.costumeId,
		version: current.version,
		candidateIndex: current.candidateIndex,
	})
	expect(restored.visual?.groups[0]?.current).toEqual(current)
	expect(costumeBatch.mock.calls.length).toBe(batches)
	expect(mainVisualDraw.mock.calls.length).toBe(draws)
	await third.close()
	hosts.splice(hosts.indexOf(third), 1)
	expect(requests.length).toBe(count)
})

test('reopening with a missing candidate file burns nothing and does not start preparation', async () => {
	const { book, workId } = await produceThroughPreparation()
	// A batch that died mid-paint: one deterministic candidate file is gone.
	const group = await (async () => {
		using project = await Project.open(book.projectDir)
		const rows = project.database
			.prepare(
				`SELECT cache_path FROM visual_candidate WHERE work_id = ? ORDER BY rowid LIMIT 1`,
			)
			.all(workId) as { cache_path: string }[]
		if (!rows.length) throw new Error('Expected journaled candidates')
		await project.removeFile(rows[0].cache_path)
		return rows[0].cache_path
	})()
	const count = requests.length
	const batches = costumeBatch.mock.calls.length

	const reopened = await production()
	await reopened.remember(workId, book.projectDir)
	const session = await reopened.get(workId)
	// The workbench is SQLite truth: the journaled version still repopulates
	// in the snapshot — open never probes candidate file content, so a
	// missing file can never trigger a fall-through repaint here. What must
	// hold is the explicit-start contract: opening the project launches no
	// preparation and burns nothing.
	expect(session.snapshot().visual).not.toBeNull()
	await reopened.close()
	hosts.splice(hosts.indexOf(reopened), 1)
	expect(requests.length).toBe(count)
	expect(costumeBatch.mock.calls.length).toBe(batches)
	{
		using project = await Project.open(book.projectDir)
		expect(readPreparationState(project, workId)?.status).toBe('done')
	}

	// The recovery path is explicit and paid: the redraw command repaints
	// exactly the missing file — the batch's deterministic paths mean every
	// surviving candidate resolves through the existence check, and only
	// the deleted one is rewritten.
	const third = await production()
	await third.remember(workId, book.projectDir)
	const session2 = await third.get(workId)
	const visual = session2.snapshot().visual
	// 快照的 cachePath 是可服务的内容寻址缓存副本（contract.md Revision：
	// 快照路径服务于 resourceUrl，工程内路径只留在数据库行）——缺失候选
	// 的身份按数据库行序（第一行即被删的那张）经 version/candidateIndex
	// 对齐，不走路径比对。
	const missingRow = await (async () => {
		using project = await Project.open(book.projectDir)
		return project.database
			.prepare(
				`SELECT card_id, costume_id, version, candidate_index FROM visual_candidate
				WHERE work_id = ? AND cache_path = ?`,
			)
			.get(workId, group) as
			| {
					card_id: string
					costume_id: string
					version: number
					candidate_index: number
			  }
			| undefined
	})()
	if (!missingRow) throw new Error('Expected the missing candidate row')
	const target = visual?.groups.find(
		(entry) =>
			entry.cardId === missingRow.card_id &&
			entry.costumeId === missingRow.costume_id,
	)
	if (!target) throw new Error('Expected the candidate group')
	const version = target.versions.find(
		(entry) => entry.version === missingRow.version,
	)
	if (!version) throw new Error('Expected the missing candidate version')
	const missing = version.candidates.find(
		(candidate) => candidate.candidateIndex === missingRow.candidate_index,
	)
	if (!missing) throw new Error('Expected the missing candidate row')
	const before = await (async () => {
		using project = await Project.open(book.projectDir)
		// 幸存者的工程内路径与字节按数据库行取——快照路径是缓存副本，
		// 不是工程文件。
		const rows = project.database
			.prepare(
				`SELECT cache_path FROM visual_candidate
				WHERE work_id = ? AND card_id = ? AND costume_id = ? AND version = ?
				ORDER BY candidate_index`,
			)
			.all(workId, target.cardId, target.costumeId, version.version) as {
			cache_path: string
		}[]
		const survivors: { path: string; bytes: Uint8Array }[] = []
		for (const row of rows) {
			if (row.cache_path === group) continue
			survivors.push({
				path: row.cache_path,
				bytes: await project.readFile(row.cache_path),
			})
		}
		return survivors
	})()
	const result = await session2.redrawCandidates({
		workId,
		cardId: target.cardId,
		costumeId: target.costumeId,
		baseVersion: version.version,
		baseCandidateIndex: missing.candidateIndex,
		note: '重画缺失的候选',
		count: version.candidates.length,
	})
	// The command answers with the drawing flag up; the repaint settles
	// asynchronously — closing the host awaits every tracked job, after
	// which the new version is journaled with the full candidate set.
	expect(
		result.visual?.groups.find(
			(entry) =>
				entry.cardId === target.cardId && entry.costumeId === target.costumeId,
		)?.drawing,
	).toBe(true)
	await vi.waitFor(
		() => {
			const settled = session2
				.snapshot()
				.visual?.groups.find(
					(entry) =>
						entry.cardId === target.cardId &&
						entry.costumeId === target.costumeId,
				)
			expect(settled?.versions.length).toBe(version.version + 1)
			expect(settled?.drawing).toBeUndefined()
		},
		{ timeout: 10_000 },
	)
	await third.close()
	hosts.splice(hosts.indexOf(third), 1)
	{
		using project = await Project.open(book.projectDir)
		const rows = project.database
			.prepare(
				`SELECT version, cache_path FROM visual_candidate
				WHERE work_id = ? AND card_id = ? AND costume_id = ?
				ORDER BY version, candidate_index`,
			)
			.all(workId, target.cardId, target.costumeId) as {
			version: number
			cache_path: string
		}[]
		const redrawn = rows.filter((row) => row.version > version.version)
		expect(redrawn.length).toBe(version.candidates.length)
		// Every redrawn file exists — the missing one repainted, the rest
		// freshly written under the new version's own deterministic paths.
		for (const row of redrawn) await project.readFile(row.cache_path)
		// The original version's surviving files are byte-identical: nothing
		// was repainted outside the missing file's lane.
		for (const survivor of before)
			expect(await project.readFile(survivor.path)).toEqual(survivor.bytes)
	}
})

test('a failed preparation leg never poisons the explicit recovery continue', async () => {
	// The persisted preparation row is the honest surface: a leg that fails
	// reports 'failed', and the explicit continue after it must re-run to a
	// genuine 'done' — never inherit the corpse's failure, never hang on a
	// stale row. The failure leg now explodes inside the costume batch —
	// the visual lane's own paint step — rather than the old candidates
	// seam, but the latch contract is unchanged.
	const book = await seed()
	const [workId] = book.workIds
	batchWorkId = workId
	const host = await production()
	await host.remember(workId, book.projectDir)
	const session = await host.get(workId)
	const failing = Promise.withResolvers<void>()
	costumeBatch.mockImplementationOnce(async () => {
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
	// honestly the new run's own: done, production started.
	await session.continue()
	const worker = workers.get(workId)
	if (!worker) throw new Error('Missing fixture worker')
	await vi.waitFor(() => expect(worker.count('write:ch0001')).toBe(1), {
		timeout: 15_000,
	})
	// The chapter write and the persisted done row are both downstream of the
	// leg's success but not ordered against each other: the row write rides
	// the leg's completion handler while the write dispatch rides the queue
	// wake inside the leg. The honest ordering proof is the waitFor on the
	// row itself — a rerun that genuinely finished must reach done and stay.
	await vi.waitFor(
		() => expect(session.snapshot().preparation?.status).toBe('done'),
		{ timeout: 10_000 },
	)
	expect(session.snapshot().visual?.gates.firstChapterReady).toBe(true)
})

test('a latched launch behind a failed leg reports its own honest outcome', async () => {
	// The launch latch keys on the work, never the session: a second launch
	// arriving mid-flight waits the first leg out inside its own leg. When
	// the first leg FAILED, the waiting leg must re-stake the running claim
	// before running — otherwise its completion handler only writes 'done'
	// over a persisted 'running' row and the genuinely successful rerun
	// keeps reporting the first leg's failure. The deterministic overlap:
	// leg A parks inside its costume batch on host A (kept alive the
	// whole test, so neither leg's controller is shutdown-aborted); a
	// second session on host B continues the same work, its launch
	// serializing behind A before A is released to fail.
	const book = await seed()
	const [workId] = book.workIds
	batchWorkId = workId
	const hostA = await production()
	await hostA.remember(workId, book.projectDir)
	const sessionA = await hostA.get(workId)
	const parked = Promise.withResolvers<void>()
	const release = Promise.withResolvers<void>()
	costumeBatch.mockImplementationOnce(async () => {
		parked.resolve()
		await release.promise
		throw new Error('candidate batch exploded')
	})
	await sessionA.start()
	await parked.promise
	// Host B opens the same project while A is mid-flight; its continue
	// registers the launch behind A's latch. B's leg then waits A out.
	const hostB = await production()
	await hostB.remember(workId, book.projectDir)
	const sessionB = await hostB.get(workId)
	const continued = sessionB.continue()
	// Let B's launch register its latch before A dies: the continue job is
	// host-tracked, so yielding once the launch write lands is enough —
	// observed by B's persisted running row, which only exists once B's
	// launch decision fired.
	await vi.waitFor(
		async () => {
			using project = await Project.open(book.projectDir)
			expect(readPreparationState(project, workId)?.status).toBe('running')
		},
		{ timeout: 10_000 },
	)
	release.resolve()
	// B's leg waited A out and runs to its own honest completion: production
	// started, preparation done — never the first leg's failure.
	const worker = workers.get(workId)
	if (!worker) throw new Error('Missing fixture worker')
	await vi.waitFor(() => expect(worker.count('write:ch0001')).toBe(1), {
		timeout: 15_000,
	})
	await continued
	await vi.waitFor(
		() => expect(sessionB.snapshot().preparation?.status).toBe('done'),
		{ timeout: 10_000 },
	)
	expect(sessionB.snapshot().visual?.gates.firstChapterReady).toBe(true)
})

/** Prepare a work with autoFinalize OFF to preparation-done: cards stay
 * draft, no chapter rows exist — the work waits in the workbench for the
 * creator. Returns the book, workId and a closed host. */
async function prepareToWorkbench(options?: { references?: boolean }) {
	const book = await seed({
		autoFinalize: false,
		references: options?.references,
	})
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
	return { book, workId, host, session }
}

test('restart with all cards final commits chapter rows through the cheap probe instead of rerunning preparation', async () => {
	const { book, workId, host, session } = await prepareToWorkbench()
	// autoFinalize off: preparation ends done, cards draft, no chapter rows.
	expect(session.snapshot().visual?.gates.firstChapterReady).toBe(false)
	{
		using project = await Project.open(book.projectDir)
		expect(
			project.database
				.prepare('SELECT 1 FROM chapter WHERE work_id = ? LIMIT 1')
				.get(workId),
		).toBeUndefined()
	}

	// The creator finalizes style, then ada — the second finalize is the
	// triggering one: chapters commit inside afterCardFinalized.
	await session.finalizeCard({ workId, cardId: 'style' })
	await vi.waitFor(
		() =>
			expect(
				session.snapshot().visual?.cards.find((card) => card.cardId === 'style')
					?.status,
			).toBe('final'),
		{ timeout: 10_000 },
	)
	// ada needs a candidate version before her card can finalize: the first
	// costume batch that style finalization launched paints it.
	await vi.waitFor(
		() => {
			const groups = session.snapshot().visual?.groups ?? []
			expect(
				groups.some(
					(group) => group.cardId === 'ada' && group.versions.length > 0,
				),
			).toBe(true)
		},
		{ timeout: 10_000 },
	)
	// The crash window the cheap probe exists for: the host dies AFTER the
	// style finalize but BEFORE the triggering finalize — no chapter rows
	// ever committed, preparation done, the ada card already final (her
	// finalize below happens before the kill). Exactly: finalize ada first
	// (not triggering — style already final means firstChapterReady flips
	// only when both are final... order matters: style first, ada second IS
	// the triggering finalize, so rows would commit in-session. Instead the
	// crash window is simulated by deleting the rows before closing.
	await session.finalizeCard({ workId, cardId: 'ada' })
	await vi.waitFor(
		() => expect(session.snapshot().visual?.gates.firstChapterReady).toBe(true),
		{ timeout: 10_000 },
	)
	// Rows committed in-session through the triggering finalize — delete
	// them now: preparation done + gates satisfied + rows missing is the
	// restart shape the cheap probe recovers in one step.
	{
		using project = await Project.open(book.projectDir)
		project.database
			.prepare(
				`DELETE FROM task_dep WHERE task_id IN (SELECT task_id FROM task WHERE work_id = ?)
				OR depends_on IN (SELECT task_id FROM task WHERE work_id = ?)`,
			)
			.run(workId, workId)
		project.database
			.prepare('DELETE FROM chapter WHERE work_id = ?')
			.run(workId)
		project.database.prepare('DELETE FROM task WHERE work_id = ?').run(workId)
	}
	await host.close()
	hosts.splice(hosts.indexOf(host), 1)
	const batches = costumeBatch.mock.calls.length
	const count = requests.length
	const writeCount = workers.get(workId)?.count('write:ch0001') ?? 0

	// A fresh session over the same project: continue must commit the rows
	// through the cheap probe — no preparation rerun (requests stay frozen,
	// no costume batch repaints), and chapter production starts directly.
	const reopened = await production()
	await reopened.remember(workId, book.projectDir)
	const session2 = await reopened.get(workId)
	await session2.continue()
	const worker = workers.get(workId)
	if (!worker) throw new Error('Missing fixture worker')
	await vi.waitFor(
		() => expect(worker.count('write:ch0001')).toBeGreaterThan(writeCount),
		{ timeout: 15_000 },
	)
	{
		using project = await Project.open(book.projectDir)
		expect(
			project.database
				.prepare('SELECT 1 FROM chapter WHERE work_id = ? LIMIT 1')
				.get(workId),
		).not.toBeUndefined()
		expect(readPreparationState(project, workId)?.status).toBe('done')
	}
	await reopened.close()
	hosts.splice(hosts.indexOf(reopened), 1)
	expect(costumeBatch.mock.calls.length).toBe(batches)
	expect(requests.length).toBe(count)
})

test('redraw failure surfaces on the group snapshot instead of dying in the console', async () => {
	const { workId, host, session } = await prepareToWorkbench()
	await session.finalizeCard({ workId, cardId: 'style' })
	await vi.waitFor(
		() => {
			const groups = session.snapshot().visual?.groups ?? []
			expect(
				groups.some(
					(group) => group.cardId === 'ada' && group.versions.length > 0,
				),
			).toBe(true)
		},
		{ timeout: 10_000 },
	)
	const group = session
		.snapshot()
		.visual?.groups.find((entry) => entry.cardId === 'ada')
	if (!group) throw new Error('Expected the ada costume group')
	const [version] = group.versions

	// The redraw batch explodes mid-flight: the command already returned a
	// success snapshot with the drawing flag — the failure must surface on
	// the group's error field once the batch settles, never only in console.
	redrawBatch.mockImplementationOnce(async () => {
		throw new Error('provider exploded')
	})
	const result = await session.redrawCandidates({
		workId,
		cardId: group.cardId,
		costumeId: group.costumeId,
		baseVersion: version.version,
		baseCandidateIndex: 1,
		note: '重画一版',
		count: 2,
	})
	expect(
		result.visual?.groups.find(
			(entry) =>
				entry.cardId === group.cardId && entry.costumeId === group.costumeId,
		)?.drawing,
	).toBe(true)
	await vi.waitFor(
		() => {
			const settled = session
				.snapshot()
				.visual?.groups.find(
					(entry) =>
						entry.cardId === group.cardId &&
						entry.costumeId === group.costumeId,
				)
			expect(settled?.drawing).toBeUndefined()
			expect(settled?.error?.message).toContain('provider exploded')
		},
		{ timeout: 10_000 },
	)
	// The version history is honest: the exploded batch journaled nothing.
	expect(
		session
			.snapshot()
			.visual?.groups.find(
				(entry) =>
					entry.cardId === group.cardId && entry.costumeId === group.costumeId,
			)?.versions.length,
	).toBe(group.versions.length)

	// A successful redraw clears the surfaced error.
	redrawBatch.mockImplementationOnce(async () => {})
	await session.redrawCandidates({
		workId,
		cardId: group.cardId,
		costumeId: group.costumeId,
		baseVersion: version.version,
		baseCandidateIndex: 1,
		note: '再试一次',
		count: 1,
	})
	await vi.waitFor(
		() => {
			const settled = session
				.snapshot()
				.visual?.groups.find(
					(entry) =>
						entry.cardId === group.cardId &&
						entry.costumeId === group.costumeId,
				)
			expect(settled?.drawing).toBeUndefined()
			expect(settled?.error).toBeUndefined()
		},
		{ timeout: 10_000 },
	)
	await host.close()
	hosts.splice(hosts.indexOf(host), 1)
})

test('the no-reference tier paints style samples, redraws them, and finalizing writes the chosen sample as the work style reference', async () => {
	// No creator references in the wizard: the style is the text-only
	// fallback — the sample tier's precondition (spec「画风怎么定」末档).
	// Preparation's no-reference branch launches the sample batch in-leg.
	const { book, workId, host, session } = await prepareToWorkbench({
		references: false,
	})
	await vi.waitFor(
		() => {
			const group = session
				.snapshot()
				.visual?.groups.find(
					(entry) => entry.cardId === 'style' && entry.costumeId === 'sample',
				)
			expect(group).toBeDefined()
			expect(group?.versions.length).toBeGreaterThan(0)
		},
		{ timeout: 10_000 },
	)
	expect(styleSampleBatch.mock.calls.length).toBeGreaterThan(0)
	const group = session
		.snapshot()
		.visual?.groups.find(
			(entry) => entry.cardId === 'style' && entry.costumeId === 'sample',
		)
	if (!group) throw new Error('Expected the style sample group')
	const [version] = group.versions

	// Pick the sample BEFORE the first finalize — the chosen one is what
	// finalizing writes as the work's style reference (spec: 「选中的一张
	// 作为本作的画风参考」). restoreVersion moves the current pointer onto
	// the pick; it needs no style-final gate.
	const current = { version: version.version, candidateIndex: 1 }
	await session.restoreVersion({
		workId,
		cardId: 'style',
		costumeId: 'sample',
		version: current.version,
		candidateIndex: current.candidateIndex,
	})
	await session.finalizeCard({ workId, cardId: 'style' })
	// The durable truth flips at once: the style entry at its owner level
	// (the work, for this lane) carries the sample source — asserted on the
	// persisted file, the honest record the snapshot projection re-reads.
	{
		using project = await Project.open(book.projectDir)
		const document = await project.read(
			projectFiles.style({ level: 'work', volumeId: 'v0001', workId }),
		)
		const entry = document?.entries[0] as
			| { source?: { kind?: string } }
			| undefined
		expect(entry?.source?.kind).toBe('sample')
	}

	// Iteration after finalizing (contract §8: redraw requires the style
	// final): redrawCandidates on (style, sample) drives the character-free
	// sample generation path — not the costume lookup that can never
	// resolve 'style' as a bible character.
	await session.redrawCandidates({
		workId,
		cardId: 'style',
		costumeId: 'sample',
		baseVersion: version.version,
		baseCandidateIndex: 1,
		note: '线条再细一点',
		count: 2,
	})
	await vi.waitFor(
		() => {
			const settled = session
				.snapshot()
				.visual?.groups.find(
					(entry) => entry.cardId === 'style' && entry.costumeId === 'sample',
				)
			expect(settled?.drawing).toBeUndefined()
			expect(settled?.versions.length).toBe(version.version + 1)
		},
		{ timeout: 10_000 },
	)
	// The bible carries the sample reference: origin 'sample', the copied
	// assets/style/sample-<id>.webp file exists.
	{
		using project = await Project.open(book.projectDir)
		const styleFile = projectFiles.style({
			level: 'work',
			volumeId: 'v0001',
			workId,
		})
		const document = await project.read(styleFile)
		const entry = document?.entries[0] as
			| {
					status?: string
					source?: { kind?: string }
					references?: { path: string; origin?: string }[]
			  }
			| undefined
		expect(entry?.status).toBe('confirmed')
		expect(entry?.source?.kind).toBe('sample')
		const reference = entry?.references?.[0]
		expect(reference?.origin).toBe('sample')
		expect(reference?.path).toMatch(/assets\/style\/sample-[0-9a-f]{12}\.webp$/)
		if (reference) await project.readFile(reference.path)
	}
	await host.close()
	hosts.splice(hosts.indexOf(host), 1)
})

/**
 * task06-d 的崩溃恢复形状：autoFinalize 关时准备结束（done）→ 创作者
 * 定稿画风触发首批补画 → 补画中途宿主死亡（崩溃/关机窗口）。此时唯一
 * 的补画触发（定稿 IPC 副作用）永远不会再来，重开工程必须自己恢复
 * 批次——只画还没有候选版本的组，已落盘/已登记的候选零成本复用。
 */
test('crash mid-first-batch restarts the batch on project open', async () => {
	const { book, workId, host, session } = await prepareToWorkbench()
	// 崩溃窗口的持久终态：风格已 final（定稿副作用起步）、准备 done、
	// 注册角色 ada 零候选——补画批次死在崩溃/关机窗口，唯一的重启
	// 触发（定稿 IPC 副作用）永远不会再来。诚实形状经命令走：
	// finalizeCard('style') 在 await 首批落定之前已完成定稿写库——
	// 批次句柄的 error 再抛发生在副作用之后，持久行不会回滚。
	// 让批次爆炸：命令行 reject（调用方见得着失败），数据库里
	// 风格 final + 零候选的崩溃形状就此成型。
	costumeBatch.mockImplementationOnce(async () => {
		throw new Error('batch died with the host')
	})
	// 批次爆炸的结果是 half-crash 形状：组内已有部分候选落盘（批次不
	// 再整批 abort——task06-d 的核心语义），数据库行照常登记。纯崩溃
	// 窗口的干净形状（零候选）由行删除做出——进程死在任何文件写入
	// 之前，等价于批次根本没跑成。
	await session.finalizeCard({ workId, cardId: 'style' }).catch(() => {})
	{
		using project = await Project.open(book.projectDir)
		project.database
			.prepare('DELETE FROM visual_candidate WHERE work_id = ?')
			.run(workId)
		expect(readPreparationState(project, workId)?.status).toBe('done')
		expect(
			project.database
				.prepare('SELECT 1 FROM visual_candidate WHERE work_id = ? LIMIT 1')
				.get(workId),
		).toBeUndefined()
		expect(
			(
				project.database
					.prepare(
						`SELECT status FROM visual_card WHERE work_id = ? AND card_id = 'style'`,
					)
					.get(workId) as { status: string } | undefined
			)?.status,
		).toBe('final')
	}
	await host.close()
	hosts.splice(hosts.indexOf(host), 1)
	const batches = costumeBatch.mock.calls.length

	// 重开工程即恢复：不需要任何命令——会话开启的恢复探针看到
	// 风格已定稿而注册角色缺候选，重启批次把缺口画上。
	const reopened = await production()
	await reopened.remember(workId, book.projectDir)
	const session2 = await reopened.get(workId)
	await vi.waitFor(
		() => {
			const groups = session2.snapshot().visual?.groups ?? []
			expect(
				groups.some(
					(group) => group.cardId === 'ada' && group.versions.length > 0,
				),
			).toBe(true)
		},
		{ timeout: 10_000 },
	)
	expect(costumeBatch.mock.calls.length).toBeGreaterThan(batches)
	// 幂等：组已落齐后再开一次会话，恢复探针整批短路，一张都不再画。
	const afterRecovery = costumeBatch.mock.calls.length
	await reopened.close()
	hosts.splice(hosts.indexOf(reopened), 1)

	const third = await production()
	await third.remember(workId, book.projectDir)
	await third.get(workId)
	// 等一拍：开启路径的探针是同步决策——若短路失效批次早已登记。
	await new Promise((resolve) => setTimeout(resolve, 200))
	expect(costumeBatch.mock.calls.length).toBe(afterRecovery)
	await third.close()
	hosts.splice(hosts.indexOf(third), 1)
}, 30_000)

test('crash recovery draws only missing costume groups and reuses persisted files', async () => {
	const { book, workId, host, session } = await prepareToWorkbench()
	await session.finalizeCard({ workId, cardId: 'style' })
	// 等首批补画落齐：ada/uniform 的版本行与候选文件都在。
	await vi.waitFor(
		() => {
			const groups = session.snapshot().visual?.groups ?? []
			expect(
				groups.some(
					(group) => group.cardId === 'ada' && group.versions.length > 0,
				),
			).toBe(true)
		},
		{ timeout: 10_000 },
	)
	await host.close()
	hosts.splice(hosts.indexOf(host), 1)

	// 崩溃窗口的形状（行级缺口 + 文件幸存）：候选文件已落盘但版本行
	// 没能写进数据库——批次的文件写入先于 addCandidateVersion，进程
	// 死在两者之间。恢复必须只补「没有候选版本的组」，且重画经文件
	// 存在性检查零成本复用幸存文件：字节逐张不变是复用的证据，
	// 重画一张就是把已经付过的钱再烧一遍。
	const survivors: { path: string; bytes: Uint8Array }[] = []
	{
		using project = await Project.open(book.projectDir)
		const rows = project.database
			.prepare(
				`SELECT cache_path FROM visual_candidate
				WHERE work_id = ? AND card_id = 'ada' ORDER BY candidate_index`,
			)
			.all(workId) as { cache_path: string }[]
		if (!rows.length) throw new Error('Expected journaled candidates')
		for (const row of rows)
			survivors.push({
				path: row.cache_path,
				bytes: await project.readFile(row.cache_path),
			})
		project.database
			.prepare(
				`DELETE FROM visual_candidate WHERE work_id = ? AND card_id = 'ada'`,
			)
			.run(workId)
	}
	const batches = costumeBatch.mock.calls.length

	const reopened = await production()
	await reopened.remember(workId, book.projectDir)
	const session2 = await reopened.get(workId)
	// 恢复探针看到 ada 缺候选版本（行已删）→ 批次重跑；版本行重新
	// 登记回来，ada 组重新出现在快照里。
	await vi.waitFor(
		() => {
			const groups = session2.snapshot().visual?.groups ?? []
			expect(
				groups.some(
					(group) => group.cardId === 'ada' && group.versions.length > 0,
				),
			).toBe(true)
		},
		{ timeout: 10_000 },
	)
	expect(costumeBatch.mock.calls.length).toBeGreaterThan(batches)
	// 文件逐张字节相同：批次走了存在性检查的复用路径，没重画一张；
	// 版本行重新登记（缺口已补，恢复语义完成）。
	{
		using project = await Project.open(book.projectDir)
		for (const survivor of survivors)
			expect(await project.readFile(survivor.path)).toEqual(survivor.bytes)
		const count = project.database
			.prepare(
				`SELECT COUNT(*) AS count FROM visual_candidate
				WHERE work_id = ? AND card_id = 'ada'`,
			)
			.get(workId) as { count: number }
		expect(count.count).toBe(survivors.length)
	}
	await reopened.close()
	hosts.splice(hosts.indexOf(reopened), 1)
})

/**
 * 逐造型缺口的崩溃半截面（task06 修复轮）：同一角色的多套造型——一套的
 * 版本行已落库、另一套死在崩溃窗口——恢复探针必须按逐造型的缺失测试
 * 看到缺口（整卡「有没有任何组」的旧判定对这种半截面失明）。重开只补
 * 缺失的那套，已落盘那套的文件字节逐张不动。
 */
test('crash recovery draws only the missing costume of a multi-costume character', async () => {
	const { book, workId, host, session } = await prepareToWorkbench()
	await session.finalizeCard({ workId, cardId: 'style' })
	// 首批补画落齐 ada/uniform：版本行与候选文件都在。
	await vi.waitFor(
		() => {
			const groups = session.snapshot().visual?.groups ?? []
			expect(
				groups.some(
					(group) =>
						group.cardId === 'ada' &&
						group.costumeId === 'uniform' &&
						group.versions.length > 0,
				),
			).toBe(true)
		},
		{ timeout: 10_000 },
	)
	await host.close()
	hosts.splice(hosts.indexOf(host), 1)

	// 崩溃半截面：ada 的设定集造型全集变成两套（seasonal 是崩溃前那次
	// 设定集编辑加上的——批次死在它开画之前，或行级缺口等价形状），
	// uniform 已落齐、seasonal 零候选。幸存文件的字节先记下来：恢复
	// 只能补 seasonal，uniform 一张都不许重画。
	bibleRoster = [
		{
			...adaCharacter,
			costumes: [
				{ id: 'uniform', description: '蓝色制服' },
				{ id: 'seasonal', description: '冬季外套' },
			],
		},
	]
	const survivors: { path: string; bytes: Uint8Array }[] = []
	{
		using project = await Project.open(book.projectDir)
		const rows = project.database
			.prepare(
				`SELECT cache_path FROM visual_candidate
				WHERE work_id = ? AND card_id = 'ada' AND costume_id = 'uniform'
				ORDER BY candidate_index`,
			)
			.all(workId) as { cache_path: string }[]
		if (!rows.length) throw new Error('Expected journaled uniform candidates')
		for (const row of rows)
			survivors.push({
				path: row.cache_path,
				bytes: await project.readFile(row.cache_path),
			})
	}
	const batches = costumeBatch.mock.calls.length

	// 重开工程：探针按逐造型判定看到 ada/seasonal 的缺口——uniform 已有
	// 版本行不再画。恢复落齐后两套造型都有版本组。
	const reopened = await production()
	await reopened.remember(workId, book.projectDir)
	const session2 = await reopened.get(workId)
	await vi.waitFor(
		() => {
			const groups = session2.snapshot().visual?.groups ?? []
			expect(
				groups.some(
					(group) =>
						group.cardId === 'ada' &&
						group.costumeId === 'seasonal' &&
						group.versions.length > 0,
				),
			).toBe(true)
		},
		{ timeout: 10_000 },
	)
	// 只补了缺失的一套：批次调用次数恰好 +1（ada/seasonal 一组一批）。
	expect(costumeBatch.mock.calls.length).toBe(batches + 1)
	// uniform 的文件字节逐张不动：恢复经存在性检查复用，没重画一张。
	{
		using project = await Project.open(book.projectDir)
		for (const survivor of survivors)
			expect(await project.readFile(survivor.path)).toEqual(survivor.bytes)
	}
	await reopened.close()
	hosts.splice(hosts.indexOf(reopened), 1)
}, 30_000)

/**
 * 整批失败不自杀循环 + 区分一时性失败与永久性失败（task06 修复轮 + task18）：
 * - 一时性失败（网络/超时/限流）：数据库不留版本行也不打永久标记，同一次会话内
 *   探针只在开启路径跑一次（无会话内自杀循环），重开工程后恢复探针仍按缺口重启一轮。
 * - 永久性失败（模型不支持/内容审核拒绝）：持久化「已放弃自动重试」标记（autoRetryGivenUp），
 *   重开工程与恢复探针不再自动重画（零出图请求、零 costumeBatch 调用），快照仍保留空组、
 *   failed 计数与 autoRetryGivenUp 供界面展示失败原因与手动重画入口。
 */
test('wholly failed costume groups (transient) relaunch once per session without an in-session loop', async () => {
	const { book, workId, host, session } = await prepareToWorkbench()
	// 批次整批一时性失败（提供方网络/限流形状）：候选零落盘、版本行零登记、
	// 不写永久性失败标记——ada/uniform 成为普通落空组。
	failedGroups.add('ada/uniform')
	await session.finalizeCard({ workId, cardId: 'style' }).catch(() => {})
	// 等火忘批次落定：落空组透出快照（versions 空 + 无版本行 + 无永久标记）。
	await vi.waitFor(
		() => {
			const group = session
				.snapshot()
				.visual?.groups.find(
					(entry) => entry.cardId === 'ada' && entry.costumeId === 'uniform',
				)
			expect(group).toBeDefined()
			expect(group?.versions.length).toBe(0)
			expect(group?.failed).toBeGreaterThan(0)
			expect(group?.autoRetryGivenUp).toBeUndefined()
		},
		{ timeout: 10_000 },
	)
	const batchesInSession = costumeBatch.mock.calls.length
	// 会话内不重试：批次落定后再等一拍，确认没有第二次启动（在飞守卫 +
	// 探针只在开启路径跑——自杀循环不存在）。
	await new Promise((resolve) => setTimeout(resolve, 500))
	expect(costumeBatch.mock.calls.length).toBe(batchesInSession)
	await host.close()
	hosts.splice(hosts.indexOf(host), 1)

	// 重开工程：探针看到缺口（全败组没有版本行且无永久标记）再跑一轮——
	// 仍然全败，落空组重新透出，但同一次会话内依旧只跑一轮。
	const reopened = await production()
	await reopened.remember(workId, book.projectDir)
	const session2 = await reopened.get(workId)
	await vi.waitFor(
		() => {
			const group = session2
				.snapshot()
				.visual?.groups.find(
					(entry) => entry.cardId === 'ada' && entry.costumeId === 'uniform',
				)
			expect(group).toBeDefined()
			expect(group?.versions.length).toBe(0)
			expect(group?.failed).toBeGreaterThan(0)
			expect(group?.autoRetryGivenUp).toBeUndefined()
		},
		{ timeout: 10_000 },
	)
	const batchesAfterReopen = costumeBatch.mock.calls.length
	expect(batchesAfterReopen).toBe(batchesInSession + 1)
	await new Promise((resolve) => setTimeout(resolve, 500))
	expect(costumeBatch.mock.calls.length).toBe(batchesAfterReopen)
	await reopened.close()
	hosts.splice(hosts.indexOf(reopened), 1)
}, 30_000)

test('wholly failed costume groups (permanent) do not relaunch on reopen and burn zero requests', async () => {
	const { book, workId, host, session } = await prepareToWorkbench()
	const failure = {
		reason: 'unsupported' as const,
		message: '透明底能力不支持；请换图片模型。',
	}
	permanentGroups.set('ada/uniform', failure)
	await session.finalizeCard({ workId, cardId: 'style' }).catch(() => {})
	await vi.waitFor(
		() => {
			const group = session
				.snapshot()
				.visual?.groups.find(
					(entry) => entry.cardId === 'ada' && entry.costumeId === 'uniform',
				)
			expect(group?.versions.length).toBe(0)
			expect(group?.failed).toBe(3)
			expect(group?.autoRetryGivenUp).toEqual(failure)
		},
		{ timeout: 10_000 },
	)
	const batchesBeforeReopen = costumeBatch.mock.calls.length
	const requestsBeforeReopen = requests.length
	// 等一拍：确认同一次会话内没有第二次自动启动。
	await new Promise((resolve) => setTimeout(resolve, 500))
	expect(costumeBatch.mock.calls.length).toBe(batchesBeforeReopen)
	await host.close()
	hosts.splice(hosts.indexOf(host), 1)

	// 重开工程：恢复探针跳过已放弃自动重试的组——零出图请求、零批次调用，
	// 但工作台快照仍完整投影空组、failed 计数与 autoRetryGivenUp 原因。
	const reopened = await production()
	await reopened.remember(workId, book.projectDir)
	const session2 = await reopened.get(workId)
	// 等一拍：开启路径探针是异步后置检查，留一拍确认没有发出新批次。
	await new Promise((resolve) => setTimeout(resolve, 300))
	expect(costumeBatch.mock.calls.length).toBe(batchesBeforeReopen)
	expect(requests.length).toBe(requestsBeforeReopen)
	const groupAfterReopen = session2
		.snapshot()
		.visual?.groups.find(
			(entry) => entry.cardId === 'ada' && entry.costumeId === 'uniform',
		)
	expect(groupAfterReopen?.versions).toEqual([])
	expect(groupAfterReopen?.failed).toBe(3)
	expect(groupAfterReopen?.autoRetryGivenUp).toEqual(failure)
	await reopened.close()
	hosts.splice(hosts.indexOf(reopened), 1)
}, 30_000)

/**
 * 永久性失败后的手动重画语义（task18）：
 * - 重开后仍可发起手动重画（空组重试）；
 * - 若手动重画再次因永久性原因整组失败，覆写持久化标记并继续阻止后续重开自动重试；
 * - 若手动重画成功产出候选，清掉永久性失败标记与 failed 计数，之后再次重开直接投影真实版本且零重画。
 */
test('permanent failure supports manual redraw: permanent re-failure rewrites marker and success clears it across reopen', async () => {
	const { book, workId, host, session } = await prepareToWorkbench()
	const initialFailure = {
		reason: 'content_policy' as const,
		message: '内容审核拒绝了该造型的请求',
	}
	permanentGroups.set('ada/uniform', initialFailure)
	await session.finalizeCard({ workId, cardId: 'style' })
	await vi.waitFor(
		() => {
			const group = session
				.snapshot()
				.visual?.groups.find(
					(entry) => entry.cardId === 'ada' && entry.costumeId === 'uniform',
				)
			expect(group?.versions).toEqual([])
			expect(group?.failed).toBe(3)
			expect(group?.autoRetryGivenUp).toEqual(initialFailure)
		},
		{ timeout: 10_000 },
	)
	const batchesAfterFirstRun = costumeBatch.mock.calls.length
	await host.close()
	hosts.splice(hosts.indexOf(host), 1)

	// 第一次重开：不自动出图，仍透出 failed + autoRetryGivenUp。
	const second = await production()
	await second.remember(workId, book.projectDir)
	const session2 = await second.get(workId)
	await new Promise((resolve) => setTimeout(resolve, 200))
	expect(costumeBatch.mock.calls.length).toBe(batchesAfterFirstRun)
	expect(
		session2
			.snapshot()
			.visual?.groups.find(
				(entry) => entry.cardId === 'ada' && entry.costumeId === 'uniform',
			)?.autoRetryGivenUp,
	).toEqual(initialFailure)

	// 手动重画再次整组永久性失败：覆写 reason / message / failed 计数，标记不丢。
	const secondFailure = {
		reason: 'unsupported' as const,
		message: '该模型不支持透明底生成',
	}
	permanentRedraws.set('ada/uniform', secondFailure)
	await session2.redrawCandidates({
		workId,
		cardId: 'ada',
		costumeId: 'uniform',
		baseVersion: 1,
		baseCandidateIndex: 1,
		note: '',
		count: 2,
	})
	await vi.waitFor(
		() => {
			const group = session2
				.snapshot()
				.visual?.groups.find(
					(entry) => entry.cardId === 'ada' && entry.costumeId === 'uniform',
				)
			expect(group?.drawing).toBeUndefined()
			expect(group?.versions).toEqual([])
			expect(group?.failed).toBe(2)
			expect(group?.autoRetryGivenUp).toEqual(secondFailure)
		},
		{ timeout: 10_000 },
	)
	await second.close()
	hosts.splice(hosts.indexOf(second), 1)

	// 再次重开：覆写后的标记生效，依旧不自动出图且展示最新原因与失败张数。
	const third = await production()
	await third.remember(workId, book.projectDir)
	const session3 = await third.get(workId)
	await new Promise((resolve) => setTimeout(resolve, 200))
	expect(costumeBatch.mock.calls.length).toBe(batchesAfterFirstRun)
	const beforeManualSuccess = session3
		.snapshot()
		.visual?.groups.find(
			(entry) => entry.cardId === 'ada' && entry.costumeId === 'uniform',
		)
	expect(beforeManualSuccess?.failed).toBe(2)
	expect(beforeManualSuccess?.autoRetryGivenUp).toEqual(secondFailure)

	// 手动重画成功：产出候选版本并清除永久性失败标记与 failed 计数。
	permanentRedraws.clear()
	await session3.redrawCandidates({
		workId,
		cardId: 'ada',
		costumeId: 'uniform',
		baseVersion: 1,
		baseCandidateIndex: 1,
		note: '',
		count: 2,
	})
	await vi.waitFor(
		() => {
			const group = session3
				.snapshot()
				.visual?.groups.find(
					(entry) => entry.cardId === 'ada' && entry.costumeId === 'uniform',
				)
			expect(group?.drawing).toBeUndefined()
			expect(group?.versions.length).toBe(1)
			expect(group?.failed).toBeUndefined()
			expect(group?.autoRetryGivenUp).toBeUndefined()
		},
		{ timeout: 10_000 },
	)
	{
		using project = await Project.open(book.projectDir)
		expect(
			project.database
				.prepare('SELECT 1 FROM visual_group_failure WHERE work_id = ?')
				.get(workId),
		).toBeUndefined()
	}
	await third.close()
	hosts.splice(hosts.indexOf(third), 1)

	// 清除标记后再次重开：直接从库里恢复真实版本，不重画、无 failed/autoRetryGivenUp。
	const fourth = await production()
	await fourth.remember(workId, book.projectDir)
	const session4 = await fourth.get(workId)
	await new Promise((resolve) => setTimeout(resolve, 200))
	expect(costumeBatch.mock.calls.length).toBe(batchesAfterFirstRun)
	const finalGroup = session4
		.snapshot()
		.visual?.groups.find(
			(entry) => entry.cardId === 'ada' && entry.costumeId === 'uniform',
		)
	expect(finalGroup?.versions.length).toBe(1)
	expect(finalGroup?.failed).toBeUndefined()
	expect(finalGroup?.autoRetryGivenUp).toBeUndefined()
	await fourth.close()
	hosts.splice(hosts.indexOf(fourth), 1)
}, 45_000)

/**
 * 更换图片模型使永久性失败标记失效（task18）：
 * 同模型重开不重画；更换图片模型（model 或 family 改变）后重开，旧标记被清掉，
 * 恢复探针重新起批画图并收敛到真实版本。
 */
test('changing the image model clears stale permanent failure markers and lets reopen recovery draw again', async () => {
	mockImageModel = {
		model: 'image-model-a',
		family: 'openai',
		concurrency: 1,
	}
	const { book, workId, host, session } = await prepareToWorkbench()
	permanentGroups.set('ada/uniform', {
		reason: 'unsupported',
		message: '模型 A 不支持透明底',
	})
	await session.finalizeCard({ workId, cardId: 'style' })
	await vi.waitFor(
		() => {
			const group = session
				.snapshot()
				.visual?.groups.find(
					(entry) => entry.cardId === 'ada' && entry.costumeId === 'uniform',
				)
			expect(group?.versions).toEqual([])
			expect(group?.autoRetryGivenUp?.reason).toBe('unsupported')
		},
		{ timeout: 10_000 },
	)
	const batchesAfterFailure = costumeBatch.mock.calls.length
	await host.close()
	hosts.splice(hosts.indexOf(host), 1)

	// 同一模型重开：仍不重画。
	const sameModelReopen = await production()
	await sameModelReopen.remember(workId, book.projectDir)
	const sameSession = await sameModelReopen.get(workId)
	await new Promise((resolve) => setTimeout(resolve, 200))
	expect(costumeBatch.mock.calls.length).toBe(batchesAfterFailure)
	expect(
		sameSession
			.snapshot()
			.visual?.groups.find(
				(entry) => entry.cardId === 'ada' && entry.costumeId === 'uniform',
			)?.autoRetryGivenUp?.reason,
	).toBe('unsupported')
	await sameModelReopen.close()
	hosts.splice(hosts.indexOf(sameModelReopen), 1)

	// 更换图片模型后重开：陈旧标记被清除，恢复探针重新起批并产出真实版本。
	mockImageModel = {
		model: 'image-model-b',
		family: 'openai',
		concurrency: 1,
	}
	permanentGroups.clear()
	const switchedReopen = await production()
	await switchedReopen.remember(workId, book.projectDir)
	const switchedSession = await switchedReopen.get(workId)
	await vi.waitFor(
		() => {
			const group = switchedSession
				.snapshot()
				.visual?.groups.find(
					(entry) => entry.cardId === 'ada' && entry.costumeId === 'uniform',
				)
			expect(group?.versions.length).toBe(1)
			expect(group?.failed).toBeUndefined()
			expect(group?.autoRetryGivenUp).toBeUndefined()
		},
		{ timeout: 10_000 },
	)
	expect(costumeBatch.mock.calls.length).toBe(batchesAfterFailure + 1)
	{
		using project = await Project.open(book.projectDir)
		expect(
			project.database
				.prepare('SELECT 1 FROM visual_group_failure WHERE work_id = ?')
				.get(workId),
		).toBeUndefined()
	}
	await switchedReopen.close()
	hosts.splice(hosts.indexOf(switchedReopen), 1)
}, 45_000)

/**
 * 准备腿批次重跑清陈旧失败计数：首轮批次落空（failed 计入快照）后，
 * 重开工程触发的恢复批次全成时必须把组的 failed 透出清掉——准备腿
 * 的记账只 set 不 delete 会把陈旧计数永远留在快照里，界面对着画成的
 * 候选还挂着上一轮的失败张数。恢复经探针 + 首批补画通道（session 的
 * 准备腿批次路径），不是重画命令——两者的记账代码是两段。
 */
test('a fully successful recovery batch clears the stale failed count of the preparation leg', async () => {
	const { book, workId, host, session } = await prepareToWorkbench()
	// 首轮批次整批落空：快照透出落空组 + failed 计数（task06-d 的重试
	// 入口形状）。落空先于定稿挂好——定稿副作用的首批补画就是第一轮。
	failedGroups.add('ada/uniform')
	await session.finalizeCard({ workId, cardId: 'style' })
	await vi.waitFor(
		() => {
			const group = session
				.snapshot()
				.visual?.groups.find(
					(entry) => entry.cardId === 'ada' && entry.costumeId === 'uniform',
				)
			expect(group?.versions.length).toBe(0)
			expect(group?.failed).toBeGreaterThan(0)
		},
		{ timeout: 10_000 },
	)
	// 崩溃窗口的持久形状：批次死在落空之后，工程数据库里没有任何版本行
	// （落空本来就不建行）——与「wholly failed costume groups」同一形状。
	// 新一轮会话内存清空：workbenchFailed 归零，恢复批次由开启探针启动。
	await host.close()
	hosts.splice(hosts.indexOf(host), 1)

	// 第二轮恢复仍落空：落空计数落进新会话的 workbenchFailed（同一次
	// 会话内探针只跑一轮——计数在内存里留到会话结束，快照透出它）。
	const second = await production()
	await second.remember(workId, book.projectDir)
	const session2 = await second.get(workId)
	await vi.waitFor(
		() => {
			const group = session2
				.snapshot()
				.visual?.groups.find(
					(entry) => entry.cardId === 'ada' && entry.costumeId === 'uniform',
				)
			expect(group?.versions.length).toBe(0)
			expect(group?.failed).toBeGreaterThan(0)
		},
		{ timeout: 10_000 },
	)
	// 关键截面：同一个会话内提供方恢复，再定稿画风卡触发首批补画——
	// 画风已 final 时 finalizeCard 幂等不重启批次，所以改用探针语义之外
	// 的恢复通道不成立；这里直接在库层把画风卡退回草稿再重新定稿，
	// 让全成批次走 runCostumeBatches 的准备腿记账路径（else-delete）。
	// 不这么做的话全成只能经重画命令验证——那是另一段记账代码。
	{
		using project = await Project.open(book.projectDir)
		project.database
			.prepare(
				`UPDATE visual_card SET status = 'draft'
				WHERE work_id = ? AND card_id = 'style'`,
			)
			.run(workId)
	}
	// 计数探针：重新定稿必须真的重启首批补画批次（重开再定稿会再次
	// 到达 launchFirstCostumeBatch）——不增计数说明全成走的是别的通道，
	// 本测试对 else-delete 的验证即告失效。
	const batchesBefore = costumeBatch.mock.calls.length
	failedGroups.delete('ada/uniform')
	await session2.finalizeCard({ workId, cardId: 'style' })
	await vi.waitFor(
		() => {
			const group = session2
				.snapshot()
				.visual?.groups.find(
					(entry) => entry.cardId === 'ada' && entry.costumeId === 'uniform',
				)
			expect(group?.drawing).toBeUndefined()
			expect(group?.versions.length).toBeGreaterThan(0)
		},
		{ timeout: 10_000 },
	)
	expect(costumeBatch.mock.calls.length).toBeGreaterThan(batchesBefore)
	// 全成落定后快照不得再透出失败计数：版本行已在库里，failed 来自
	// 会话内存的 workbenchFailed——else-delete 缺失时这轮全成不会清掉
	// 第二轮留下的陈旧计数。
	const settled = session2
		.snapshot()
		.visual?.groups.find(
			(entry) => entry.cardId === 'ada' && entry.costumeId === 'uniform',
		)
	expect(settled?.failed).toBeUndefined()
	await second.close()
	hosts.splice(hosts.indexOf(second), 1)
}, 30_000)

/**
 * 画风样张组（style/sample）永久性失败后的重开与手动重画语义（task 18）：
 * - 样张整组因永久性原因失败后记入 emptyCostumeGroups + visual_group_failure；
 * - 关闭再重开工程时零出图请求、快照仍保留空组、failed 与 autoRetryGivenUp；
 * - 手动调用 drawStyleSamples 若再次永久性失败则覆写标记，成功则清除标记与失败计数。
 */
test('permanent style/sample failure skips auto-redraw on reopen and supports manual drawStyleSamples recovery', async () => {
	const initialFailure = {
		reason: 'unsupported' as const,
		message: '当前模型不支持画风样张出图',
	}
	permanentGroups.set('style/sample', initialFailure)
	const { book, workId, host, session } = await prepareToWorkbench({
		references: false,
	})
	await vi.waitFor(
		() => {
			const group = session
				.snapshot()
				.visual?.groups.find(
					(entry) => entry.cardId === 'style' && entry.costumeId === 'sample',
				)
			expect(group?.versions).toEqual([])
			expect(group?.failed).toBe(1)
			expect(group?.autoRetryGivenUp).toEqual(initialFailure)
		},
		{ timeout: 10_000 },
	)
	const samplesBeforeReopen = styleSampleBatch.mock.calls.length
	const requestsBeforeReopen = requests.length
	await host.close()
	hosts.splice(hosts.indexOf(host), 1)

	const reopened = await production()
	await reopened.remember(workId, book.projectDir)
	const session2 = await reopened.get(workId)
	// 开启路径探针是异步后置检查，留一拍确认没有发出新批次。
	await new Promise((resolve) => setTimeout(resolve, 250))
	expect(styleSampleBatch.mock.calls.length).toBe(samplesBeforeReopen)
	expect(requests.length).toBe(requestsBeforeReopen)
	const reopenedGroup = session2
		.snapshot()
		.visual?.groups.find(
			(entry) => entry.cardId === 'style' && entry.costumeId === 'sample',
		)
	expect(reopenedGroup?.versions).toEqual([])
	expect(reopenedGroup?.failed).toBe(1)
	expect(reopenedGroup?.autoRetryGivenUp).toEqual(initialFailure)

	const secondFailure = {
		reason: 'content_policy' as const,
		message: '样张触发审核规则',
	}
	permanentGroups.set('style/sample', secondFailure)
	await session2.drawStyleSamples({ workId })
	await vi.waitFor(
		() => {
			const group = session2
				.snapshot()
				.visual?.groups.find(
					(entry) => entry.cardId === 'style' && entry.costumeId === 'sample',
				)
			expect(group?.drawing).toBeUndefined()
			expect(group?.versions).toEqual([])
			expect(group?.failed).toBe(1)
			expect(group?.autoRetryGivenUp).toEqual(secondFailure)
		},
		{ timeout: 10_000 },
	)

	permanentGroups.clear()
	await session2.drawStyleSamples({ workId })
	await vi.waitFor(
		() => {
			const group = session2
				.snapshot()
				.visual?.groups.find(
					(entry) => entry.cardId === 'style' && entry.costumeId === 'sample',
				)
			expect(group?.drawing).toBeUndefined()
			expect(group?.versions.length).toBe(1)
			expect(group?.failed).toBeUndefined()
			expect(group?.autoRetryGivenUp).toBeUndefined()
		},
		{ timeout: 10_000 },
	)
	{
		using project = await Project.open(book.projectDir)
		expect(
			project.database
				.prepare(
					"SELECT 1 FROM visual_group_failure WHERE work_id = ? AND card_id = 'style' AND costume_id = 'sample'",
				)
				.get(workId),
		).toBeUndefined()
	}
	await reopened.close()
	hosts.splice(hosts.indexOf(reopened), 1)
}, 30_000)
