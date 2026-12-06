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
import { picture } from '../fixtures/cassettes/m1b-art/fixture'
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
 * 视觉设定工作台（task 06）后的流程语义：章节行只在放行条件
 * （firstChapterReady：画风卡与全部第一章主要角色卡定稿）首次成立时提交。
 * 测试一的作品没有第一章主要角色卡，创作者定稿画风卡即放行——「确认后
 * 制作真的活着」的等价工作台驱动；测试二开 autoFinalize，准备阶段自动
 * 定稿并画造型候选，停止落在候选批次在飞时——准备的全部文本单元那时
 * 已落 journal，重启零成本收敛的观测与旧确认点时代一致。
 *
 * The seam mirrors m4-series-production: mocked production-worker, real
 * createProduction + Project.open, real sqlite, synthetic provider fetch.
 * 候选批次不再经 chapterWorker 的 art() mock——工作台流程由 session 直接
 * 经出图后端绘制，画师的 slots、出图与审核全部走合成 fetch 的真实接缝。
 */

const workers = new Map<string, ScriptedWorker>()
// 设定集角色按测试切换：测试一不放角色（画风卡定稿即放行）；测试二放一个
// 第一章主要角色，造型候选批次才有得画、停止才有得拦。mock 工厂在模块
// 加载时只求值一次，角色列表在每次 productionBible 调用时现读。
let bibleCharacters: unknown[] = []
vi.mock('../../packages/creator/src/project/production-worker', () => ({
	productionModels: async () => ({
		organizer: connection,
		director: connection,
		// 造型候选与主视觉的画师/审核走真实管线：画slots 用 main，审核用
		// visual——都指到同一个离线连接，由合成 fetch 按 finish tool 应答。
		main: connection,
		portrait: connection,
		fast: connection,
		visual: connection,
		image: {
			baseUrl: 'https://relay.invalid/v1',
			apiKey: 'offline',
			model: 'offline-image',
			concurrency: 1,
			retries: 0,
			quality: 'low' as const,
			nativeMaxEdge: 1536,
			postProcess: 'off' as const,
			upscaleTier: 'anime' as const,
		},
	}),
	productionBible: async () => ({
		art: {
			style: { id: 'style', status: 'candidate', description: 'Candidate' },
			characters: bibleCharacters,
		},
	}),
	chapterWorker: (_project: Project, _volumeId: string, work: Work) => ({
		// 工作台流程的候选绘制不经过这个接缝；art 只剩章节出图步骤的消费面，
		// 本文件的两个测试都到不了章节出图（worker 是 ScriptedWorker）。
		art: () => ({}),
		worker: workers.get(work.workId),
		setModels: () => {},
		setWork: () => {},
	}),
}))

/**
 * Reaching the end of preparation — or even the first candidate batch — is a
 * whole preparation leg: chapter previews, synthesis and screening must
 * settle before the candidate batch can start. That cost is inherent and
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
let preparationRequests: string[]
let events: EventEnvelope[]
// 出图拦阻点：测试二在首张候选的出图应答里挂起，停止由此落在批次在飞时。
// imageGate 挂上时第一个 generations 请求等它放行；imageGenerationArrived
// 在每次出图请求到达时落定，测试据此确知批次在飞。
let imageGate: PromiseWithResolvers<void> | undefined
let imageGenerationArrived: PromiseWithResolvers<void>

beforeEach(async () => {
	root = await tempdir('novelive-stop-restart-')
	hosts = []
	requests = []
	preparationRequests = []
	events = []
	bibleCharacters = []
	imageGate = undefined
	imageGenerationArrived = Promise.withResolvers()
})
afterEach(async () => {
	for (const host of hosts) await host.close()
	workers.clear()
	await rm(root, { recursive: true, force: true })
})

/** 画师 slots / 视觉审核 / 出图与下载的最小诚实应答：工作台候选批次经
 * 真实管线绘制，三者缺一不可。文本侧的 preview/digest/arcs 是准备阶段
 * 的 journal 单元；画像师与审核也是文本请求但属视觉批次——重启收敛的
 * 零成本断言只数准备单元（preview/synthesis），与旧测试注释的语义相同。 */
const synthetic: typeof fetch = async (input, init) => {
	const request = new Request(input, init)
	const url = new URL(request.url)
	if (request.method === 'GET') {
		// 出图下载：bytes 与生成时无关，只要是一张真 PNG。
		return new Response(new Uint8Array(await picture(64, 96, true)), {
			headers: { 'content-type': 'image/png' },
		})
	}
	if (/^\/v1\/images\/(generations|edits)$/.test(url.pathname)) {
		imageGenerationArrived.resolve()
		if (imageGate) await imageGate.promise
		return Response.json({
			data: [{ url: 'https://relay.invalid/v1/download/candidate.png' }],
			usage: { total_tokens: 700 },
		})
	}
	const body = await request.json()
	const prompt = kernelRequestText(body)
	const tools = kernelFinishTools(body)
	requests.push(prompt)
	// 收敛断言只数准备的 journal 单元（preview/digest/synthesis）；画师
	// slots 与视觉审核属视觉批次，重画重审不算准备重烧（与旧测试注释
	// 「for preview or synthesis」同一语义）。
	if (isPreviewSegmentRequest(body)) preparationRequests.push('preview')
	else if (isDigestRequest(body)) preparationRequests.push('digest')
	else if (
		!tools.includes('submit_image_slots') &&
		!tools.includes('submit_visual_audit')
	)
		preparationRequests.push('synthesis')
	if (tools.includes('submit_image_slots'))
		return kernelSse('submit_image_slots', {
			subject: 'A traveler by the shore.',
			pose: 'standing',
			camera: 'wide shot',
			lighting: 'dusk light',
			mood: 'quiet',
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
 * full preview → synthesis preparation chain. */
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
	// request is in the air, but the run has not finished preparation —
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
	// finish honestly: preparation done and the workbench cards registered
	// in draft — 工作台流程里准备不再停在 confirm-visual，也没有人替创作者
	// 定稿，章节行此时一行都不该存在（开工前不存在行）。
	await session2.continue()
	await vi.waitFor(
		() => expect(session2.snapshot().preparation?.status).toBe('done'),
		PREPARATION_WAIT,
	)
	const drafted = session2.snapshot()
	expect(drafted.visual?.cards).toEqual([
		expect.objectContaining({ cardId: 'style', status: 'draft' }),
	])
	expect(drafted.visual?.gates).toEqual({
		styleFinal: false,
		firstChapterReady: false,
	})
	expect(await chapterRows(book.projectDir, workId)).toEqual([])
	using project = await Project.open(book.projectDir)
	const work = await project.read(
		projectFiles.work(
			(await project.read(projectFiles.series)).volumeIds[0],
			workId,
		),
	)
	// 创作者定稿画风卡（确认点 1 的工作台等价物）：本作没有第一章主要
	// 角色卡，画风定稿即放行——章节行此刻提交，第一章自动开工。
	await session2.finalizeCard({ workId, cardId: 'style' })
	expect(await chapterRows(book.projectDir, workId)).toEqual(work.chapterIds)
	expect(session2.snapshot().visual?.gates).toEqual({
		styleFinal: true,
		firstChapterReady: true,
	})
	// The exact collision the cassette author hit, replayed deterministically
	// against the live seam: the stopped leg's abort-oblivious continuation
	// reaches queue.start after the relaunch already committed the same
	// chapters. The idempotent start must absorb the duplicate instead of
	// throwing UNIQUE constraint failed — the PRIMARY KEY can never poison
	// a run, no matter how the launcher races interleave.
	session2.queue.start(workId, work.chapterIds)
	expect(await chapterRows(book.projectDir, workId)).toEqual(work.chapterIds)
	expect(session2.snapshot().preparation?.status).toBe('done')
	// 定稿放行后制作真的活着：不是卡在毒化的队列上，第一章写出开工。
	const worker = workers.get(workId)
	if (!worker) throw new Error('Missing fixture worker')
	await vi.waitFor(() => expect(worker.count('write:ch0001')).toBe(1))
})

test('continue after stop+restart with fully journaled preparation resolves promptly', async () => {
	// 放一个第一章主要角色：autoFinalize 的准备在文本单元全部落 journal
	// 之后画造型候选——批次在飞即是「准备接近完成但还没完」的确定性窗口。
	bibleCharacters = [
		{
			id: 'ada',
			status: 'candidate',
			name: 'Ada',
			aliases: [],
			major: true,
			firstSeenChapter: 'ch0001',
			costumes: [{ id: 'uniform', description: '蓝色制服' }],
		},
	]
	const book = await seed()
	const [workId] = book.workIds
	// autoFinalize（取代「已有参考图时停在确认点 1」）：准备阶段自动定稿
	// 画风卡，造型候选批次由此在准备内部开画；设置必须在 start 前写好。
	{
		using project = await Project.open(book.projectDir)
		const series = await project.read(projectFiles.series)
		const file = projectFiles.work(series.volumeIds[0], book.workIds[0])
		const seededWork = await project.read(file)
		await project.write(file, {
			...seededWork,
			settings: { ...seededWork.settings, autoFinalize: true },
		})
	}
	const host = production()
	await host.remember(workId, book.projectDir)
	const session = await host.get(workId)
	// Let the first preparation run nearly complete: every preview and
	// synthesis unit lands in the journal, then stop while the candidate
	// batch is still painting — the restart's preparation is then entirely
	// journal-reused on the text side, the exact shape that starved
	// launchedUnderway. 拦阻挂在首张候选的出图应答里：那时批次文本单元
	// （画师 slots）已落定，出图是刻意不入 journal 的一步——停止 provably
	// 落在准备 mid-flight。
	// 挂上出图闸：第一个 generations 请求到达即挂起，准备由此停在候选
	// 批次在飞中——一个可确定性等待的形状，而不是race批次完成。
	imageGate = Promise.withResolvers()
	await session.start()
	await imageGenerationArrived.promise
	// 出图应答已挂起：准备处在候选批次在飞中。停止、放行、关停整个服务。
	const stopping = session.stop()
	imageGate.resolve()
	const stopped = await stopping
	expect(stopped.preparationStopped).toBe(true)
	await host.close()
	hosts.splice(hosts.indexOf(host), 1)
	const count = preparationRequests.length
	const reopened = production()
	await reopened.remember(workId, book.projectDir)
	const session2 = await reopened.get(workId)
	// Deterministic event ordering, not a wall-clock timeout: the continue
	// promise must settle before the relaunched preparation finishes —
	// observed by racing the command against the preparation reaching done.
	// With the liveness contract broken the command only unblocked at
	// teardown; with it fixed the command resolves first, done arrives after.
	const order: string[] = []
	const continued = session2.continue().then(
		() => order.push('continue'),
		(error) => order.push(`error:${error?.code ?? error}`),
	)
	await vi.waitFor(() => {
		if (session2.snapshot().preparation?.status === 'failed')
			throw new Error(
				`Preparation failed: ${JSON.stringify(session2.snapshot().preparation)}`,
			)
		expect(session2.snapshot().preparation?.status).toBe('done')
	}, PREPARATION_WAIT)
	order.push('done')
	await continued
	expect(order[0]).toBe('continue')
	expect(order).toEqual(['continue', 'done'])
	expect(session2.snapshot().preparation?.status).toBe('done')
	// autoFinalize 的终态：候选落库、角色卡自动定稿、放行条件成立——
	// 章节行在准备内部提交，第一章自动开工。
	expect(await chapterRows(book.projectDir, workId)).toEqual([
		'ch0001',
		'ch0002',
	])
	expect(session2.snapshot().visual?.gates).toEqual({
		styleFinal: true,
		firstChapterReady: true,
	})
	// The restart's preparation text units were fully journaled: not one new
	// preview/synthesis request burned after the restart. 出图刻意不入
	// journal（字节重画不计文本请求），画师/审核经 journal 命中或重出都
	// 不在此断言范围——与旧测试注释「for preview or synthesis」同一语义。
	expect(preparationRequests.length).toBe(count)
})
