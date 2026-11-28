import { EventEmitter, once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatVersion, projectFiles } from '@novelive/format/model'
import sharp from 'sharp'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createConfigStore } from '../../packages/creator/src/config'
import type {
	Command,
	CommandInput,
	CreatorFrame,
} from '../../packages/creator/src/contract'
import { productionChapterRecordEvent } from '../../packages/creator/src/contract/production'
import { ProjectEditor } from '../../packages/creator/src/editor/history'
import { CreativeRevisions } from '../../packages/creator/src/editor/revisions'
import {
	captureChapterRules,
	saveRules,
} from '../../packages/creator/src/editor/rules'
import { importTxtProject } from '../../packages/creator/src/import/wizard'
import { Project } from '../../packages/creator/src/project'
import { createProduction } from '../../packages/creator/src/project/production'
import {
	chapterWorker,
	productionBible,
	productionModels,
} from '../../packages/creator/src/project/production-worker'
import { createReplayFetch } from '../../packages/creator/src/replay'
import { ChapterScheduler } from '../../packages/creator/src/scheduler/chapter'
import {
	chapterImageBudget,
	projectSpend,
	quoteSpend,
	type RunBudget,
	requestedOutputTokens,
	SpendBudgetError,
} from '../../packages/creator/src/usage/spend'
import { bible } from '../fixtures/cassettes/m1b-art/fixture'
import { configuration, original } from '../fixtures/cassettes/m1b-gate/fixture'
import {
	isDigestRequest,
	isPreviewSegmentRequest,
	kernelSse,
	kernelSseTurn,
} from '../fixtures/kernel-sse'
import { ScriptedWorker } from '../fixtures/scheduler/m1b/worker'
import { createTestCipher, testCipherKey } from '../fixtures/test-cipher'
import { writerFlow } from '../fixtures/writer-flow'

let directory: string

beforeEach(async () => {
	vi.stubEnv('NL_REPLAY', '')
	directory = await mkdtemp(join(tmpdir(), 'novelive-production-worker-'))
})
afterEach(async () => {
	vi.unstubAllEnvs()
	await rm(directory, { recursive: true, force: true })
})

async function fixture(source = original) {
	const sourcePath = join(directory, 'paper-boat.txt')
	await writeFile(sourcePath, source)
	const imported = await importTxtProject({
		sourcePath,
		folder: directory,
		title: 'Paper boat',
		encoding: 'utf-8',
		references: [],
	})
	if (imported.status !== 'ready') throw new Error('Fixture import failed')
	return imported
}

function completion(payload: unknown, finish = 'stop') {
	const content =
		typeof payload === 'string' ? payload : JSON.stringify(payload)
	const lines = [
		{
			choices: [
				{
					index: 0,
					delta: { role: 'assistant', content },
					finish_reason: null,
				},
			],
		},
		{ choices: [{ index: 0, delta: {}, finish_reason: finish }] },
		{ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } },
	]
	return new Response(
		`${lines.map((line) => `data: ${JSON.stringify(line)}\n\n`).join('')}data: [DONE]\n\n`,
		{
			headers: { 'content-type': 'text/event-stream' },
		},
	)
}

test('reopening a saved synthesis candidate omits invalid style images from the art Bible', async () => {
	const { projectDir, workId } = await fixture()
	using project = await Project.open(projectDir)
	const file = projectFiles.style({ level: 'series' })
	const style = {
		...bible.style,
		status: 'candidate' as const,
		references: [{ path: 'ch0001', description: 'Chapter, not an image' }],
	}
	await project.write(file, { formatVersion, entries: [style] })
	const saved = await project.read(file)
	const { art } = await productionBible(project, 'v0001', workId)
	expect(art.style).toMatchObject({
		id: style.id,
		description: style.description,
	})
	expect(art.style.references).toBeUndefined()
	expect(await project.read(file)).toEqual(saved)
})

test('staging and portrait painting dispatch to their configured role models', async () => {
	const { projectDir, workId } = await fixture()
	using project = await Project.open(projectDir)
	const work = await project.read(projectFiles.work('v0001', workId))
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update({
		...configuration,
		production: {
			roleModels: { artist: 'fast', 'painter-portrait': 'visual' },
		},
	})
	const requests: string[] = []
	let painterOutput: unknown
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const req = new Request(input, init)
		if (req.url.includes('/images/'))
			return Response.json({ data: [{ b64_json: 'dGVzdA==' }] })
		const body = await req.json()
		const { model } = body
		if (model === 'fixture-art-visual')
			painterOutput = requestedOutputTokens(req, body)
		requests.push(model)
		return requests.length === 1
			? completion({ patch: '', items: [], merges: {} })
			: completion({ content: '蓝色制服。' })
	}
	const { worker, art } = chapterWorker(
		project,
		'v0001',
		work,
		await productionModels(config),
		{ fetch },
	)
	const chapterId = 'ch0001'
	await project.writeFile(
		`source/production/${chapterId}/draft.nvs`,
		'scene 纸船\nsource p0001-p0001\n\n: 暮色中，一只纸船从桥下漂过。\n',
	)
	await worker.stage({
		workId,
		chapterId,
		link: 'none',
		desensitized: false,
		signal: new AbortController().signal,
	})
	const service = art()
	const [job] = await service.register(
		[{ id: 'ada/uniform/neutral', kind: 'character', description: '蓝色制服' }],
		bible,
	)
	await service.draw(job, bible)
	expect(requests).toEqual(['fixture-art-fast', 'fixture-art-visual'])
	expect(painterOutput).toBe(1024)
})

test.each([
	'unknown',
	'truncated',
	'lower allowance',
	'higher allowance',
	'rejected patch',
])(
	'explicit staging retry reuses accepted scene and repair inputs after a %s reply',
	async (failure) => {
		const { projectDir, workId } = await fixture(
			'第一章 纸船\n暮色中，一只纸船从桥下漂过。\n\n桥边的灯亮了。\n',
		)
		const config = createConfigStore(directory, createTestCipher(), true)
		await config.update(configuration)
		const models = await productionModels(config)
		models.artist = {
			...models.artist,
			contextWindow: 4096,
			maxOutputTokens: 256,
		}
		const budget = () => ({
			tokens: 2000000,
			images: failure === 'higher allowance' ? 5 : 50,
			runId: 'before-reopen',
		})
		vi.stubEnv('NL_REPLAY', '')
		const chapterId = 'ch0001'
		const prompts: string[] = []
		const draws: string[] = []
		let unavailable = true
		// pi-ai retries a header-stage 503 twice inside one stream (spec §2.5:
		// transport retries are pi-ai maxRetries 2) and the scheduler's transient
		// retries then repeat the whole stage step twice more, so a persistent
		// 503 costs 3 x 3 repair requests before the chapter is blocked.
		// Truncated and invalid-patch replies are complete responses the
		// transport does not retry, so those variants fail after one request.
		const transportRetried =
			failure !== 'truncated' && failure !== 'rejected patch'
		const firstWindowPrompts = transportRetried ? 11 : 3
		const fetch: typeof globalThis.fetch = async (input, init) => {
			const { messages } = await new Request(input, init).json()
			prompts.push(JSON.stringify(messages))
			if (failure === 'lower allowance' && prompts.length === 1)
				return completion({
					patch: 'PUT <4:\n@cg cg-window',
					items: [{ id: 'cg-window', kind: 'cg', description: 'Window' }],
					merges: {},
				})
			if (failure === 'rejected patch' && unavailable && prompts.length >= 2)
				return completion({ patch: 'CUT 999', items: [], merges: {} })
			if (prompts.length === 2) return completion('{')
			if (unavailable && prompts.length >= 3)
				return failure === 'truncated'
					? completion('{', 'length')
					: Response.json(
							{ error: { message: 'Unavailable' } },
							{ status: 503 },
						)
			if (failure === 'higher allowance' && !unavailable)
				return completion({
					patch: 'PUT <4:\n@bg room/day',
					items: [{ id: 'room/day', kind: 'location', description: 'Day' }],
					merges: {},
				})
			return completion({ patch: '', items: [], merges: {} })
		}
		async function scheduler(project: Project, workerBudget: RunBudget) {
			const work = await project.read(projectFiles.work('v0001', workId))
			const { worker } = chapterWorker(
				project,
				'v0001',
				work,
				models,
				{
					fetch,
					spend: projectSpend(project.database, workerBudget),
				},
				workerBudget,
			)
			return new ChapterScheduler(project.database, {
				...worker,
				async write() {},
				async review() {},
				async draw(job) {
					draws.push(job.assetId)
					return { status: 'drawn' }
				},
			})
		}
		const reservations = (project: Project) =>
			project.database
				.prepare(
					'SELECT id, run_id, actual_tokens FROM spend_reservation ORDER BY id',
				)
				.all()
		let before: ReturnType<typeof reservations>
		{
			using project = await Project.open(projectDir)
			await project.writeFile(
				`source/production/${chapterId}/draft.nvs`,
				'scene 纸船\nsource p0001\n\n: 暮色中，一只纸船从桥下漂过。\n\nscene 灯火\nsource p0002\n\n: 桥边的灯亮了。\n',
			)
			const queue = await scheduler(project, budget())
			try {
				project.tasks.registerWork({ workId, title: 'Paper boat' })
				queue.start(workId, [chapterId])
				queue.confirmVisual(workId)
				await queue.idle()
				expect(prompts).toHaveLength(firstWindowPrompts)
				expect(prompts[2]).toContain(
					failure === 'rejected patch'
						? 'Repair the staging patch and manifest'
						: 'Repair the JSON manifest',
				)
				before = reservations(project)
				expect(before.map(({ actual_tokens }) => actual_tokens)).toEqual(
					transportRetried
						? [15, 15, ...Array.from({ length: 9 }, () => null)]
						: [15, 15, 15],
				)
			} finally {
				queue.dispose()
			}
		}
		unavailable = false
		const resumedBudget = {
			tokens: 2000000,
			images:
				failure === 'lower allowance'
					? 5
					: failure === 'higher allowance'
						? 6
						: 50,
			runId: 'after-reopen',
		}
		using project = await Project.open(projectDir)
		const queue = await scheduler(project, resumedBudget)
		try {
			await queue.idle()
			expect(prompts).toHaveLength(firstWindowPrompts)
			expect(reservations(project)).toEqual(before)
			if (failure === 'lower allowance') {
				expect(
					chapterImageBudget(project.database, workId, resumedBudget),
				).toBe(0)
				expect(prompts[2]).toContain('Hard limit for this whole chapter: 45')
				expect(prompts[2]).toContain('cg-window')
			}
			if (failure === 'higher allowance') {
				expect(
					chapterImageBudget(project.database, workId, resumedBudget),
				).toBe(1)
				expect(prompts[2]).toContain('Hard limit for this whole chapter: 0')
			}
			queue.retryChapter(workId, chapterId)
			await queue.idle()
			expect(prompts.slice(firstWindowPrompts)).toEqual([prompts[2]])
			const after = reservations(project)
			expect(after.slice(0, firstWindowPrompts)).toEqual(before)
			expect(after.slice(firstWindowPrompts)).toEqual([
				{
					id: firstWindowPrompts + 1,
					run_id: 'after-reopen',
					actual_tokens: 15,
				},
			])
			expect(queue.snapshot(workId).chapters[0].status).toBe('published')
			expect(draws).toEqual(failure === 'higher allowance' ? ['room/day'] : [])
		} finally {
			queue.dispose()
		}
	},
)

test('a painter format error after one repair materializes both base and variant placeholders before publication', async () => {
	const { projectDir, workId } = await fixture()
	using project = await Project.open(projectDir)
	const work = await project.read(projectFiles.work('v0001', workId))
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)
	let requests = 0
	const fetch: typeof globalThis.fetch = async () => {
		requests++
		return completion({ unexpected: 'Invalid painter response' })
	}
	const { worker, art } = chapterWorker(
		project,
		'v0001',
		work,
		await productionModels(config),
		{ fetch },
	)
	const jobs = await art().register(
		[
			{ id: 'room/day', kind: 'location', description: 'Sunny' },
			{ id: 'room/night', kind: 'variant', description: 'Night' },
		],
		bible,
	)
	for (const job of jobs)
		await project.writeFile(
			`source/production/art/${job.assetId}.json`,
			JSON.stringify({ job }),
		)
	const queue = new ChapterScheduler(project.database, {
		...worker,
		async write() {},
		async review() {},
		async stage() {
			return jobs
		},
	})
	project.tasks.registerWork({ workId, title: work.title })
	try {
		queue.start(workId, ['ch0001'])
		queue.confirmVisual(workId)
		await queue.idle()
		expect(queue.snapshot(workId).chapters).toMatchObject([
			{ status: 'published', issue: { kind: 'placeholder', count: 2 } },
		])
		const { entries } = await art().registry()
		expect(entries.map(({ status }) => status)).toEqual([
			'placeholder',
			'placeholder',
		])
		for (const { path } of entries)
			expect(
				(await sharp(await project.readFile(path)).metadata()).format,
			).toBe('webp')
		expect(requests).toBe(2)
	} finally {
		queue.dispose()
	}
})

test('a later volume publishes with the reason from a reused series placeholder', async () => {
	const budget: RunBudget = {
		tokens: 2000000,
		images: 5,
		runId: 'offline-placeholder',
	}
	const { projectDir, workId } = await fixture()
	using project = await Project.open(projectDir)
	const work = await project.read(projectFiles.work('v0001', workId))
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)
	const models = await productionModels(config)
	const fetch = vi.fn<typeof globalThis.fetch>(async () =>
		completion({
			patch: 'PUT <4:\n@show ada/uniform/neutral center',
			items: [],
			merges: {},
		}),
	)
	const first = chapterWorker(project, 'v0001', work, models, { fetch })
	const issue = '本地去背景不可用；请使用可返回透明底的图片模型。'
	const [job] = await first
		.art()
		.register(
			[{ id: 'ada/uniform/neutral', kind: 'character', description: 'Ada' }],
			bible,
		)
	await first.art().savePlaceholder(job.assetId, issue, 'matting_unavailable')
	await project.writeFile(
		`source/production/art/${job.assetId}.json`,
		JSON.stringify({ job }),
	)
	const laterWork = {
		...work,
		workId: '7a49d711-b6f5-442f-8234-58b43df92da0',
	}
	await project.write(projectFiles.work('v0002', laterWork.workId), laterWork)
	const chapterId = laterWork.chapterIds[0]
	await project.write(
		projectFiles.chapter({
			volumeId: 'v0002',
			workId: laterWork.workId,
			chapterId,
		}),
		await project.read(
			projectFiles.chapter({ volumeId: 'v0001', workId, chapterId }),
		),
	)
	project.tasks.registerWork({
		workId: laterWork.workId,
		title: laterWork.title,
	})
	const { worker } = chapterWorker(
		project,
		'v0002',
		laterWork,
		models,
		{ fetch },
		budget,
	)
	await project.writeFile(
		`source/production/${laterWork.chapterIds[0]}/draft.nvs`,
		'scene 纸船\nsource p0001\n\n: 暮色中，一只纸船从桥下漂过。\n',
	)
	const queue = new ChapterScheduler(project.database, {
		...worker,
		async write() {},
		async review() {},
	})
	try {
		queue.start(laterWork.workId, [laterWork.chapterIds[0]])
		queue.confirmVisual(laterWork.workId)
		await queue.idle()
		expect(queue.snapshot(laterWork.workId).chapters).toMatchObject([
			{
				status: 'published',
				issue: { kind: 'matting_unavailable', count: 1, detail: issue },
			},
		])
		expect(fetch).toHaveBeenCalledTimes(1)
		expect(String(fetch.mock.calls[0][1]?.body)).toContain(
			'Hard limit for this whole chapter: 0',
		)
	} finally {
		queue.dispose()
	}
})

test('staging queues only referenced images and their bases, including reused pending images', async () => {
	const { projectDir, workId } = await fixture()
	using project = await Project.open(projectDir)
	const work = await project.read(projectFiles.work('v0001', workId))
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)
	let chapter = 0
	const fetch: typeof globalThis.fetch = async () =>
		completion({
			patch: 'PUT <4:\n@bg room/night',
			items:
				++chapter === 1
					? [
							{ id: 'room/night', kind: 'variant', description: 'Night' },
							{ id: 'cg-unused', kind: 'cg', description: 'Unreferenced' },
						]
					: [],
			merges: {},
		})
	const { worker, art } = chapterWorker(
		project,
		'v0001',
		work,
		await productionModels(config),
		{ fetch },
	)
	const ctx = {
		workId,
		link: 'none',
		desensitized: false,
		signal: new AbortController().signal,
	} as const
	const [first, second] = work.chapterIds
	for (const chapterId of work.chapterIds)
		await project.writeFile(
			`source/production/${chapterId}/draft.nvs`,
			'scene 纸船\nsource p0001\n\n: 暮色中，一只纸船从桥下漂过。\n',
		)
	const dependencies = [
		{ assetId: 'room/night', baseAssetId: 'room/day' },
		{ assetId: 'room/day' },
	]
	expect(await worker.stage({ ...ctx, chapterId: first })).toMatchObject(
		dependencies,
	)
	expect((await art().registry()).entries).toMatchObject([
		{ id: 'room/day', status: 'pending' },
		{ id: 'room/night', status: 'pending' },
		{ id: 'cg-unused', status: 'pending' },
	])
	expect(await worker.stage({ ...ctx, chapterId: second })).toMatchObject(
		dependencies,
	)
})

test('resume replaces an oversized drawing queue with one bounded staging repair', async () => {
	const { projectDir, workId } = await fixture()
	using project = await Project.open(projectDir)
	const work = await project.read(projectFiles.work('v0001', workId))
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)
	const chapterId = work.chapterIds[0]
	const draft = `source/production/${chapterId}/draft.nvs`
	const script = 'scene 纸船\nsource p0001\n\n: 暮色中，一只纸船从桥下漂过。\n'
	await project.writeFile(draft, script)
	const previous = new ScriptedWorker({
		[chapterId]: [
			{ assetId: 'cg-old-first', kind: 'cg' },
			{ assetId: 'cg-old-second', kind: 'cg' },
		],
	})
	const initial = new ChapterScheduler(project.database, previous, {
		imageConcurrency: 0,
	})
	project.tasks.registerWork({ workId, title: work.title })
	initial.start(workId, [chapterId])
	initial.confirmVisual(workId)
	await initial.idle()
	initial.dispose()
	expect(previous.calls).toEqual([
		`write:${chapterId}`,
		`review:${chapterId}`,
		`stage:${chapterId}`,
	])

	const budget: RunBudget = {
		tokens: 2000000,
		images: 6,
		runId: 'offline-restage',
	}
	const prompts: string[] = []
	const { worker } = chapterWorker(
		project,
		'v0001',
		work,
		await productionModels(config),
		{
			fetch: async (_url, init) => {
				prompts.push(String(init?.body))
				return prompts.length === 1
					? completion({
							patch: 'PUT <4:\n@bg room/night',
							items: [
								{ id: 'room/night', kind: 'variant', description: 'Night' },
							],
							merges: {},
						})
					: completion({
							patch: 'PUT <4:\n@bg room/day',
							items: [
								{ id: 'room/day', kind: 'location', description: 'Day' },
								{ id: 'cg-unused', kind: 'cg', description: 'Not referenced' },
							],
							merges: {},
						})
			},
		},
		budget,
	)
	const draws: string[] = []
	const resumed = new ChapterScheduler(
		project.database,
		{
			...worker,
			async write() {
				throw new Error('Writing redispatched')
			},
			async review() {
				throw new Error('Review redispatched')
			},
			async draw(job) {
				draws.push(job.assetId)
				return { status: 'drawn' }
			},
		},
		{ imageBudget: (id) => chapterImageBudget(project.database, id, budget) },
	)
	try {
		resumed.continue(workId)
		await resumed.idle()
		expect(prompts).toHaveLength(2)
		expect(prompts[0]).toContain('Hard limit for this whole chapter: 1')
		expect(prompts[1]).toContain(
			'Chapter needs 2 new provider images; budget is 1. Over-budget assets: room/day',
		)
		expect(draws).toEqual(['room/day'])
		expect(resumed.snapshot(workId).chapters).toMatchObject([
			{ status: 'published' },
		])
		expect((await project.readFile(draft)).toString()).toBe(script)
		expect(
			project.database
				.prepare("SELECT ref_id FROM task WHERE kind = 'image'")
				.all(),
		).toEqual([{ ref_id: 'room/day' }])
	} finally {
		resumed.dispose()
	}
})

test('records a manually interrupted chapter as cancelled when production reopens', async () => {
	const { projectDir, workId } = await fixture()
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)
	{
		using project = await Project.open(projectDir)
		project.tasks.registerWork({ workId, title: 'Paper boat' })
		const worker = new ScriptedWorker()
		worker.hold('write:ch0001')
		const queue = new ChapterScheduler(project.database, worker)
		try {
			queue.start(workId, ['ch0001'])
			queue.confirmVisual(workId)
			expect(queue.stop(workId).abortedRunning).toBe(1)
			worker.release('write:ch0001')
			await queue.idle()
		} finally {
			queue.dispose()
		}
	}
	const production = createProduction(
		directory,
		config,
		{
			fetch: async () => {
				throw new Error('Reopening a stopped project should not call providers')
			},
		},
		() => {},
		() => {},
	)
	try {
		await production.remember(workId, projectDir)
		const session = await production.get(workId)
		const events = session.records
			.map(({ event }) => event)
			.filter((event) => productionChapterRecordEvent.check(event))
		expect(events).toMatchObject([
			{
				payload: {
					chapterId: 'ch0001',
					step: 'write',
					status: 'cancelled',
				},
			},
		])
	} finally {
		await production.close()
	}
})

test('invalid staging does not advertise assets without drawing metadata on retry', async () => {
	const { projectDir, workId } = await fixture()
	using project = await Project.open(projectDir)
	const work = await project.read(projectFiles.work('v0001', workId))
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)
	let attempt = 0
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const { messages } = await new Request(input, init).json()
		const prompt = JSON.stringify(messages)
		const alreadyRegistered = prompt.includes('assets/locations/room/day.webp')
		return completion({
			patch:
				++attempt === 1
					? 'PUT <4:\n@bg room/day\n@costume ada/uniform'
					: 'PUT <4:\n@bg room/day',
			items: [
				...(alreadyRegistered
					? []
					: [{ id: 'room/day', kind: 'location', description: 'Sunny' }]),
				...(attempt === 1
					? [
							{
								id: 'ada/uniform/neutral',
								kind: 'character',
								description: 'Blue uniform',
							},
						]
					: []),
			],
			merges: {},
		})
	}
	const { worker, art } = chapterWorker(
		project,
		'v0001',
		work,
		await productionModels(config),
		{ fetch },
	)
	const chapterId = work.chapterIds[0]
	await project.writeFile(
		`source/production/${chapterId}/draft.nvs`,
		'scene 纸船\nsource p0001\n\n: 暮色中，一只纸船从桥下漂过。\n',
	)
	const ctx = {
		workId,
		chapterId,
		link: 'none',
		desensitized: false,
		signal: new AbortController().signal,
	} as const
	await expect(worker.stage(ctx)).rejects.toThrow('舞台上找不到')
	expect((await art().registry()).entries).toEqual([])
	expect(await worker.stage(ctx)).toMatchObject([{ assetId: 'room/day' }])
	expect(
		JSON.parse(
			(
				await project.readFile('source/production/art/room/day.json')
			).toString(),
		),
	).toMatchObject({
		job: { assetId: 'room/day' },
	})
})

test('a reused pending variant queues its missing base before the variant', async () => {
	const { projectDir, workId } = await fixture()
	using project = await Project.open(projectDir)
	const work = await project.read(projectFiles.work('v0001', workId))
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)
	let stages = 0
	const fetch: typeof globalThis.fetch = async () =>
		completion({
			patch: 'PUT <4:\n@bg room/night',
			items:
				++stages === 1
					? [{ id: 'room/night', kind: 'variant', description: 'Night' }]
					: [],
			merges: {},
		})
	const { worker } = chapterWorker(
		project,
		'v0001',
		work,
		await productionModels(config),
		{ fetch },
	)
	const [first, second] = work.chapterIds
	for (const chapterId of work.chapterIds)
		await project.writeFile(
			`source/production/${chapterId}/draft.nvs`,
			'scene 纸船\nsource p0001\n\n: 暮色中，一只纸船从桥下漂过。\n',
		)
	await worker.stage({
		workId,
		chapterId: first,
		link: 'none',
		desensitized: false,
		signal: new AbortController().signal,
	})
	project.tasks.registerWork({ workId, title: work.title })
	const drawn = new Set<string>()
	const queue = new ChapterScheduler(project.database, {
		...worker,
		async write() {},
		async review() {},
		async draw(job) {
			if (job.baseAssetId && !drawn.has(job.baseAssetId))
				throw new Error('Variant dispatched before its base')
			drawn.add(job.assetId)
			return { status: 'drawn' }
		},
	})
	try {
		queue.start(workId, [second])
		queue.confirmVisual(workId)
		await queue.idle()
		expect([...drawn]).toEqual(['room/day', 'room/night'])
		expect(queue.snapshot(workId).chapters).toMatchObject([
			{ status: 'published' },
		])
	} finally {
		queue.dispose()
	}
})

test('a settings save changes the next step of an active production session', async () => {
	const { projectDir, workId } = await fixture()
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)
	{
		using project = await Project.open(projectDir)
		project.tasks.registerWork({ workId, title: 'Paper boat' })
		const worker = new ScriptedWorker()
		worker.hold('write:ch0001')
		const queue = new ChapterScheduler(project.database, worker)
		try {
			queue.start(workId, ['ch0001'])
			queue.confirmVisual(workId)
			queue.stop(workId)
			await queue.idle()
		} finally {
			queue.dispose()
		}
	}
	const writerStarted = Promise.withResolvers<void>()
	const releaseWriter = Promise.withResolvers<void>()
	const requests: string[] = []
	const nvs = 'scene 纸船\nsource p0001-p0001\n\n: 暮色中，一只纸船从桥下漂过。'
	const flow = writerFlow({
		scenes: [{ title: '纸船', from: 'p0001', to: 'p0001', nvs }],
	})
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init)
		const body = await request.json()
		const replay = () =>
			new Request(request.url, {
				method: request.method,
				headers: request.headers,
				body: JSON.stringify(body),
			})
		requests.push(body.model)
		const tools = ((body.tools ?? []) as { function?: { name?: string } }[])
			.map((tool) => tool.function?.name)
			.filter((name): name is string => typeof name === 'string')
		if (isPreviewSegmentRequest(body))
			return kernelSse('submit_preview', {
				summary: '纸船在暮色中漂流。',
				characters: [],
				locations: [],
				timelineNotes: [],
				foreshadowingHints: [],
			})
		if (isDigestRequest(body))
			return kernelSse('submit_digest', { summary: '纸船继续漂流。' })
		if (!tools.length)
			return completion({
				overview: '暮色下纸船穿过旧桥。',
				chapters: [{ chapterId: 'ch0001', progress: '纸船继续漂流。' }],
				biblePatch: [],
				glossaryPatch: [],
			})
		if (tools.includes('submit_plan')) {
			// chapter.plan is held open so the settings save lands mid-write;
			// afterwards the scripted kernel flow answers every stage until the
			// review lane, which the test stops on.
			writerStarted.resolve()
			await releaseWriter.promise
			return flow(replay())
		}
		if (
			tools.includes('submit_review') ||
			tools.includes('submit_style_review')
		)
			return Response.json(
				{ error: { message: 'Stop after observing review model' } },
				{ status: 400 },
			)
		return flow(replay())
	}
	const production = createProduction(
		directory,
		config,
		{ fetch },
		() => {},
		() => {},
		{ tokens: 2000000, images: 50 },
	)
	try {
		await production.remember(workId, projectDir)
		const session = await production.get(workId)
		await session.continue()
		await writerStarted.promise
		expect(session.snapshot().status).toBe('producing')
		await config.update({
			production: { roleModels: { 'reviewer-script': 'visual' } },
		})
		await production.refreshSettings()
		releaseWriter.resolve()
		await session.queue.idle()
		expect(requests[0]).toBe(configuration.models.writing.model)
		// The reviewer-script slot was re-resolved to the visual model after the
		// settings save; the first review-lane request the flow stops on is it.
		expect(requests.at(-1)).toBe('fixture-art-visual')
	} finally {
		releaseWriter.resolve()
		await production.close()
	}
})

test.each([
	{ scenario: 'unchanged setting' },
	{ scenario: 'changed setting', redraw: true },
	{ scenario: 'review rejected', reject: true },
	{ scenario: 'first image blocked', firstImage: true },
	{ scenario: 'local image check failed', localRejection: true },
	{ scenario: 'accepted saved candidate at zero image cap', zero: true },
	{
		scenario: 'changed checkpoint settings at zero image cap',
		zero: true,
		redraw: true,
	},
	{
		scenario: 'rejected saved candidate at zero image cap',
		zero: true,
		reject: true,
	},
])(
	'recording resumes an image budget pause: $scenario',
	async ({ redraw, reject, firstImage, localRejection, zero }) => {
		let budget: RunBudget | undefined
		if (zero) budget = { tokens: 1000000, images: 7, runId: 'drawing' }
		const { projectDir, workId } = await fixture()
		const config = createConfigStore(directory, createTestCipher(), true)
		await config.update(configuration)
		const models = await productionModels(config)
		if (reject || localRejection) models.image = { ...models.image, retries: 1 }
		const assetId = 'room/day'
		const requests: string[] = []
		const painterPrompts: string[] = []
		const imagePrompts: string[] = []
		const stage = vi.fn(async () => [{ assetId, kind: 'location' as const }])
		let allowReview = firstImage === true
		let rejectReview = reject
		let blockImage = firstImage === true
		let blockRewrite = false
		const open = async () => {
			const project = await Project.open(projectDir)
			const admit = budget ? projectSpend(project.database, budget) : undefined
			const work = await project.read(projectFiles.work('v0001', workId))
			const { worker, art } = chapterWorker(
				project,
				'v0001',
				work,
				models,
				{
					mode: 'record',
					directory: join(directory, 'cassettes'),
					async spend(request, send) {
						if (blockImage && request.url.endsWith('/images/generations'))
							throw new SpendBudgetError('超出工程预算')
						if (request.url.endsWith('/chat/completions')) {
							const { model } = await request.clone().json()
							if (
								(model === models.visual.model && !allowReview) ||
								(model === models.main.model && blockRewrite)
							)
								throw new SpendBudgetError('超出工程预算')
						}
						return zero && admit
							? admit(request, send)
							: send(request, await quoteSpend(request))
					},
					async fetch(input, init) {
						const request = new Request(input, init)
						const body = await request.json()
						requests.push(body.model)
						if (body.model === models.main.model)
							painterPrompts.push(JSON.stringify(body.messages))
						if (request.url.endsWith('/images/generations')) {
							imagePrompts.push(body.prompt)
							if (localRejection && imagePrompts.length === 1) {
								blockRewrite = true
								return Response.json({
									data: [
										{ b64_json: Buffer.from('not a PNG').toString('base64') },
									],
								})
							}
							const png = await sharp({
								create: {
									width: 64,
									height: 36,
									channels: 3,
									background: 'red',
								},
							})
								.png()
								.toBuffer()
							return Response.json({
								data: [{ b64_json: png.toString('base64') }],
							})
						}
						if (body.model === models.visual.model && rejectReview) {
							rejectReview = false
							if (!zero) blockImage = true
							return completion({
								pass: false,
								failedChecks: ['description'],
								feedback: 'Move the window to the center.',
							})
						}
						return body.model === models.visual.model
							? completion({ pass: true, failedChecks: [], feedback: '' })
							: completion({
									content:
										localRejection && painterPrompts.length > 1
											? 'A bright room with clear edges.'
											: 'A sunny room.',
								})
					},
				},
				budget,
			)
			const queue = new ChapterScheduler(
				project.database,
				{
					...worker,
					write: async () => {},
					review: async () => {},
					stage,
				},
				{
					imageBudget: zero
						? (id) => chapterImageBudget(project.database, id, budget)
						: undefined,
				},
			)
			return { project, queue, art }
		}
		{
			const { project, queue, art } = await open()
			try {
				const location = projectFiles.location({ level: 'series' }, 'room')
				await project.write(location, {
					formatVersion,
					entries: [...bible.locations],
				})
				const [job] = await art().register(
					[{ id: assetId, kind: 'location', description: 'Room in sunlight' }],
					bible,
				)
				await project.writeFile(
					`source/production/art/${job.assetId}.json`,
					JSON.stringify({ job }),
				)
				project.tasks.registerWork({ workId, title: 'Paper boat' })
				queue.start(workId, ['ch0001'])
				queue.confirmVisual(workId)
				await queue.idle()
				expect(queue.snapshot(workId).chapters[0].issue).toMatchObject({
					kind: 'budget_paused',
					detail: expect.stringContaining('超出工程预算'),
				})
				expect(requests).toEqual([
					models.main.model,
					...(firstImage ? [] : [models.image.model]),
				])
				if (redraw)
					await project.write(location, {
						formatVersion,
						entries: [
							{ ...bible.locations[0], description: 'A moonlit observatory' },
						],
					})
			} finally {
				queue.dispose()
				project.close()
			}
		}
		allowReview = true
		blockImage = false
		blockRewrite = false
		if (zero) {
			budget = { tokens: 1000000, images: 0, runId: 'review-only' }
			const { project, queue } = await open()
			try {
				queue.continue(workId)
				await queue.idle()
				expect(stage).toHaveBeenCalledTimes(1)
				expect(imagePrompts).toHaveLength(1)
				expect(requests.slice(2)).toEqual(
					redraw
						? [models.main.model]
						: reject
							? [models.visual.model, models.main.model]
							: [models.visual.model],
				)
				const chapter = queue.snapshot(workId).chapters[0]
				if (redraw || reject) {
					expect(chapter.status).toBe('producing')
					expect(chapter.issue).toMatchObject({
						kind: 'budget_paused',
						detail: expect.stringContaining('超出工程预算'),
					})
				} else expect(chapter.status).toBe('published')
				const admissions = project.database
					.prepare(
						"SELECT SUM(images) AS images FROM spend_reservation WHERE run_id = 'review-only'",
					)
					.get()
				expect(admissions).toEqual({ images: 0 })
			} finally {
				queue.dispose()
				project.close()
			}
			return
		}
		if (reject) {
			const { project, queue } = await open()
			try {
				queue.continue(workId)
				await queue.idle()
				expect(queue.snapshot(workId).chapters[0].issue).toMatchObject({
					kind: 'budget_paused',
					detail: expect.stringContaining('超出工程预算'),
				})
				expect(requests).toEqual([
					models.main.model,
					models.image.model,
					models.visual.model,
					models.main.model,
				])
				expect(painterPrompts.at(-1)).toContain(
					'Move the window to the center.',
				)
			} finally {
				queue.dispose()
				project.close()
			}
			blockImage = false
		}
		const { project, queue } = await open()
		try {
			queue.continue(workId)
			await queue.idle()
			expect(requests).toEqual([
				models.main.model,
				models.image.model,
				...(redraw || localRejection
					? [models.main.model, models.image.model]
					: []),
				...(reject
					? [models.visual.model, models.main.model, models.image.model]
					: []),
				models.visual.model,
			])
			if (redraw)
				expect(painterPrompts.at(-1)).toContain('A moonlit observatory')
			if (localRejection) {
				expect(painterPrompts.at(-1)).toContain('图片无法解码。')
				expect(imagePrompts.at(-1)).toContain('A bright room with clear edges.')
			}
			if (reject)
				expect(imagePrompts.at(-1)).toContain('Move the window to the center.')
			expect(queue.snapshot(workId).chapters[0].status).toBe('published')
		} finally {
			queue.dispose()
			project.close()
		}
	},
)

async function verifyFreshCandidates(returnUrl: boolean) {
	const budget: RunBudget = { tokens: 2000000, images: 50 }
	const { projectDir, workId } = await fixture()
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)
	const assetId = 'room/day'
	{
		using project = await Project.open(projectDir)
		const work = await project.read(projectFiles.work('v0001', workId))
		const { art } = chapterWorker(
			project,
			'v0001',
			work,
			await productionModels(config),
		)
		const [job] = await art().register(
			[{ id: assetId, kind: 'location', description: 'Room in sunlight' }],
			bible,
		)
		await project.writeFile(
			`source/production/art/${job.assetId}.json`,
			JSON.stringify({ job }),
		)
		project.tasks.registerWork({ workId, title: 'Paper boat' })
		const queue = new ChapterScheduler(project.database, new ScriptedWorker())
		try {
			queue.start(workId, ['ch0001'])
			queue.confirmVisual(workId)
			queue.stop(workId)
			await queue.idle()
		} finally {
			queue.dispose()
		}
	}
	const images: unknown[] = []
	const textModels: string[] = []
	const downloads: string[] = []
	const url = new URL('/candidate.png', configuration.models.image.baseUrl).href
	const candidatePng = () =>
		sharp({
			create: {
				width: 64,
				height: 36,
				channels: 3,
				background: ['red', 'blue', 'red', 'yellow'][images.length - 1],
			},
		})
			.png()
			.toBuffer()
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init)
		if (request.url === url && request.method === 'GET') {
			downloads.push(request.url)
			return new Response(new Uint8Array(await candidatePng()), {
				headers: { 'content-type': 'image/png' },
			})
		}
		if (!request.url.endsWith('/images/generations')) {
			const { model } = await request.json()
			textModels.push(model)
			return model === configuration.models.visual.model
				? completion({ pass: true, failedChecks: [], feedback: '' })
				: completion({ content: 'A sunny room.' })
		}
		images.push(await request.json())
		if (returnUrl) return Response.json({ data: [{ url }] })
		const png = await candidatePng()
		return Response.json({ data: [{ b64_json: png.toString('base64') }] })
	}
	const recorded = join(directory, 'cassettes')
	const regenerate = async (target: string, fallbackDirectory?: string) => {
		const production = createProduction(
			directory,
			config,
			{
				mode: 'record',
				directory: target,
				fallbackDirectory,
				reuseRecorded: true,
				fetch,
			},
			() => {},
			() => {},
			budget,
		)
		try {
			await production.remember(workId, projectDir)
			const session = await production.get(workId)
			const revisions = new CreativeRevisions(
				session.project,
				workId,
				new ProjectEditor(session.project, 'v0001', workId),
				session,
			)
			const result = await revisions.regenerateImage({
				workId,
				assetId,
				expectedRevision: await revisions.imageRevision(assetId),
				count: 2,
			})
			if (result.status !== 'candidates') throw new Error('Expected candidates')
			return await Promise.all(
				result.candidates.map(({ cachePath }) =>
					session.project.readFile(cachePath),
				),
			)
		} finally {
			await production.close()
		}
	}
	const [first, second] = await regenerate(recorded)
	expect(images).toHaveLength(2)
	expect(images[1]).toEqual(images[0])
	expect(first.equals(second)).toBe(false)
	expect(textModels).toEqual([
		configuration.models.main.model,
		configuration.models.visual.model,
		configuration.models.main.model,
		configuration.models.visual.model,
	])
	const [third, fourth] = await regenerate(join(directory, 'fresh'), recorded)
	expect(images).toHaveLength(4)
	if (returnUrl) expect(downloads).toEqual([url, url, url, url])
	expect(images.slice(2)).toEqual(images.slice(0, 2))
	expect(third.equals(first)).toBe(true)
	expect(third.equals(fourth)).toBe(false)
	expect(textModels.slice(4)).toEqual([configuration.models.visual.model])
}

test.each([false, true])(
	'drawing tasks claim distinct legacy replies and reuse them on audit retry (%s)',
	async (retryAudit) => {
		const budget: RunBudget = { tokens: 2000000, images: 50 }
		const { projectDir, workId } = await fixture()
		using project = await Project.open(projectDir)
		const work = await project.read(projectFiles.work('v0001', workId))
		const config = createConfigStore(directory, createTestCipher(), true)
		await config.update(configuration)
		const drawingBible = (await productionBible(project, 'v0001', workId)).art
		const colored = async (background: string) =>
			sharp({ create: { width: 64, height: 36, channels: 3, background } })
				.png()
				.toBuffer()
		const red = await colored('red')
		const blue = await colored('blue')
		const generationRequests: Request[] = []
		let rateLimitAudit = 0
		const fetch: typeof globalThis.fetch = async (input, init) => {
			const request = new Request(input, init)
			if (request.url.endsWith('/images/generations')) {
				generationRequests.push(request)
				return Response.json({ data: [{ b64_json: red.toString('base64') }] })
			}
			const { model } = await request.json()
			if (model !== configuration.models.visual.model)
				return completion({ content: 'A sunny room.' })
			// pi-ai retries a header-stage 429 twice inside one stream (spec
			// §2.5), so a transient audit failure only surfaces once the
			// provider stays down through all three transport attempts.
			if (rateLimitAudit > 0) {
				rateLimitAudit--
				return new Response('rate limited', { status: 429 })
			}
			return completion({ pass: true, failedChecks: [], feedback: '' })
		}
		const { art, worker } = chapterWorker(
			project,
			'v0001',
			work,
			await productionModels(config),
			{ fetch, spend: projectSpend(project.database, budget) },
			budget,
		)
		const service = art()
		const [seed, ...jobs] = await service.register(
			['seed/day', 'room-one/day', 'room-two/day'].map((id) => ({
				id,
				kind: 'location' as const,
				description: 'Room in sunlight',
			})),
			drawingBible,
		)
		expect(await service.draw(seed, drawingBible)).toEqual({ status: 'drawn' })
		expect(generationRequests).toHaveLength(1)
		const imageReservations = project.database.prepare(
			'SELECT * FROM spend_reservation WHERE images > 0 ORDER BY id',
		)
		const initialImageReservations = imageReservations.all()
		expect(initialImageReservations).toHaveLength(1)
		const legacyDirectory = join(projectDir, '.novelive', 'draw', workId)
		for (const png of [red, blue]) {
			const record = createReplayFetch({
				mode: 'record',
				directory: legacyDirectory,
				fetch: async () =>
					Response.json({ data: [{ b64_json: png.toString('base64') }] }),
			})
			await (await record(generationRequests[0].clone())).arrayBuffer()
		}
		for (const [i, job] of jobs.entries()) {
			await project.writeFile(
				`source/production/art/${job.assetId}.json`,
				JSON.stringify({ job }),
			)
			const draw = () =>
				worker.draw(
					{ assetId: job.assetId, kind: 'base' },
					{
						workId,
						desensitized: false,
						signal: new AbortController().signal,
					},
				)
			if (i === 0 && retryAudit) {
				rateLimitAudit = 3
				await expect(draw()).rejects.toMatchObject({ kind: 'transient' })
				expect(imageReservations.all()).toEqual(initialImageReservations)
			}
			expect(await draw()).toEqual({ status: 'drawn' })
			expect(imageReservations.all()).toEqual(initialImageReservations)
		}
		expect(generationRequests).toHaveLength(1)
		const entries = (await service.registry()).entries
		for (const [i, job] of jobs.entries()) {
			const entry = entries.find(({ id }) => id === job.assetId)
			if (!entry) throw new Error('Missing drawn asset')
			const { channels } = await sharp(
				await project.readFile(entry.path),
			).stats()
			expect(channels.slice(0, 3).map(({ mean }) => mean > 240)).toEqual(
				i === 0 ? [true, false, false] : [false, false, true],
			)
		}
	},
)

test('recording dispatches identical image requests for distinct editor candidates', async () => {
	await verifyFreshCandidates(false)
})

test('recording downloads fresh candidate bytes when generation returns the same URL', async () => {
	await verifyFreshCandidates(true)
})

test('production records to NL_CASSETTE_DIR when no production directory is set', async () => {
	const cassette = join(directory, 'general-cassette')
	vi.stubEnv('NL_CASSETTE_DIR', cassette)
	const { projectDir, workId } = await fixture()
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)
	const fetch = vi
		.fn<typeof globalThis.fetch>()
		.mockImplementation(async () =>
			Response.json(
				{ error: { message: 'Fixture request rejected' } },
				{ status: 400 },
			),
		)
	const production = createProduction(
		directory,
		config,
		{ mode: 'record', fetch },
		() => {},
		() => {},
		{ tokens: 2000000, images: 50 },
	)
	try {
		await production.remember(workId, projectDir)
		await expect(production.get(workId)).rejects.toMatchObject({
			code: 'invalid_config',
		})
		expect(fetch).toHaveBeenCalled()
		// The rejection is observed the moment the first preparation failure
		// propagates; the concurrently in-flight second request records its
		// cassette row only once its own error branch finishes draining the
		// response stream — a few IO ticks later. Poll the cassette itself:
		// the rows are the artifact under test, and both error branches settle
		// quickly because every request fails fast.
		await expect
			.poll(async () =>
				(await readFile(join(cassette, 'cassette.jsonl'), 'utf8'))
					.trim()
					.split('\n')
					.map((line) => JSON.parse(line)),
			)
			.toMatchObject([
				{ status: 400, path: '/v1/chat/completions' },
				{ status: 400, path: '/v1/chat/completions' },
			])
	} finally {
		await production.close()
	}
})

test('production refuses over-cap background preparation before the provider fetch', async () => {
	const ledger = join(directory, 'usage.csv')
	const budget: RunBudget = { tokens: 0, images: 50, usageCsv: ledger }
	const { projectDir, workId } = await fixture()
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)
	const fetch = vi
		.fn<typeof globalThis.fetch>()
		.mockRejectedValue(new Error('The provider must not be called'))
	const production = createProduction(
		directory,
		config,
		{
			mode: 'record',
			directory: join(directory, 'cassettes'),
			fetch,
			usageCsv: ledger,
		},
		() => {},
		() => {},
		budget,
	)
	try {
		await production.remember(workId, projectDir)
		await expect(production.get(workId)).rejects.toMatchObject({
			code: 'invalid_config',
			message: expect.stringContaining('超出工程预算'),
		})
		expect(fetch).not.toHaveBeenCalled()
		await expect(readFile(ledger)).rejects.toMatchObject({ code: 'ENOENT' })
	} finally {
		await production.close()
	}
})

test('creator config.update applies the new image model and concurrency to queued draws', async () => {
	const { projectDir, workId } = await fixture()
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)
	{
		using project = await Project.open(projectDir)
		const work = await project.read(projectFiles.work('v0001', workId))
		const { art } = chapterWorker(
			project,
			'v0001',
			work,
			await productionModels(config),
		)
		const jobs = await art().register(
			['room/day', 'bridge/day', 'garden/day'].map((id) => ({
				id,
				kind: 'location',
				description: 'Sunny',
			})),
			bible,
		)
		for (const job of jobs)
			await project.writeFile(
				`source/production/art/${job.assetId}.json`,
				JSON.stringify({ job }),
			)
		project.tasks.registerWork({ workId, title: work.title })
		const worker = new ScriptedWorker({ ch0001: jobs })
		worker.hold('draw:room/day')
		const scheduler = new ChapterScheduler(project.database, worker, {
			imageConcurrency: 1,
		})
		try {
			scheduler.start(workId, ['ch0001'])
			scheduler.confirmVisual(workId)
			await expect.poll(() => worker.count('draw:room/day')).toBe(1)
			scheduler.stop(workId)
			await scheduler.idle()
		} finally {
			scheduler.dispose()
		}
	}
	await createProduction(
		directory,
		config,
		undefined,
		() => {},
		() => {},
	).remember(workId, projectDir)

	const generation = 1
	const parent = new EventEmitter()
	const port = new EventEmitter()
	const parentPort = Object.getOwnPropertyDescriptor(process, 'parentPort')
	Object.defineProperty(process, 'parentPort', {
		configurable: true,
		value: {
			once: parent.once.bind(parent),
			on: parent.on.bind(parent),
			postMessage: (frame: { type: string; active?: boolean }) =>
				parent.emit('frame', frame),
		},
	})
	const transport = Object.assign(port, {
		start() {},
		postMessage(frame: CreatorFrame) {
			port.emit('frame', frame)
		},
	})
	let requestId = 0
	async function call<K extends Command>(command: K, payload: CommandInput<K>) {
		const id = ++requestId
		const response = new Promise<CreatorFrame>((resolve) => {
			const receive = (frame: CreatorFrame) => {
				if (frame.type === 'event' || frame.requestId !== id) return
				port.off('frame', receive)
				resolve(frame)
			}
			port.on('frame', receive)
		})
		port.emit('message', {
			data: { type: 'call', generation, requestId: id, command, payload },
		})
		const frame = await response
		if (frame.type !== 'result') throw new Error(JSON.stringify(frame))
		return frame.result
	}
	const requests: string[] = []
	const oldDraw = Promise.withResolvers<void>()
	const newDraws = Promise.withResolvers<void>()
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init)
		if (!request.url.endsWith('/images/generations'))
			return completion({ content: 'Sunny' })
		const { model } = await request.json()
		requests.push(model)
		await (requests.length === 1 ? oldDraw.promise : newDraws.promise)
		return Response.json({ data: [{ b64_json: 'dGVzdA==' }] })
	}
	vi.stubEnv('NL_E2E', '1')
	vi.stubEnv('NL_CREATOR_GENERATION', String(generation))
	vi.stubEnv('NL_CREATOR_DATA_DIR', directory)
	vi.stubGlobal('fetch', fetch)
	let connected = false
	try {
		await import('../../packages/creator/src/entry')
		const ready = once(parent, 'frame')
		// The entry boot awaits the secrets handshake before the port transfer,
		// mirroring the desktop main process startup order.
		parent.emit('message', {
			data: {
				type: 'nl:secrets-init',
				key: testCipherKey,
				keychainAvailable: true,
			},
		})
		parent.emit('message', { ports: [transport] })
		connected = true
		await ready
		await call('debug.setRunBudget', {
			budget: { tokens: 2000000, images: 50 },
		})
		await call('production.continue', { workId })
		await expect
			.poll(() => requests)
			.toEqual([configuration.models.image.model])
		await call('config.update', {
			models: { image: { model: 'fixture-updated-image', concurrency: 2 } },
		})
		oldDraw.resolve()
		await expect
			.poll(() => requests)
			.toEqual([
				configuration.models.image.model,
				'fixture-updated-image',
				'fixture-updated-image',
			])
		newDraws.resolve()
		await expect
			.poll(() => call('production.get', { workId }))
			.toMatchObject({ phase: 'confirm-first' })
	} finally {
		oldDraw.resolve()
		newDraws.resolve()
		if (connected) {
			const closed = once(parent, 'frame')
			port.emit('close')
			await closed
		}
		if (parentPort) Object.defineProperty(process, 'parentPort', parentPort)
		else Reflect.deleteProperty(process, 'parentPort')
		vi.unstubAllGlobals()
	}
})

test('a rule saved between two scene rewrites reaches the second rewrite but not a running write’s later steps', async () => {
	const { projectDir, workId } = await fixture()
	using project = await Project.open(projectDir)
	const work = await project.read(projectFiles.work('v0001', workId))
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)
	const models = await productionModels(config)
	const chapterId = work.chapterIds[0]

	const nvs = 'scene 纸船\nsource p0001-p0001\n\n: 暮色中，一只纸船从桥下漂过。'
	const prompts: string[] = []
	const flow = writerFlow({
		scenes: [{ title: '纸船', from: 'p0001', to: 'p0001', nvs }],
		onRequest: ({ text }) => {
			prompts.push(text)
		},
	})
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init)
		// Read the body once so the flow can re-read it.
		const body = await request.arrayBuffer()
		return flow(
			new Request(request.url, {
				method: request.method,
				headers: request.headers,
				body,
			}),
		)
	}
	project.tasks.registerWork({ workId, title: work.title })
	const worker = chapterWorker(project, 'v0001', work, models, { fetch })
	const signal = new AbortController().signal
	const write = {
		workId,
		chapterId,
		link: 'none',
		desensitized: false,
		signal,
	} as const
	const scene = { sourceIds: ['p0001'], nvs: ': 暮色中。\n', instruction: 'x' }
	// A normal write freezes the work's rules for that run's later steps.
	await worker.worker.write(write)
	await worker.rewriteScene(chapterId, scene, signal)
	expect(prompts.at(-1)).not.toContain('灯是')
	const rule = '灯是蓝色的'
	const captured = await captureChapterRules(
		project,
		'v0001',
		workId,
		chapterId,
	)
	const saved = await saveRules(project, 'v0001', {
		workId,
		target: { scope: 'work' },
		expectedRevision: captured.revision,
		previous: captured.workRules,
		next: [rule],
	})
	expect(saved.rules).toEqual([rule])
	// A second rewrite is a new call, so it sees the rule the creator just saved.
	await worker.rewriteScene(chapterId, scene, signal)
	expect(prompts.at(-1)).toContain(rule)
	// But a budget-resumed write belongs to the run that already froze its
	// rules at write time, so it still prompts with the older capture.
	const before = prompts.length
	await worker.worker.write({ ...write, resumingBudget: true })
	expect(prompts.slice(before).some((prompt) => prompt.includes(rule))).toBe(
		false,
	)
})

test('a moderation-blocked scene is rewritten alone with red lines while the other scene stays untouched', async () => {
	// Chapter one carries two paragraphs so the plan can split it into two
	// scenes; the second scene's initial write is refused by moderation.
	const source = [
		'第一章 纸船',
		'暮色中，一只纸船从桥下漂过。',
		'桥边的灯亮了，纸船继续向前漂。',
		'',
	].join('\n')
	const { projectDir, workId } = await fixture(source)
	using project = await Project.open(projectDir)
	const work = await project.read(projectFiles.work('v0001', workId))
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)
	const models = await productionModels(config)
	const chapterId = work.chapterIds[0]

	const sceneOneNvs =
		'scene 纸船\nsource p0001-p0001\n\n: 暮色中，一只纸船从桥下漂过。'
	const sceneTwoNvs =
		'scene 灯火\nsource p0002-p0002\n\n: 桥边的灯亮了，纸船继续向前漂。'
	const rewrittenNvs =
		'scene 灯火\nsource p0002-p0002\n\n: 桥边的灯亮起来，纸船在光影里前行。'
	const flow = writerFlow({
		scenes: [
			{ title: '纸船', from: 'p0001', to: 'p0001', nvs: sceneOneNvs },
			{ title: '灯火', from: 'p0002', to: 'p0002', nvs: sceneTwoNvs },
		],
		onSceneTurn: ({ scene, toolResults, text }) => {
			if (scene.from !== 'p0002') return undefined
			if (text.includes('This is a rewrite of an existing scene')) {
				// The red-lined rewrite probes once, then submits the reworded scene.
				if (toolResults === 0)
					return kernelSseTurn('Checking the rewrite.', [
						{ name: 'check_nvs', args: { nvs: rewrittenNvs } },
					])
				return kernelSseTurn('The rewrite compiles; submitting.', [
					{
						name: 'submit_scene',
						args: { nvs: rewrittenNvs, proposedMarks: [] },
					},
				])
			}
			// The scene's first write is refused by moderation on every turn:
			// content_filter over the wire is the provider's policy signal.
			return new Response(
				`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'content_filter' }], usage: { prompt_tokens: 12, completion_tokens: 1, total_tokens: 13 } })}\n\ndata: [DONE]\n\n`,
				{ headers: { 'content-type': 'text/event-stream' } },
			)
		},
	})
	const blockedRewritePrompts: string[] = []
	const sceneWriteTurns: string[] = []
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init)
		const body = await request.arrayBuffer()
		const text = new TextDecoder().decode(body)
		const parsed = JSON.parse(text) as {
			tools?: { function?: { name?: string } }[]
		}
		if (
			(parsed.tools ?? []).some(
				(tool) => tool.function?.name === 'submit_scene',
			)
		) {
			sceneWriteTurns.push(text)
			if (text.includes('This is a rewrite of an existing scene'))
				blockedRewritePrompts.push(text)
		}
		return flow(
			new Request(request.url, {
				method: request.method,
				headers: request.headers,
				body,
			}),
		)
	}
	project.tasks.registerWork({ workId, title: work.title })
	const worker = chapterWorker(project, 'v0001', work, models, { fetch })
	const signal = new AbortController().signal
	const stepIssues: string[] = []
	await worker.worker.write({
		workId,
		chapterId,
		link: 'none',
		desensitized: false,
		signal,
		recordStepIssue: (detail) => stepIssues.push(detail),
	})

	const script = (
		await project.readFile(`source/production/${chapterId}/draft.nvs`)
	).toString()
	// The rewritten scene replaces the blocked one…
	expect(script).toContain('桥边的灯亮起来，纸船在光影里前行')
	// …while the never-blocked scene survives untouched: the flow only ever
	// answered one scene-one write, and the draft carries it verbatim.
	expect(script).toContain('暮色中，一只纸船从桥下漂过。')
	// The red-lined rewrite is a single scene.write run that carries the red
	// lines as mandatory constraints; the original scene writes never saw them.
	expect(blockedRewritePrompts.length).toBeGreaterThan(0)
	expect(
		blockedRewritePrompts.every((prompt) =>
			prompt.includes('Keep the adaptation non-graphic'),
		),
	).toBe(true)
	const initialWrites = sceneWriteTurns.filter(
		(text) => !text.includes('This is a rewrite of an existing scene'),
	)
	expect(
		initialWrites.every(
			(text) => !text.includes('Keep the adaptation non-graphic'),
		),
	).toBe(true)
	// The rewrite converged, so the write step reports no leftover blockage.
	expect(stepIssues).toEqual([])
})
