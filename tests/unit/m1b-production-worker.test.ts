import { EventEmitter, once } from 'node:events'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile } from '@earendil-works/pi-schema'
import {
	type ContinuityLedger,
	formatVersion,
	projectFiles,
} from '@novelive/format/model'
import * as scriptFormat from '@novelive/format/script'
import sharp from 'sharp'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createConfigStore } from '../../packages/creator/src/config'
import {
	type Command,
	type CommandInput,
	type CreatorFrame,
	commands,
} from '../../packages/creator/src/contract'
import { productionChapterRecordEvent } from '../../packages/creator/src/contract/production'
import type { ProductionQueue } from '../../packages/creator/src/contract/queue'
import { ProjectEditor } from '../../packages/creator/src/editor/history'
import { CreativeRevisions } from '../../packages/creator/src/editor/revisions'
import {
	captureChapterRules,
	saveRules,
} from '../../packages/creator/src/editor/rules'
import { importTxtProject } from '../../packages/creator/src/import/wizard'
import { Project } from '../../packages/creator/src/project'
import { createProduction } from '../../packages/creator/src/project/production'
import { failureDetail } from '../../packages/creator/src/project/production/recovery'
import {
	chapterWorker,
	productionBible,
	productionModels,
} from '../../packages/creator/src/project/production-worker'
import {
	ChapterScheduler,
	transientRetries,
} from '../../packages/creator/src/scheduler/chapter'
import {
	chapterImageBudget,
	quoteSpend,
	type RunBudget,
	requestedOutputTokens,
	SpendBudgetError,
} from '../../packages/creator/src/usage/spend'
import { bible } from '../fixtures/cassettes/m1b-art/fixture'
import { configuration } from '../fixtures/cassettes/m1b-gate/fixture'
import {
	isDigestRequest,
	isPreviewSegmentRequest,
	kernelFinishTools,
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

const original = [
	'第一章 纸船',
	'暮色中，一只纸船从桥下漂过。',
	'第二章 灯火',
	'桥边的灯亮了，纸船继续向前漂。',
	'',
].join('\n')

async function fixture(source = original, title = 'Paper boat') {
	const sourcePath = join(directory, `${title}.txt`)
	await writeFile(sourcePath, source)
	const imported = await importTxtProject({
		sourcePath,
		folder: directory,
		title,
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

/** Passing visual-audit tool arguments: every score at 1, no failing checks. */
function passingAudit() {
	return {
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
	}
}

/** Painter slot-fill tool arguments with one shared visible-content text. */
function painterSlots(content: string) {
	return {
		subject: content,
		pose: content,
		camera: content,
		lighting: content,
		mood: content,
	}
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
		if (model === 'offline-art-visual')
			painterOutput = requestedOutputTokens(req, body)
		requests.push(model)
		return kernelFinishTools(body).includes('submit_staging')
			? kernelSse('submit_staging', {
					directives: [],
					newAssets: [],
					merges: {},
				})
			: kernelSse('submit_image_slots', painterSlots('蓝色制服。'))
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
		signal: new AbortController().signal,
	})
	const service = art()
	const [job] = await service.register(
		[{ id: 'ada/uniform/neutral', kind: 'character', description: '蓝色制服' }],
		bible,
	)
	await service.draw(job, bible)
	expect(requests).toEqual(['offline-art-fast', 'offline-art-visual'])
	expect(painterOutput).toBe(4096)
})

test('a painter slots escalation materializes both base and variant placeholders before publication', async () => {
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
		// The base painter kernel run escalates after its two budgeted turns
		// plus two forced finish-only turns (4 requests); the variant then
		// inherits the base's placeholder without any provider request.
		expect(requests).toBe(4)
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
		kernelSse('submit_staging', {
			directives: [
				{
					afterLineId: '',
					op: 'show',
					args: { asset: 'ada/uniform/neutral', slot: 'center' },
				},
			],
			newAssets: [],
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
			'at most 0 new provider images',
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
		kernelSse('submit_staging', {
			directives: [
				{ afterLineId: '', op: 'bg', args: { asset: 'room/night' } },
			],
			newAssets:
				++chapter === 1
					? [
							{
								id: 'room/night',
								kind: 'variant',
								description: 'Night',
								reason: 'Night beat',
							},
							{
								id: 'cg-unused',
								kind: 'cg',
								description: 'Unreferenced',
								reason: 'Spare',
							},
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

test('resume replaces an oversized drawing queue with staging trimmed to the image budget', async () => {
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
				return kernelSse('submit_staging', {
					directives: [
						{ afterLineId: '', op: 'bg', args: { asset: 'room/night' } },
					],
					newAssets: [
						{
							id: 'room/night',
							kind: 'variant',
							description: 'Night',
							reason: 'Night beat',
						},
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
		// One kernel staging run per scene: the over-budget variant submission is
		// trimmed deterministically to its base, never repaired by the model.
		expect(prompts).toHaveLength(1)
		expect(prompts[0]).toContain('at most 1 new provider images')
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
		// IPC-09 接缝断言：事件载荷的 runId 就是产生它的 run_step 行主键
		// （步骤级运行身份）——写/审稿/演出事件都带它，运行记录抽屉靠它
		// 与 journal 记录对齐。
		const stepRows = session.project.database
			.prepare("SELECT step_id AS stepId FROM run_step WHERE purpose = 'write'")
			.all() as { stepId: string }[]
		expect(stepRows).toHaveLength(1)
		expect(events[0]?.payload).toMatchObject({ runId: stepRows[0]?.stepId })
	} finally {
		await production.close()
	}
})

test('invalid staging does not advertise assets without drawing metadata on retry', async () => {
	const { projectDir, workId } = await fixture(
		[
			'第一章 纸船',
			'暮色中，一只纸船从桥下漂过。',
			'',
			'桥边的灯亮了，纸船继续向前漂。',
			'',
		].join('\n'),
	)
	using project = await Project.open(projectDir)
	const work = await project.read(projectFiles.work('v0001', workId))
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)
	let sceneTwoAttempts = 0
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const body = await new Request(input, init).json()
		const text = JSON.stringify(body.messages)
		const sceneTwo = text.includes('Scene 2 of 2')
		// Scene 2 on the first run costumes a character who never takes the stage
		// in scene 1: per-scene verify allows it (she could have entered in scene 1),
		// so the failure surfaces at the chapter compile gate, invalidating the
		// scene journal rows so the retry recovers without leaving partial registry state.
		const bad = sceneTwo && ++sceneTwoAttempts === 1
		return kernelSse('submit_staging', {
			directives: [
				...(sceneTwo
					? []
					: [{ afterLineId: '', op: 'bg', args: { asset: 'room/day' } }]),
				...(bad
					? [
							{
								afterLineId: '',
								op: 'costume',
								args: { asset: 'ada/uniform' },
							},
						]
					: []),
			],
			newAssets: [
				...(sceneTwo
					? []
					: [
							{
								id: 'room/day',
								kind: 'location',
								description: 'Sunny',
								reason: 'First appearance',
							},
						]),
				...(bad
					? [
							{
								id: 'ada/uniform/neutral',
								kind: 'character',
								description: 'Blue uniform',
								reason: 'First appearance',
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
		[
			'scene 纸船',
			'source p0001',
			'',
			': 暮色中，一只纸船从桥下漂过。 #0001',
			'',
			'scene 河岸',
			'source p0002',
			'',
			': 桥边的灯亮了，纸船继续向前漂。 #0002',
			'',
		].join('\n'),
	)
	const ctx = {
		workId,
		chapterId,
		link: 'none',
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

test.each(['draw', 'empty', 'bad digest'])(
	'recovers staging interrupted after installing the chapter and dependencies (%s)',
	async (mode) => {
		const { projectDir, workId } = await fixture()
		let project = await Project.open(projectDir)
		const work = await project.read(projectFiles.work('v0001', workId))
		const chapterId = work.chapterIds[0]
		const chapterFile = projectFiles.chapter({
			volumeId: 'v0001',
			workId,
			chapterId,
		})
		const drawing = 'source/production/art/room/day.json'
		const wantsDraw = mode !== 'empty'
		const config = createConfigStore(directory, createTestCipher(), true)
		await config.update(configuration)
		await project.writeFile(
			`source/production/${chapterId}/draft.nvs`,
			'scene 纸船\nsource p0001\n\n: 暮色中，一只纸船从桥下漂过。 #0001\n',
		)
		project.tasks.registerWork({ workId, title: work.title })
		const { worker } = chapterWorker(
			project,
			'v0001',
			work,
			await productionModels(config),
			{
				fetch: async () =>
					kernelSse('submit_staging', {
						directives: wantsDraw
							? [{ afterLineId: '', op: 'bg', args: { asset: 'room/day' } }]
							: [],
						newAssets: wantsDraw
							? [
									{
										id: 'room/day',
										kind: 'location',
										description: 'Sunny',
										reason: 'First appearance',
									},
								]
							: [],
						merges: {},
					}),
			},
		)
		const queue = new ChapterScheduler(project.database, {
			...worker,
			write: async () => {},
			review: async () => {},
		})
		const write = project.writeFile.bind(project)
		let reached = false
		vi.spyOn(project, 'writeFile').mockImplementation(async (path, content) => {
			await write(path, content)
			if (
				path !== chapterFile.path ||
				!JSON.parse(Buffer.from(content).toString('utf8')).sceneIds.length
			)
				return
			expect(
				project.database
					.prepare("SELECT phase FROM task WHERE kind = 'chapter'")
					.get()?.phase,
			).toBe('stage')
			if (mode === 'bad digest')
				project.database
					.prepare(
						'UPDATE production_checkpoint_file SET content = ? WHERE path = ?',
					)
					.run(Buffer.from('wrong bytes'), chapterFile.path)
			reached = true
			queue.dispose()
			project.close()
			throw new Error('simulated process exit')
		})
		queue.start(workId, [chapterId])
		queue.confirmVisual(workId)
		await queue.idle()
		if (!reached)
			throw new Error(
				JSON.stringify(
					project.database
						.prepare(
							"SELECT status, error_type, error_message FROM run WHERE kind = 'chapter'",
						)
						.all(),
				),
			)
		const owner = createProduction(
			directory,
			config,
			undefined,
			() => {},
			() => {},
		)
		try {
			await owner.remember(workId, projectDir)
			await owner.getQueue()
		} finally {
			await owner.close()
		}
		project = await Project.open(projectDir)
		try {
			const valid = mode !== 'bad digest'
			expect(
				project.database
					.prepare("SELECT phase FROM task WHERE kind = 'chapter'")
					.get()?.phase,
			).toBe(valid ? 'await_draw' : 'stage')
			expect(
				project.database
					.prepare(
						"SELECT a.ref_id FROM task_dep d JOIN task a ON a.task_id = d.depends_on WHERE a.kind = 'image'",
					)
					.all(),
			).toEqual(mode === 'draw' ? [{ ref_id: 'room/day' }] : [])
			const { sceneIds } = await project.read(chapterFile)
			expect(sceneIds).toHaveLength(valid ? 1 : 0)
			if (valid)
				expect(
					(
						await project.readFile(
							projectFiles.scene(
								{ volumeId: 'v0001', workId, chapterId },
								sceneIds[0],
							),
						)
					).toString(),
				).toContain('一只纸船')
			if (mode === 'draw')
				expect(
					JSON.parse((await project.readFile(drawing)).toString()),
				).toMatchObject({ job: { assetId: 'room/day' } })
			else
				await expect(project.readFile(drawing)).rejects.toMatchObject({
					code: 'ENOENT',
				})
			expect(
				project.database
					.prepare(
						"SELECT count(*) AS n FROM run_step WHERE purpose = 'stage' AND status = 'completed'",
					)
					.get()?.n,
			).toBe(valid ? 1 : 0)
			const restarted = new ScriptedWorker()
			const next = new ChapterScheduler(project.database, restarted)
			next.continue(workId)
			await next.idle()
			expect(restarted.calls).toEqual(
				mode === 'draw'
					? ['draw:room/day']
					: valid
						? []
						: [`stage:${chapterId}`],
			)
			expect(next.snapshot(workId).chapters[0]?.status).toBe('published')
			next.dispose()
		} finally {
			project.close()
		}
	},
)

test('a reused pending variant queues its missing base before the variant', async () => {
	const { projectDir, workId } = await fixture()
	using project = await Project.open(projectDir)
	const work = await project.read(projectFiles.work('v0001', workId))
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)
	let stages = 0
	const fetch: typeof globalThis.fetch = async () =>
		kernelSse('submit_staging', {
			directives: [
				{ afterLineId: '', op: 'bg', args: { asset: 'room/night' } },
			],
			newAssets:
				++stages === 1
					? [
							{
								id: 'room/night',
								kind: 'variant',
								description: 'Night',
								reason: 'Night beat',
							},
						]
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
		expect(requests.at(-1)).toBe('offline-art-visual')
	} finally {
		releaseWriter.resolve()
		await production.close()
	}
})

test('a settings save updates director scene concurrency in an open production session', async () => {
	const paragraphs = [
		'暮色中，一只纸船从桥下漂过。',
		'桥边的灯亮了，纸船继续向前漂。',
	]
	const { projectDir, workId } = await fixture(
		['第一章 纸船', ...paragraphs, ''].join('\n\n'),
	)
	const chapterId = 'ch0001'
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update({ ...configuration, production: { textConcurrency: 1 } })
	{
		using project = await Project.open(projectDir)
		await project.writeFile(
			`source/production/${chapterId}/draft.nvs`,
			paragraphs
				.map(
					(text, index) =>
						`scene 第${index + 1}幕\nsource p000${index + 1}\n\n: ${text}\n`,
				)
				.join('\n'),
		)
		project.tasks.registerWork({ workId, title: 'Paper boat' })
		const scripted = new ScriptedWorker()
		scripted.hold(`write:${chapterId}`)
		const queue = new ChapterScheduler(project.database, scripted)
		try {
			queue.start(workId, [chapterId])
			queue.confirmVisual(workId)
			queue.stop(workId)
			await queue.idle()
		} finally {
			queue.dispose()
		}
	}
	let inFlight = 0
	let peak = 0
	const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
		const body = await new Request(input, init).json()
		expect(kernelFinishTools(body)).toContain('submit_staging')
		peak = Math.max(peak, ++inFlight)
		await new Promise<void>((resolve) => setImmediate(resolve))
		inFlight--
		return kernelSse('submit_staging', {
			directives: [],
			newAssets: [],
			merges: {},
		})
	})
	const production = createProduction(
		directory,
		config,
		{ fetch },
		() => {},
		() => {},
		undefined,
		['art'],
	)
	try {
		await production.remember(workId, projectDir)
		const session = await production.get(workId)
		await config.update({ production: { textConcurrency: 2 } })
		await production.refreshSettings()
		session.queue.continue(workId)
		await expect
			.poll(() => session.snapshot().chapters)
			.toMatchObject([{ status: 'published' }])
		expect(fetch).toHaveBeenCalledTimes(2)
		expect(peak).toBe(2)
	} finally {
		await production.close()
	}
})

test.each([
	{ scenario: 'unchanged setting' },
	{ scenario: 'changed setting', redraw: true },
	{ scenario: 'review rejected', reject: true },
	{ scenario: 'first image blocked', firstImage: true },
	{ scenario: 'local image check failed', localRejection: true },
])(
	'recording resumes an image budget pause: $scenario',
	async ({ redraw, reject, firstImage, localRejection }) => {
		const { projectDir, workId } = await fixture()
		const config = createConfigStore(directory, createTestCipher(), true)
		await config.update(configuration)
		const models = await productionModels(config)
		const visualModel = configuration.models.visual.model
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
			const work = await project.read(projectFiles.work('v0001', workId))
			const { worker, art } = chapterWorker(project, 'v0001', work, models, {
				mode: 'record',
				directory: join(directory, 'cassettes'),
				async spend(request, send) {
					if (blockImage && request.url.endsWith('/images/generations'))
						throw new SpendBudgetError('超出工程预算')
					if (request.url.endsWith('/chat/completions')) {
						const { model } = await request.clone().json()
						if (
							(model === visualModel && !allowReview) ||
							(model === models.main.model && blockRewrite)
						)
							throw new SpendBudgetError('超出工程预算')
					}
					return send(request, await quoteSpend(request))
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
					if (body.model === visualModel && rejectReview) {
						rejectReview = false
						blockImage = true
						return kernelSse('submit_visual_audit', {
							identity: 1,
							anchors: 1,
							description: 0.2,
							style: 1,
							artifacts: 1,
							styleItems: {
								lineWeight: { pass: true, reason: '线条粗细与参考一致。' },
								skin: { pass: true, reason: '肤色与参考一致。' },
								shadowDepth: { pass: true, reason: '暗部深浅与参考一致。' },
								fragmentTexture: {
									pass: true,
									reason: '没有参考之外的碎纹理。',
								},
							},
							failedChecks: ['description'],
							feedback: 'Move the window to the center.',
						})
					}
					return body.model === visualModel
						? kernelSse('submit_visual_audit', passingAudit())
						: kernelSse(
								'submit_image_slots',
								painterSlots(
									localRejection && painterPrompts.length > 1
										? 'A bright room with clear edges.'
										: 'A sunny room.',
								),
							)
				},
			})
			const queue = new ChapterScheduler(project.database, {
				...worker,
				write: async () => {},
				review: async () => {},
				stage,
			})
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
					// The undecodable first candidate retries inside the same paint
					// session before the audit spend refusal pauses the chapter.
					...(localRejection ? [models.image.model] : []),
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
					models.image.model,
					visualModel,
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
			// Kernel era: the painter slots and audits are journaled, so a budget
			// resume only re-runs them when their inputs changed (the redrawn
			// location bible description); the image generation itself is not
			// journaled and always re-dispatches against the provider.
			expect(requests).toEqual([
				models.main.model,
				// Window 1 generates once unless the first image is budget-blocked.
				...(firstImage ? [] : [models.image.model]),
				// The local-rejection retry adds its technical round inside window 1.
				...(localRejection ? [models.image.model] : []),
				// Redrawn bible descriptions change the slots input, so the refill
				// is a real request instead of a journal reuse.
				...(redraw ? [models.main.model] : []),
				// Every resume regenerates the image: generation is not journaled.
				models.image.model,
				// The review-rejection scenario reslots after the rejected audit…
				...(reject
					? [
							visualModel,
							models.main.model,
							models.image.model,
							models.image.model,
						]
					: []),
				visualModel,
			])
			if (redraw)
				expect(painterPrompts.at(-1)).toContain('A moonlit observatory')
			if (localRejection) {
				// Technical decode failures never refill the slots: the failure
				// note rides inside the retried image prompt itself.
				expect(painterPrompts).toHaveLength(1)
				expect(imagePrompts[1]).toContain('图片无法解码。')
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
				? kernelSse('submit_visual_audit', passingAudit())
				: kernelSse('submit_image_slots', painterSlots('A sunny room.'))
		}
		images.push(await request.json())
		if (returnUrl) return Response.json({ data: [{ url }] })
		const png = await candidatePng()
		return Response.json({ data: [{ b64_json: png.toString('base64') }] })
	}
	const recorded = join(directory, 'cassettes')
	const regenerate = async (target: string, seedDirectory?: string) => {
		if (seedDirectory)
			// Reuse-with-recording in one directory: the seeded rows answer
			// repeated identities in order while fresh generations append.
			await cp(seedDirectory, target, { recursive: true })
		const production = createProduction(
			directory,
			config,
			{
				mode: 'record',
				directory: target,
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
	// Kernel era: the painter slot fill and the visual audits are journaled
	// runs. The two candidates share the slots input, so one slots request
	// covers both — but each audit input carries the candidate digest, so
	// distinct candidate bytes audit as real requests. The cassette-replayed
	// regeneration below reuses the slots journal entry but produces fresh
	// candidate bytes, so one of its audits runs again as a real request.
	expect(textModels).toEqual([
		configuration.models.main.model,
		configuration.models.visual.model,
		configuration.models.visual.model,
	])
	const [third, fourth] = await regenerate(join(directory, 'fresh'), recorded)
	expect(images).toHaveLength(4)
	if (returnUrl) expect(downloads).toEqual([url, url, url, url])
	expect(images.slice(2)).toEqual(images.slice(0, 2))
	expect(third.equals(first)).toBe(true)
	expect(third.equals(fourth)).toBe(false)
	expect(textModels).toHaveLength(4)
}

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
		const session = await production.get(workId)
		await session.start()
		await expect
			.poll(() => session.snapshot().preparation, { timeout: 10_000 })
			.toMatchObject({
				status: 'failed',
				failedStage: 'preview',
				error: { code: 'invalid_config' },
			})
		expect(fetch).toHaveBeenCalled()
		// The failure is observed the moment the first preparation failure
		// propagates. How many preparation requests were already in flight by
		// then depends on scheduling, and each one records its cassette row
		// only after draining its own error response. Every dispatched request
		// must end up recorded, so poll until rows and calls line up.
		await expect
			.poll(
				async () => {
					const rows = (
						await readFile(join(cassette, 'cassette.jsonl'), 'utf8')
					)
						.trim()
						.split('\n')
						.map((line) => JSON.parse(line))
					return {
						complete: rows.length === fetch.mock.calls.length,
						unexpected: rows.filter(
							({ status, path }) =>
								status !== 400 || path !== '/v1/chat/completions',
						),
					}
				},
				{ timeout: 10_000 },
			)
			.toEqual({ complete: true, unexpected: [] })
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
		const session = await production.get(workId)
		await session.start()
		await expect
			.poll(() => session.snapshot().preparation, { timeout: 10_000 })
			.toMatchObject({
				status: 'failed',
				failedStage: 'preview',
				error: {
					code: 'invalid_config',
					message: expect.stringContaining('超出工程预算'),
				},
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
		if (!request.url.endsWith('/images/generations')) {
			const body = await request.json()
			return kernelFinishTools(body).includes('submit_visual_audit')
				? kernelSse('submit_visual_audit', passingAudit())
				: kernelSse('submit_image_slots', painterSlots('Sunny'))
		}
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
			.poll(() => requests, { timeout: 10_000 })
			.toEqual([configuration.models.image.model])
		await call('config.update', {
			models: { image: { model: 'offline-updated-image', concurrency: 2 } },
		})
		oldDraw.resolve()
		await expect
			.poll(() => requests, { timeout: 10_000 })
			.toEqual([
				configuration.models.image.model,
				'offline-updated-image',
				'offline-updated-image',
			])
		newDraws.resolve()
		await expect
			.poll(() => call('production.get', { workId }), { timeout: 10_000 })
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

test('scene rewrites pair chapter paragraphs with their ids without dropping empty segments', async () => {
	const { projectDir, workId } = await fixture(
		'第一章 纸船\n第一段。\n第二段。\n第三段。\n',
	)
	using project = await Project.open(projectDir)
	const volumeId = 'v0001'
	const work = await project.read(projectFiles.work(volumeId, workId))
	const chapterId = work.chapterIds[0]
	const chapterFile = projectFiles.chapter({ volumeId, workId, chapterId })
	const chapter = await project.read(chapterFile)
	const sourceFile = projectFiles.chapterText(chapterId)
	await project.writeFile(
		sourceFile,
		'第一段。\n同段第二行。\n\n\n\n第三段。  \n',
	)
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)
	const models = await productionModels(config)
	const nvs = 'scene 纸船\nsource p0001-p0003\n\n: 纸船漂过。'
	const fetch = vi.fn(
		writerFlow({
			scenes: [{ title: '纸船', from: 'p0001', to: 'p0003', nvs }],
			onRequest: ({ text, toolResults }) => {
				if (toolResults === 0) {
					expect(text).toContain(
						'Source paragraphs of this scene:\np0001: 第一段。\n同段第二行。\np0002: \np0003: 第三段。',
					)
					expect(text).not.toContain('p0003: 第三段。  ')
				}
			},
		}),
	)
	const worker = chapterWorker(project, volumeId, work, models, { fetch })
	const signal = new AbortController().signal
	const scene = { sourceIds: chapter.paragraphIds, nvs, instruction: '润色' }
	await worker.rewriteScene(chapterId, scene, signal)
	expect(fetch).toHaveBeenCalled()

	await project.write(chapterFile, { ...chapter, paragraphIds: [] })
	await project.writeFile(sourceFile, '')
	fetch.mockClear()
	await expect(worker.rewriteScene(chapterId, scene, signal)).rejects.toThrow(
		'所选原文不属于这个场景。',
	)
	expect(fetch).not.toHaveBeenCalled()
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

test('real worker base exhaustion enters needs_attention without placeholder, waits for pick, then continues variant to placeholder fallback', async () => {
	const { projectDir, workId } = await fixture()
	using project = await Project.open(projectDir)
	const work = await project.read(projectFiles.work('v0001', workId))
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update({
		...configuration,
		models: {
			...configuration.models,
			image: { ...configuration.models.image, retries: 0 },
		},
	})
	const models = await productionModels(config)
	const imageCalls: string[] = []
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const req = new Request(input, init)
		if (req.url.includes('/images/')) {
			const form = req.headers.get('content-type')?.startsWith('multipart/')
				? await req.formData()
				: undefined
			const body = form ? Object.fromEntries(form) : await req.json()
			imageCalls.push(String(body.prompt))
			const [width, height] = String(body.size).split('x').map(Number)
			const transparent = body.background === 'transparent'
			const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect x="${Math.floor(width / 3)}" y="${Math.floor(height / 8)}" width="${Math.floor(width / 3)}" height="${Math.floor((height * 7) / 8)}" fill="#3060c0"/></svg>`
			const img = sharp(Buffer.from(svg))
			const bytes = await (transparent ? img : img.removeAlpha())
				.png()
				.toBuffer()
			return Response.json({ data: [{ b64_json: bytes.toString('base64') }] })
		}
		const body = await req.json()
		const tools = kernelFinishTools(body)
		if (tools.includes('submit_image_slots'))
			return kernelSse('submit_image_slots', painterSlots('Ada'))
		if (tools.includes('submit_visual_audit')) {
			// Both the base costume and the variant fail visual review on their
			// single attempt (retries=0): the base must enter needs_attention with
			// candidates and NO placeholder file, while the variant must wait
			// until manual pick and only then fall back to a placeholder.
			return kernelSse('submit_visual_audit', {
				identity: 1,
				anchors: 0.2,
				description: 1,
				style: 1,
				artifacts: 1,
				styleItems: {
					lineWeight: { pass: true, reason: '线条粗细与参考一致。' },
					skin: { pass: true, reason: '肤色与参考一致。' },
					shadowDepth: { pass: true, reason: '暗部深浅与参考一致。' },
					fragmentTexture: { pass: true, reason: '没有参考之外的碎纹理。' },
				},
				failedChecks: ['anchors'],
				feedback: 'Missing hairpin.',
			})
		}
		return kernelSse('submit_staging', {
			directives: [],
			newAssets: [],
			merges: {},
		})
	}
	const { worker, art } = chapterWorker(project, 'v0001', work, models, {
		fetch,
	})
	const jobs = await art().register(
		[
			{ id: 'ada/uniform/neutral', kind: 'character', description: 'Ada' },
			{
				id: 'ada/uniform/angry',
				kind: 'expression',
				description: 'Angry Ada',
			},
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

		// Base exhausted -> needs_attention with candidates; NO placeholder at
		// base asset path; variant did not draw or write a placeholder yet.
		const registryBefore = await art().registry()
		const baseEntry = registryBefore.entries.find(
			(e) => e.id === 'ada/uniform/neutral',
		)
		const variantEntry = registryBefore.entries.find(
			(e) => e.id === 'ada/uniform/angry',
		)
		expect(baseEntry?.status).toBe('needs_attention')
		expect(variantEntry?.status).toBe('pending')
		await expect(project.readFile(baseEntry?.path ?? '')).rejects.toThrow()
		await expect(project.readFile(variantEntry?.path ?? '')).rejects.toThrow()
		const candidates = await art().attentionCandidates('ada/uniform/neutral')
		expect(candidates.length).toBeGreaterThanOrEqual(1)
		expect(imageCalls.every((p) => !p.includes('双眉压低、牙关紧咬'))).toBe(
			true,
		)

		// Manual pick promotes candidate -> base drawn -> variant continues and
		// (since its own single review fails) only the variant writes a placeholder.
		await queue.pickAssetCandidate(
			workId,
			'ada/uniform/neutral',
			candidates[0].id,
		)
		await queue.idle()

		const registryAfter = await art().registry()
		expect(
			registryAfter.entries.find((e) => e.id === 'ada/uniform/neutral')?.status,
		).toBe('drawn')
		expect(
			registryAfter.entries.find((e) => e.id === 'ada/uniform/angry')?.status,
		).toBe('placeholder')
		expect(imageCalls.some((p) => p.includes('双眉压低、牙关紧咬'))).toBe(true)
		expect(queue.snapshot(workId).chapters[0]).toMatchObject({
			status: 'published',
			issue: { kind: 'placeholder', count: 1 },
		})
	} finally {
		queue.dispose()
	}
})

test.each([
	{ draft: 'a normal draft', bestEffort: false, compileCount: 1 },
	{
		draft: 'a draft with a locally invalid scene',
		bestEffort: true,
		compileCount: 2,
	},
])(
	'writing $draft compiles the chapter $compileCount time(s)',
	async ({ bestEffort, compileCount }) => {
		const { projectDir, workId } = await fixture(
			'第一章 纸船\n暮色中，一只纸船从桥下漂过。\n桥边的灯亮了，纸船继续向前漂。\n',
		)
		using project = await Project.open(projectDir)
		const work = await project.read(projectFiles.work('v0001', workId))
		const config = createConfigStore(directory, createTestCipher(), true)
		await config.update(configuration)
		const models = await productionModels(config)
		const chapterId = work.chapterIds[0]
		const fetch = writerFlow({
			scenes: [
				{
					title: '纸船',
					from: 'p0001',
					to: 'p0001',
					nvs: `scene 纸船\nsource p0001-p0001\n\n${bestEffort ? '@show ada/uniform/neutral center\n' : ''}: 暮色中，一只纸船从桥下漂过。`,
				},
				{
					title: '灯火',
					from: 'p0002',
					to: 'p0002',
					nvs: `scene 灯火\nsource p0002-p0002\n\n${bestEffort ? '@move center right\n' : ''}: 桥边的灯亮了，纸船继续向前漂。`,
				},
			],
		})
		project.tasks.registerWork({ workId, title: work.title })
		const { worker, art } = chapterWorker(project, 'v0001', work, models, {
			fetch,
		})
		if (bestEffort)
			await art().register(
				[{ id: 'ada/uniform/neutral', kind: 'character', description: 'Ada' }],
				bible,
			)
		const compile = vi.spyOn(scriptFormat, 'compileScript')
		try {
			await worker.write({
				workId,
				chapterId,
				link: 'none',
				signal: new AbortController().signal,
			})
			const script = (
				await project.readFile(`source/production/${chapterId}/draft.nvs`)
			).toString()
			expect(compile.mock.calls.filter(([nvs]) => nvs === script)).toHaveLength(
				compileCount,
			)
		} finally {
			compile.mockRestore()
		}
	},
)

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
	let ledgerPrompt: string | undefined
	const flow = writerFlow({
		scenes: [
			{ title: '纸船', from: 'p0001', to: 'p0001', nvs: sceneOneNvs },
			{ title: '灯火', from: 'p0002', to: 'p0002', nvs: sceneTwoNvs },
		],
		onRequest: ({ tools, text }) => {
			if (tools.includes('submit_ledger')) ledgerPrompt = text
		},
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
		signal,
		recordStepIssue: (detail) => stepIssues.push(detail),
	})

	const script = (
		await project.readFile(`source/production/${chapterId}/draft.nvs`)
	).toString()
	// The rewritten scene replaces the blocked one…
	expect(script).toContain('桥边的灯亮起来，纸船在光影里前行')
	expect(ledgerPrompt).toContain('桥边的灯亮起来，纸船在光影里前行')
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

test.each([
	{
		phase: 'write',
		killPoint: 'before first file',
		failure: false,
		resumesAt: 'review',
	},
	{
		phase: 'review',
		killPoint: 'after draft write',
		failure: false,
		resumesAt: 'stage',
	},
	{
		phase: 'review',
		killPoint: 'after draft write',
		failure: 'staged digest',
		resumesAt: 'review',
	},
	{
		phase: 'review',
		killPoint: 'after draft write',
		failure: 'installed digest',
		resumesAt: 'review',
	},
	{
		phase: 'review',
		killPoint: 'after draft write',
		failure: 'recovery write',
		resumesAt: 'review',
	},
] as const)(
	'recovers $phase at $killPoint (failure: $failure)',
	async ({ phase, killPoint, failure, resumesAt }) => {
		const { projectDir, workId } = await fixture()
		let project = await Project.open(projectDir)
		const work = await project.read(projectFiles.work('v0001', workId))
		const chapterId = work.chapterIds[0]
		const draft = `source/production/${chapterId}/draft.nvs`
		const scene =
			'scene 纸船\nsource p0001-p0001\n\n: 暮色中，一只纸船从桥下漂过。'
		const config = createConfigStore(directory, createTestCipher(), true)
		await config.update(configuration)
		const models = await productionModels(config)
		const fetch = writerFlow({
			scenes: [{ title: '纸船', from: 'p0001', to: 'p0001', nvs: scene }],
			onSceneTurn: ({ toolResults }) =>
				toolResults === 0
					? undefined
					: kernelSse('submit_scene', {
							nvs: scene,
							proposedMarks: [
								{ name: 'glow', css: 'color: red;', perChar: false },
							],
						}),
		})
		project.tasks.registerWork({ workId, title: work.title })
		if (phase === 'review') await project.writeFile(draft, scene)
		const { worker } = chapterWorker(project, 'v0001', work, models, { fetch })
		const queue = new ChapterScheduler(project.database, {
			...worker,
			...(phase === 'review' && { write: async () => {} }),
		})
		const writeFile = project.writeFile.bind(project)
		let reached = false
		vi.spyOn(project, 'writeFile').mockImplementation(async (path, bytes) => {
			if (path !== draft) return writeFile(path, bytes)
			if (killPoint === 'after draft write') await writeFile(path, bytes)
			expect(
				project.database
					.prepare("SELECT phase FROM task WHERE kind = 'chapter'")
					.get()?.phase,
			).toBe(phase)
			expect(
				project.database
					.prepare('SELECT status FROM production_checkpoint WHERE stage = ?')
					.get(phase)?.status,
			).toBe('pending')
			if (failure === 'staged digest')
				project.database
					.prepare(
						'UPDATE production_checkpoint_file SET content = ? WHERE path = ?',
					)
					.run(Buffer.from('corrupt staged draft'), draft)
			if (failure === 'installed digest')
				await writeFile(path, 'corrupt installed draft')
			reached = true
			queue.dispose()
			project.close()
			throw new Error('simulated process exit')
		})
		queue.start(workId, [chapterId])
		queue.confirmVisual(workId)
		await queue.idle()
		expect(reached).toBe(true)

		if (killPoint === 'before first file') {
			using observer = await Project.open(projectDir)
			expect(
				observer.database
					.prepare('SELECT status FROM production_checkpoint')
					.get()?.status,
			).toBe('pending')
			await expect(observer.readFile(draft)).rejects.toMatchObject({
				code: 'ENOENT',
			})
		}
		async function restartOwner() {
			const owner = createProduction(
				directory,
				config,
				undefined,
				() => {},
				() => {},
			)
			try {
				await owner.remember(workId, projectDir)
				if (killPoint === 'before first file') await owner.playerStatus(workId)
				else await owner.getQueue()
			} finally {
				await owner.close()
			}
		}

		const ledger = projectFiles.ledger(chapterId)
		if (failure === 'recovery write') {
			const recoveryWrite = Project.prototype.writeFile
			const spy = vi
				.spyOn(Project.prototype, 'writeFile')
				.mockImplementation(async function (this: Project, path, bytes) {
					if (path === ledger.path) throw new Error('recovery write failed')
					await recoveryWrite.call(this, path, bytes)
				})
			try {
				await restartOwner()
				expect(spy).toHaveBeenCalledWith(ledger.path, expect.any(Uint8Array))
			} finally {
				spy.mockRestore()
			}
		} else await restartOwner()
		project = await Project.open(projectDir)
		try {
			const verify = () => {
				expect(
					project.database
						.prepare("SELECT phase FROM task WHERE kind = 'chapter'")
						.get()?.phase,
				).toBe(resumesAt)
				expect(
					project.database
						.prepare(
							"SELECT count(*) AS n FROM run_step WHERE purpose = ? AND status = 'completed'",
						)
						.get(phase)?.n,
				).toBe(failure ? 0 : 1)
				return project.database
					.prepare(
						"SELECT proposal_id FROM proposal WHERE kind = 'custom-mark'",
					)
					.all()
			}
			const suggestions = verify()
			if (failure) {
				expect((await project.readFile(draft)).toString()).toBe(scene)
				await expect(project.readFile(ledger.path)).rejects.toMatchObject({
					code: 'ENOENT',
				})
				expect(
					project.database
						.prepare('SELECT count(*) AS n FROM production_checkpoint')
						.get()?.n,
				).toBe(0)
			} else {
				expect((await project.readFile(draft)).toString()).toContain(
					'一只纸船从桥下漂过。',
				)
				expect(
					await project.read(projectFiles.ledger(chapterId)),
				).toMatchObject({ chapterId })
			}
			if (phase === 'write') expect(suggestions).toHaveLength(1)
			project.close()
			await restartOwner()
			project = await Project.open(projectDir)
			expect(verify()).toEqual(suggestions)
			if (failure === 'recovery write')
				expect(
					project.database
						.prepare("SELECT status FROM task WHERE kind = 'chapter'")
						.get()?.status,
				).toBe('interrupted')
			const next = new ScriptedWorker()
			const restarted = new ChapterScheduler(project.database, next)
			restarted.continue(workId)
			await restarted.idle()
			expect(next.calls[0]).toBe(`${resumesAt}:${chapterId}`)
			restarted.dispose()
		} finally {
			if (project.database.isOpen) project.close()
		}
	},
)

test('closeLedger swallows model errors as needs-attention but rethrows cancellation and SpendBudgetError', async () => {
	const { projectDir, workId } = await fixture()
	using project = await Project.open(projectDir)
	const work = await project.read(projectFiles.work('v0001', workId))
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)
	const models = await productionModels(config)
	const sceneNvs =
		'scene 纸船\nsource p0001-p0001\n\n: 暮色中，一只纸船从桥下漂过。'
	const chapterId = work.chapterIds[0]
	project.tasks.registerWork({ workId, title: work.title })

	const runWithLedgerFetch = async (
		onLedger: (controller: AbortController) => Response | Promise<Response>,
	) => {
		const controller = new AbortController()
		const stepIssues: string[] = []
		const flow = writerFlow({
			scenes: [{ title: '纸船', from: 'p0001', to: 'p0001', nvs: sceneNvs }],
		})
		const customFetch: typeof globalThis.fetch = async (input, init) => {
			const request = new Request(input, init)
			const body = await request.arrayBuffer()
			const text = new TextDecoder().decode(body)
			const parsed = JSON.parse(text) as {
				tools?: { function?: { name?: string } }[]
			}
			if (
				(parsed.tools ?? []).some(
					(tool) => tool.function?.name === 'submit_ledger',
				)
			)
				return onLedger(controller)
			return flow(
				new Request(request.url, {
					method: request.method,
					headers: request.headers,
					body,
				}),
			)
		}
		const { worker } = chapterWorker(project, 'v0001', work, models, {
			fetch: customFetch,
		})
		await worker.write({
			workId,
			chapterId,
			link: 'none',
			signal: controller.signal,
			recordStepIssue: (detail) => stepIssues.push(detail),
		})
		return stepIssues
	}

	// 1. Model error on submit_ledger is swallowed and surfaces as a step issue.
	const issues = await runWithLedgerFetch(() =>
		Response.json(
			{ error: { message: 'ledger bad request' } },
			{ status: 400 },
		),
	)
	expect(issues.length).toBeGreaterThan(0)

	// 2. SpendBudgetError during submit_ledger is rethrown, never swallowed.
	await expect(
		runWithLedgerFetch(() => {
			throw new SpendBudgetError('ledger budget stop')
		}),
	).rejects.toThrow(SpendBudgetError)

	// 3. Cancellation during submit_ledger is rethrown, never swallowed.
	await expect(
		runWithLedgerFetch((controller) => {
			controller.abort()
			return new Response('', { status: 500 })
		}),
	).rejects.toThrow(/cancelled|abort/i)
})

test('the default scheduler shares one retry budget with the art director transport', async () => {
	const { projectDir, workId } = await fixture()
	using project = await Project.open(projectDir)
	const work = await project.read(projectFiles.work('v0001', workId))
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)
	let requests = 0
	const fetch: typeof globalThis.fetch = async () => {
		requests += 1
		return Response.json(
			{ error: { message: 'temporarily unavailable' } },
			{ status: 503, headers: { 'retry-after': '0' } },
		)
	}
	const { worker } = chapterWorker(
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
	const queue = new ChapterScheduler(project.database, {
		...worker,
		async write() {},
		async review() {},
	})
	project.tasks.registerWork({ workId, title: work.title })
	try {
		queue.start(workId, [chapterId])
		queue.confirmVisual(workId)
		await queue.idle()
		expect(queue.snapshot(workId).chapters[0]).toMatchObject({
			step: 'stage',
			issue: { kind: 'network' },
		})
		expect(requests).toBe(1 + transientRetries)
	} finally {
		queue.dispose()
	}
})

test('invalidates stale draft ledger when review rewrites script and ledger update degrades', async () => {
	const { projectDir, workId } = await fixture()
	using project = await Project.open(projectDir)
	const work = await project.read(projectFiles.work('v0001', workId))
	const [chapter1, chapter2] = work.chapterIds
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)
	const models = await productionModels(config)
	const draftScene = [
		'scene 纸船',
		'source p0001-p0001',
		'',
		'@show lin/casual/neutral center',
		': 暮色中，一只纸船从桥下漂过。',
	].join('\n')
	const chapter2Scene =
		'scene 灯火\nsource p0001-p0001\n\n: 桥边的灯亮了，纸船继续向前漂。'
	const staleFact = '林在初稿末尾仍留在桥上。'
	await project.write(projectFiles.character({ level: 'series' }, 'lin'), {
		formatVersion,
		entries: [
			{
				id: 'lin',
				name: '林',
				aliases: [],
				status: 'confirmed',
				identity: '主角',
			},
		],
	})
	await project.write(projectFiles.assetRegistry({ level: 'series' }), {
		formatVersion,
		entries: [
			{
				id: 'lin/casual/neutral',
				type: 'character',
				path: 'assets/characters/lin/casual/neutral.png',
				status: 'drawn',
				aliases: [],
			},
		],
	})

	let ledgerCalls = 0
	let reviewLedgerDegraded = false
	const chapter2Prompts: string[] = []
	const ch1Flow = writerFlow({
		scenes: [{ title: '纸船', from: 'p0001', to: 'p0001', nvs: draftScene }],
	})
	const ch2Flow = writerFlow({
		scenes: [{ title: '灯火', from: 'p0001', to: 'p0001', nvs: chapter2Scene }],
	})
	let activeChapter = chapter1

	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init)
		const body = await request.arrayBuffer()
		const text = new TextDecoder().decode(body)
		const parsed = JSON.parse(text) as {
			messages?: { content?: string }[]
			tools?: { function?: { name?: string } }[]
		}
		const tools = (parsed.tools ?? []).map((tool) => tool.function?.name ?? '')
		if (activeChapter === chapter2) {
			if (tools.includes('submit_plan') || tools.includes('submit_scene'))
				chapter2Prompts.push(text)
			return ch2Flow(
				new Request(request.url, {
					method: request.method,
					headers: request.headers,
					body,
				}),
			)
		}
		if (tools.includes('submit_ledger')) {
			ledgerCalls += 1
			if (ledgerCalls === 1)
				return kernelSse('submit_ledger', {
					facts: [{ characterId: 'lin', chapterId: chapter1, fact: staleFact }],
					injuries: [],
					openThreads: [],
				})
			reviewLedgerDegraded = true
			return Response.json(
				{ error: { message: 'ledger model unavailable' } },
				{ status: 400 },
			)
		}
		if (tools.includes('submit_review')) {
			const lineId = text.match(/纸船从桥下漂过。 #([0-9a-f]{4})\b/)?.[1]
			return kernelSse('submit_review', {
				issues: lineId
					? [
							{
								category: 'sequence',
								severity: 'major',
								sourceRef: {
									paragraphId: 'p0001',
									quote: '暮色中，一只纸船从桥下漂过。',
								},
								scriptRef: { lineIds: [lineId] },
								problem: '林在此处应已离场，需补充退场指令。',
							},
						]
					: [],
			})
		}
		if (tools.includes('submit_style_review'))
			return kernelSse('submit_style_review', { issues: [] })
		if (tools.includes('submit_revision')) {
			const lineId = text.match(/纸船从桥下漂过。 #([0-9a-f]{4})\b/)?.[1]
			const issueId = text.match(/\b(rv\d+)\b/)?.[1] ?? 'rv01'
			return kernelSse('submit_revision', {
				edits: lineId
					? [
							{
								op: 'insertAfter',
								lineId,
								nvs: '@hide lin\n: 林转身离去，桥上只剩空荡的石栏。',
								issueIds: [issueId],
							},
						]
					: [],
			})
		}
		if (tools.includes('verify_fixes')) {
			const issueId = text.match(/\b(rv\d+)\b/)?.[1] ?? 'rv01'
			return kernelSse('verify_fixes', {
				results: [{ issueId, status: 'fixed' }],
			})
		}
		return ch1Flow(
			new Request(request.url, {
				method: request.method,
				headers: request.headers,
				body,
			}),
		)
	}

	project.tasks.registerWork({ workId, title: work.title })
	const { worker } = chapterWorker(project, 'v0001', work, models, { fetch })
	const queue = new ChapterScheduler(project.database, {
		...worker,
		async stage() {
			return []
		},
	})
	try {
		queue.start(workId, [chapter1])
		queue.confirmVisual(workId)
		await queue.idle()
		expect(queue.snapshot(workId).chapters[0]).toMatchObject({
			status: 'published',
		})
	} finally {
		queue.dispose()
	}

	const revisedDraft = (
		await project.readFile(`source/production/${chapter1}/draft.nvs`)
	).toString()
	expect(revisedDraft).toContain('@hide lin')
	expect(reviewLedgerDegraded).toBe(true)
	await expect(
		project.readFile(projectFiles.ledger(chapter1).path),
	).rejects.toMatchObject({ code: 'ENOENT' })

	// Chapter 2 must not receive the stale draft ledger from chapter 1.
	activeChapter = chapter2
	await worker.write({
		workId,
		chapterId: chapter2,
		link: 'previous',
		signal: new AbortController().signal,
	})
	expect(chapter2Prompts.length).toBeGreaterThan(0)
	expect(chapter2Prompts.every((p) => !p.includes(staleFact))).toBe(true)
	expect(chapter2Prompts.every((p) => !p.includes('previousLedger'))).toBe(true)
})

test.each([
	{ killPoint: 'after draft write', failure: false, resumesAt: 'stage' },
	{
		killPoint: 'after draft write',
		failure: 'staged digest',
		resumesAt: 'review',
	},
	{
		killPoint: 'after ledger delete',
		failure: 'staged digest',
		resumesAt: 'review',
	},
] as const)(
	'recovers ledger invalidation during review at $killPoint (failure: $failure)',
	async ({ killPoint, failure, resumesAt }) => {
		const { projectDir, workId } = await fixture()
		let project = await Project.open(projectDir)
		const work = await project.read(projectFiles.work('v0001', workId))
		const chapterId = work.chapterIds[0]
		const draft = `source/production/${chapterId}/draft.nvs`
		const ledgerFile = projectFiles.ledger(chapterId)
		const scene =
			'scene 纸船\nsource p0001-p0001\n\n: 暮色中，一只纸船从桥下漂过。'
		const draftLedger = {
			formatVersion: 1 as const,
			chapterId,
			stage: {
				present: [
					{ character: 'lin', costume: 'casual', expression: 'neutral' },
				],
			},
			narrative: {
				facts: [],
				injuries: [],
				openThreads: ['draft-thread'],
			},
		}
		const config = createConfigStore(directory, createTestCipher(), true)
		await config.update(configuration)
		const models = await productionModels(config)
		const baseFlow = writerFlow({
			scenes: [{ title: '纸船', from: 'p0001', to: 'p0001', nvs: scene }],
		})
		const fetch: typeof globalThis.fetch = async (input, init) => {
			const request = new Request(input, init)
			const body = await request.arrayBuffer()
			const text = new TextDecoder().decode(body)
			const parsed = JSON.parse(text) as {
				tools?: { function?: { name?: string } }[]
			}
			const tools = (parsed.tools ?? []).map(
				(tool) => tool.function?.name ?? '',
			)
			if (tools.includes('submit_ledger'))
				return Response.json(
					{ error: { message: 'ledger degraded' } },
					{ status: 400 },
				)
			if (tools.includes('submit_review')) {
				const lineId = text.match(/纸船从桥下漂过。 #([0-9a-f]{4})\b/)?.[1]
				return kernelSse('submit_review', {
					issues: lineId
						? [
								{
									category: 'sequence',
									severity: 'major',
									sourceRef: {
										paragraphId: 'p0001',
										quote: '暮色中，一只纸船从桥下漂过。',
									},
									scriptRef: { lineIds: [lineId] },
									problem: '补充退场。',
								},
							]
						: [],
				})
			}
			if (tools.includes('submit_style_review'))
				return kernelSse('submit_style_review', { issues: [] })
			if (tools.includes('submit_revision')) {
				const lineId = text.match(/纸船从桥下漂过。 #([0-9a-f]{4})\b/)?.[1]
				const issueId = text.match(/\b(rv\d+)\b/)?.[1] ?? 'rv01'
				return kernelSse('submit_revision', {
					edits: lineId
						? [
								{
									op: 'insertAfter',
									lineId,
									nvs: ': 桥上空无一人。',
									issueIds: [issueId],
								},
							]
						: [],
				})
			}
			if (tools.includes('verify_fixes')) {
				const issueId = text.match(/\b(rv\d+)\b/)?.[1] ?? 'rv01'
				return kernelSse('verify_fixes', {
					results: [{ issueId, status: 'fixed' }],
				})
			}
			return baseFlow(
				new Request(request.url, {
					method: request.method,
					headers: request.headers,
					body,
				}),
			)
		}
		project.tasks.registerWork({ workId, title: work.title })
		await project.writeFile(draft, scene)
		await project.write(ledgerFile, draftLedger)

		const { worker } = chapterWorker(project, 'v0001', work, models, { fetch })
		const queue = new ChapterScheduler(project.database, {
			...worker,
			write: async () => {},
		})
		const writeFile = project.writeFile.bind(project)
		const removeFile = project.removeFile.bind(project)
		let reached = false
		if (killPoint === 'after draft write') {
			vi.spyOn(project, 'writeFile').mockImplementation(async (path, bytes) => {
				if (path !== draft) return writeFile(path, bytes)
				await writeFile(path, bytes)
				if (failure === 'staged digest')
					project.database
						.prepare(
							'UPDATE production_checkpoint_file SET content = ? WHERE path = ?',
						)
						.run(Buffer.from('corrupt staged draft'), draft)
				reached = true
				queue.dispose()
				project.close()
				throw new Error('simulated process exit')
			})
		} else {
			vi.spyOn(project, 'removeFile').mockImplementation(async (path) => {
				if (path !== ledgerFile.path) return removeFile(path)
				await removeFile(path)
				if (failure === 'staged digest')
					project.database
						.prepare(
							'UPDATE production_checkpoint_file SET content = ? WHERE path = ?',
						)
						.run(Buffer.from('corrupt staged draft'), draft)
				reached = true
				queue.dispose()
				project.close()
				throw new Error('simulated process exit')
			})
		}
		queue.start(workId, [chapterId])
		queue.confirmVisual(workId)
		await queue.idle()
		expect(reached).toBe(true)

		const owner = createProduction(
			directory,
			config,
			undefined,
			() => {},
			() => {},
		)
		try {
			await owner.remember(workId, projectDir)
			await owner.getQueue()
		} finally {
			await owner.close()
		}

		project = await Project.open(projectDir)
		try {
			expect(
				project.database
					.prepare("SELECT phase FROM task WHERE kind = 'chapter'")
					.get()?.phase,
			).toBe(resumesAt)
			if (failure) {
				expect(await project.read(ledgerFile)).toEqual(draftLedger)
			} else {
				await expect(project.readFile(ledgerFile.path)).rejects.toMatchObject({
					code: 'ENOENT',
				})
			}
		} finally {
			if (project.database.isOpen) project.close()
		}
	},
)

test('preserves valid draft ledger when review makes no script changes and ledger update degrades', async () => {
	const { projectDir, workId } = await fixture()
	const project = await Project.open(projectDir)
	try {
		const work = await project.read(projectFiles.work('v0001', workId))
		const chapterId = work.chapterIds[0]
		const draft = `source/production/${chapterId}/draft.nvs`
		const ledgerFile = projectFiles.ledger(chapterId)
		// Match formatScript() output (with trailing newline) so an unchanged review
		// produces the exact same script text.
		const scene =
			'scene 纸船\nsource p0001-p0001\n\n: 暮色中，一只纸船从桥下漂过。\n'
		const draftLedger = {
			formatVersion: 1 as const,
			chapterId,
			stage: {
				present: [
					{ character: 'lin', costume: 'casual', expression: 'neutral' },
				],
			},
			narrative: {
				facts: [
					{
						characterId: 'lin',
						chapterId,
						fact: '林在初稿末尾仍留在桥上。',
					},
				],
				injuries: [],
				openThreads: [],
			},
		}
		const config = createConfigStore(directory, createTestCipher(), true)
		await config.update(configuration)
		const models = await productionModels(config)
		const baseFlow = writerFlow({
			scenes: [{ title: '纸船', from: 'p0001', to: 'p0001', nvs: scene }],
		})
		let ledgerDegraded = false
		const fetch: typeof globalThis.fetch = async (input, init) => {
			const request = new Request(input, init)
			const body = await request.arrayBuffer()
			const parsed = JSON.parse(new TextDecoder().decode(body)) as {
				tools?: { function?: { name?: string } }[]
			}
			if (
				(parsed.tools ?? []).some(
					(tool) => tool.function?.name === 'submit_ledger',
				)
			) {
				ledgerDegraded = true
				return Response.json(
					{ error: { message: 'ledger degraded' } },
					{ status: 400 },
				)
			}
			return baseFlow(
				new Request(request.url, {
					method: request.method,
					headers: request.headers,
					body,
				}),
			)
		}
		project.tasks.registerWork({ workId, title: work.title })
		await project.writeFile(draft, scene)
		await project.write(ledgerFile, draftLedger)

		const { worker } = chapterWorker(project, 'v0001', work, models, { fetch })
		await worker.review({
			workId,
			chapterId,
			link: 'none',
			signal: new AbortController().signal,
		})
		expect(ledgerDegraded).toBe(true)
		expect(await project.read(ledgerFile)).toEqual(draftLedger)
	} finally {
		if (project.database.isOpen) project.close()
	}
})

test('rebuilds the previous chapter ledger from an edited published script before writing the next chapter', async () => {
	const { projectDir, workId } = await fixture()
	using project = await Project.open(projectDir)
	const work = await project.read(projectFiles.work('v0001', workId))
	const [chapter1, chapter2] = work.chapterIds
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)
	const models = await productionModels(config)
	await project.write(projectFiles.character({ level: 'series' }, 'lin'), {
		formatVersion,
		entries: [
			{
				id: 'lin',
				name: '林',
				aliases: [],
				status: 'confirmed',
				identity: '主角',
			},
		],
	})
	await project.write(projectFiles.assetRegistry({ level: 'series' }), {
		formatVersion,
		entries: [
			{
				id: 'lin/casual/neutral',
				type: 'character',
				path: 'assets/characters/lin/casual/neutral.png',
				status: 'drawn',
				aliases: [],
			},
			{
				id: 'bridge/dusk',
				type: 'location',
				path: 'assets/locations/bridge/dusk.png',
				status: 'drawn',
				aliases: [],
			},
		],
	})

	const chapter1Scene = [
		'scene 纸船',
		'source p0001-p0001',
		'',
		'@show lin/casual/neutral center',
		': 暮色中，一只纸船从桥下漂过。',
	].join('\n')
	const chapter2Scene =
		'scene 灯火\nsource p0001-p0001\n\n: 桥边的灯亮了，纸船继续向前漂。'
	const preEditFact = '纸船在暮色中继续漂流。'
	const postEditFact = '纸船沉入了河底。'
	const ch1Flow = writerFlow({
		scenes: [{ title: '纸船', from: 'p0001', to: 'p0001', nvs: chapter1Scene }],
		ledger: {
			facts: [{ characterId: 'lin', chapterId: chapter1, fact: preEditFact }],
			injuries: [],
			openThreads: [],
		},
	})
	const ch2Flow = writerFlow({
		scenes: [{ title: '灯火', from: 'p0001', to: 'p0001', nvs: chapter2Scene }],
	})
	const ledgerPrompts: string[] = []
	const chapter2Prompts: string[] = []
	let activeChapter = chapter1
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init)
		const body = await request.arrayBuffer()
		const text = new TextDecoder().decode(body)
		const parsed = JSON.parse(text) as {
			tools?: { function?: { name?: string } }[]
		}
		const tools = (parsed.tools ?? []).map((tool) => tool.function?.name ?? '')
		// The art director's staging runs are chapter-level: they arrive in
		// either phase, so answer them before the chapter-specific flows. The
		// directive inserts a real action line into the published script, so
		// the staged scene files differ from the pre-staging draft — the
		// ledger digest must still match for an unedited chapter.
		if (tools.includes('submit_staging')) {
			const lineId = text.match(/漂过。 #([0-9a-f]{4})/)?.[1]
			return kernelSse('submit_staging', {
				directives: lineId
					? [
							{
								afterLineId: '',
								op: 'bg',
								args: { asset: 'bridge/dusk' },
							},
							{
								afterLineId: lineId,
								op: 'face',
								args: { asset: 'lin/casual/neutral' },
							},
						]
					: [],
				newAssets: [],
				merges: {},
			})
		}
		const forward = (flow: typeof ch1Flow) =>
			flow(
				new Request(request.url, {
					method: request.method,
					headers: request.headers,
					body,
				}),
			)
		if (activeChapter === chapter2) {
			if (tools.includes('submit_ledger')) {
				// The rebuild runs over chapter 1's script; chapter 2's own close
				// at the end of its write step is not a rebuild.
				if (text.includes(`Chapter ${chapter1} adaptation script`))
					ledgerPrompts.push(text)
				return kernelSse('submit_ledger', {
					facts: [
						{ characterId: 'lin', chapterId: chapter1, fact: postEditFact },
					],
					injuries: [],
					openThreads: [],
				})
			}
			if (tools.includes('submit_plan') || tools.includes('submit_scene'))
				chapter2Prompts.push(text)
			return forward(ch2Flow)
		}
		return forward(ch1Flow)
	}

	project.tasks.registerWork({ workId, title: work.title })
	const { worker } = chapterWorker(project, 'v0001', work, models, { fetch })
	const queue = new ChapterScheduler(project.database, worker)
	try {
		queue.start(workId, [chapter1])
		queue.confirmVisual(workId)
		await queue.idle()
		expect(queue.snapshot(workId).chapters[0]).toMatchObject({
			status: 'published',
		})
	} finally {
		queue.dispose()
	}

	// Publication wrote the ledger through the stage step; the digest pins
	// the published script — staging directives and all.
	const publishedLedger = await project.read(projectFiles.ledger(chapter1))
	expect(publishedLedger.scriptDigest).toMatch(/^[0-9a-f]{64}$/)
	expect(publishedLedger.narrative.facts[0]?.fact).toBe(preEditFact)
	const sceneTexts = await Promise.all(
		(
			await project.read(
				projectFiles.chapter({
					volumeId: 'v0001',
					workId,
					chapterId: chapter1,
				}),
			)
		).sceneIds.map((sceneId) =>
			project
				.readFile(
					projectFiles.scene(
						{ volumeId: 'v0001', workId, chapterId: chapter1 },
						sceneId,
					),
				)
				.then((content) => content.toString('utf8')),
		),
	)
	// Non-empty staging landed in the published scene file: the digest this
	// test exercises is not the pre-staging script.
	expect(sceneTexts[0]).toContain('@bg bridge/dusk')
	expect(sceneTexts[0]).toContain('@face lin/casual/neutral')

	// An unedited chapter must not rebuild: the next input assembly makes
	// zero ledger model calls.
	activeChapter = chapter2
	await worker.write({
		workId,
		chapterId: chapter2,
		link: 'previous',
		signal: new AbortController().signal,
	})
	expect(ledgerPrompts).toEqual([])
	expect(chapter2Prompts.some((prompt) => prompt.includes(preEditFact))).toBe(
		true,
	)

	// The edit ends differently: the paper boat sinks instead of drifting on.
	// The editor writes the scene file and its history, never the ledger.
	chapter2Prompts.length = 0
	const editor = new ProjectEditor(project, 'v0001', workId)
	const opened = await editor.open({ workId, chapterId: chapter1 })
	const scene = opened.chapter.scenes[0]
	const line = scene.nvs
		.split('\n')
		.find((raw) => raw.includes('纸船从桥下漂过'))
	const lineId = line?.match(/#([0-9a-f]{4})\s*$/)?.[1]
	expect(lineId).toBeTruthy()
	if (!line || !lineId) throw new Error('edited line missing')
	await editor.editLine({
		workId,
		chapterId: chapter1,
		editorId: opened.editorId,
		sceneId: scene.sceneId,
		expectedRevision: opened.chapter.revision,
		edit: {
			kind: 'text',
			lineId,
			previous: line.trim(),
			next: line.trim().replace('纸船从桥下漂过。', '纸船沉入了河底。'),
		},
	})
	expect((await project.read(projectFiles.ledger(chapter1))).scriptDigest).toBe(
		publishedLedger.scriptDigest,
	)

	// Chapter 2 reads the hand-off: the digest no longer matches, so the
	// ledger is rebuilt from the edited script and the writer sees the new
	// ending — never the pre-edit fact.
	await worker.write({
		workId,
		chapterId: chapter2,
		link: 'previous',
		signal: new AbortController().signal,
	})
	expect(ledgerPrompts.length).toBe(1)
	expect(ledgerPrompts[0]).toContain('纸船沉入了河底。')
	const rebuilt = await project.read(projectFiles.ledger(chapter1))
	expect(rebuilt.scriptDigest).not.toBe(publishedLedger.scriptDigest)
	expect(rebuilt.narrative.facts[0]?.fact).toBe(postEditFact)
	expect(chapter2Prompts.length).toBeGreaterThan(0)
	expect(chapter2Prompts.some((prompt) => prompt.includes(postEditFact))).toBe(
		true,
	)
	expect(chapter2Prompts.every((prompt) => !prompt.includes(preEditFact))).toBe(
		true,
	)

	// The rebuilt ledger now matches the script: an unedited chapter must not
	// rebuild again.
	chapter2Prompts.length = 0
	ledgerPrompts.length = 0
	await worker.write({
		workId,
		chapterId: chapter2,
		link: 'previous',
		signal: new AbortController().signal,
	})
	expect(ledgerPrompts).toEqual([])
})

test('a degraded ledger rebuild fails the chapter task with the reason instead of writing without continuity', async () => {
	const { projectDir, workId } = await fixture()
	using project = await Project.open(projectDir)
	const work = await project.read(projectFiles.work('v0001', workId))
	const [chapter1, chapter2] = work.chapterIds
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)
	const models = await productionModels(config)
	await project.write(projectFiles.character({ level: 'series' }, 'lin'), {
		formatVersion,
		entries: [
			{
				id: 'lin',
				name: '林',
				aliases: [],
				status: 'confirmed',
				identity: '主角',
			},
		],
	})
	await project.write(projectFiles.assetRegistry({ level: 'series' }), {
		formatVersion,
		entries: [
			{
				id: 'lin/casual/neutral',
				type: 'character',
				path: 'assets/characters/lin/casual/neutral.png',
				status: 'drawn',
				aliases: [],
			},
		],
	})

	const chapter1Scene = [
		'scene 纸船',
		'source p0001-p0001',
		'',
		'@show lin/casual/neutral center',
		': 暮色中，一只纸船从桥下漂过。',
	].join('\n')
	const preEditFact = '纸船在暮色中继续漂流。'
	const ch1Flow = writerFlow({
		scenes: [{ title: '纸船', from: 'p0001', to: 'p0001', nvs: chapter1Scene }],
		ledger: {
			facts: [{ characterId: 'lin', chapterId: chapter1, fact: preEditFact }],
			injuries: [],
			openThreads: [],
		},
	})
	const ch2Flow = writerFlow({
		scenes: [
			{
				title: '灯火',
				from: 'p0001',
				to: 'p0001',
				nvs: 'scene 灯火\nsource p0001-p0001\n\n: 桥边的灯亮了。',
			},
		],
	})
	let activeChapter = chapter1
	let rebuildAttempts = 0
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init)
		const body = await request.arrayBuffer()
		const text = new TextDecoder().decode(body)
		const parsed = JSON.parse(text) as {
			tools?: { function?: { name?: string } }[]
		}
		const tools = (parsed.tools ?? []).map((tool) => tool.function?.name ?? '')
		if (tools.includes('submit_staging'))
			return kernelSse('submit_staging', {
				directives: [],
				newAssets: [],
				merges: {},
			})
		const forward = (flow: typeof ch1Flow) =>
			flow(
				new Request(request.url, {
					method: request.method,
					headers: request.headers,
					body,
				}),
			)
		if (activeChapter === chapter2) {
			if (tools.includes('submit_ledger')) {
				rebuildAttempts += 1
				return Response.json(
					{ error: { message: 'ledger rebuild unavailable' } },
					{ status: 400 },
				)
			}
			return forward(ch2Flow)
		}
		return forward(ch1Flow)
	}

	project.tasks.registerWork({ workId, title: work.title })
	const { worker } = chapterWorker(project, 'v0001', work, models, { fetch })
	const queue = new ChapterScheduler(project.database, worker)
	let publishedLedger: ContinuityLedger | undefined
	try {
		queue.start(workId, [chapter1, chapter2])
		queue.confirmVisual(workId)
		await queue.idle()
		expect(queue.snapshot(workId).chapters[0]).toMatchObject({
			status: 'published',
		})
		// The work pauses for first-chapter confirmation before chapter 2
		// starts; the edit lands in that window below.
		expect(queue.snapshot(workId).status).toBe('confirm')

		publishedLedger = await project.read(projectFiles.ledger(chapter1))

		const editor = new ProjectEditor(project, 'v0001', workId)
		const opened = await editor.open({ workId, chapterId: chapter1 })
		const scene = opened.chapter.scenes[0]
		const line = scene.nvs
			.split('\n')
			.find((raw) => raw.includes('纸船从桥下漂过'))
		const lineId = line?.match(/#([0-9a-f]{4})\s*$/)?.[1]
		if (!line || !lineId) throw new Error('edited line missing')
		await editor.editLine({
			workId,
			chapterId: chapter1,
			editorId: opened.editorId,
			sceneId: scene.sceneId,
			expectedRevision: opened.chapter.revision,
			edit: {
				kind: 'text',
				lineId,
				previous: line.trim(),
				next: line.trim().replace('纸船从桥下漂过。', '纸船沉入了河底。'),
			},
		})

		activeChapter = chapter2
		queue.continue(workId)
		await queue.idle()
		const chapter2Row = queue
			.snapshot(workId)
			.chapters.find((chapter) => chapter.chapterId === chapter2)
		// The task failed through the shared failure path: the reason the
		// rebuild degraded is the detail the creator sees, not a silent skip.
		expect(chapter2Row?.status).not.toBe('published')
		expect(chapter2Row?.issue?.detail).toContain('ledger rebuild unavailable')
	} finally {
		queue.dispose()
	}
	expect(rebuildAttempts).toBeGreaterThan(0)
	// The stale ledger file is untouched and no draft of chapter 2 exists:
	// nothing was written from missing continuity.
	expect(await project.read(projectFiles.ledger(chapter1))).toEqual(
		publishedLedger,
	)
	await expect(
		project.readFile(`source/production/${chapter2}/draft.nvs`),
	).rejects.toMatchObject({ code: 'ENOENT' })
})

test('an unrecoverable project surfaces as an unavailable queue entry with its reason while other works restore', async () => {
	const healthy = await fixture()
	const broken = await fixture(original, 'Broken boat')
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)
	for (const { projectDir, workId } of [healthy, broken]) {
		using project = await Project.open(projectDir)
		project.tasks.registerWork({ workId, title: 'Paper boat' })
		const worker = new ScriptedWorker()
		const queue = new ChapterScheduler(project.database, worker)
		try {
			queue.start(workId, ['ch0001'])
			queue.confirmVisual(workId)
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
				throw new Error('Startup recovery must not call providers')
			},
		},
		() => {},
		() => {},
	)
	try {
		await production.remember(healthy.workId, healthy.projectDir)
		await production.remember(broken.workId, broken.projectDir)
		// Break the second project after binding it: the series document no
		// longer parses, so Project.open rejects during startup recovery.
		await writeFile(
			join(broken.projectDir, projectFiles.series.path),
			'{ not json',
		)
		const errors: unknown[][] = []
		const consoleError = vi
			.spyOn(console, 'error')
			.mockImplementation((...args: unknown[]) => {
				errors.push(args)
			})
		let queue: ProductionQueue
		try {
			queue = await production.getQueue()
		} finally {
			consoleError.mockRestore()
		}
		const unavailable = queue.inactive.find(
			(entry) => entry.status === 'unavailable',
		)
		expect(unavailable).toMatchObject({
			bindingKey: broken.workId,
			reason: 'unreadable',
		})
		expect(
			unavailable && 'detail' in unavailable ? unavailable.detail : '',
		).toBeTruthy()
		expect(
			errors.some(
				(args) =>
					typeof args[0] === 'string' && args[0].includes(broken.workId),
			),
		).toBe(true)
		// The healthy work restores normally alongside the failure.
		expect(
			queue.inactive.some(
				(entry) =>
					entry.status !== 'unavailable' &&
					entry.link.workId === healthy.workId,
			),
		).toBe(true)
	} finally {
		await production.close()
	}
})

test('a non-UUID binding whose project is missing surfaces as a schema-valid unavailable queue entry', async () => {
	const healthy = await fixture()
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)
	{
		using project = await Project.open(healthy.projectDir)
		project.tasks.registerWork({ workId: healthy.workId, title: 'Paper boat' })
		const worker = new ScriptedWorker()
		const queue = new ChapterScheduler(project.database, worker)
		try {
			queue.start(healthy.workId, ['ch0001'])
			queue.confirmVisual(healthy.workId)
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
				throw new Error('Startup recovery must not call providers')
			},
		},
		() => {},
		() => {},
	)
	try {
		await production.remember(healthy.workId, healthy.projectDir)
		// The binding file name is not a work id: bindings written by older
		// versions or by hand can carry any file name, and this one points at a
		// project directory that no longer exists.
		await mkdir(join(directory, 'projects'), { recursive: true })
		await writeFile(
			join(directory, 'projects', 'missing'),
			join(directory, 'does-not-exist'),
		)
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
		let queue: ProductionQueue
		try {
			queue = await production.getQueue()
		} finally {
			consoleError.mockRestore()
		}
		// The command output must pass the same output validation the command
		// registry applies before returning a result to callers.
		const output = compile(commands['production.getQueue'].output)
		expect(output.validate(queue).ok).toBe(true)
		const unavailable = queue.inactive.find(
			(entry) => entry.status === 'unavailable',
		)
		expect(unavailable).toMatchObject({
			bindingKey: 'missing',
			projectDir: join(directory, 'does-not-exist'),
			reason: 'unreadable',
		})
		expect(
			unavailable && 'detail' in unavailable ? unavailable.detail : '',
		).toBeTruthy()
		// The healthy work restores normally alongside the failure.
		expect(
			queue.inactive.some(
				(entry) =>
					entry.status !== 'unavailable' &&
					entry.link.workId === healthy.workId,
			),
		).toBe(true)
	} finally {
		await production.close()
	}
})

test('an error without a message still yields a non-empty failure detail', () => {
	expect(failureDetail(new Error())).toBe('Error')
	expect(failureDetail(new TypeError())).toBe('TypeError')
	expect(failureDetail(new Error('readable cause'))).toBe('readable cause')
	expect(failureDetail('plain failure')).toBe('plain failure')
	const nameless = new Error()
	nameless.name = ''
	expect(String(nameless)).toBe('')
	expect(failureDetail(nameless)).toBe('未知错误')
	expect(failureDetail('')).toBe('未知错误')
})

test('production.get does not start preparation, and stop aborts it as a persisted user stop', async () => {
	const { projectDir, workId } = await fixture(
		['第一章 纸船', '暮色中，一只纸船从桥下漂过。', ''].join('\n'),
	)
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)
	const previewStarted = Promise.withResolvers<void>()
	const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
		const request = new Request(input, init)
		const body = await request.json()
		if (isPreviewSegmentRequest(body)) {
			previewStarted.resolve()
			const aborted = Promise.withResolvers<never>()
			if (request.signal.aborted)
				aborted.reject(new DOMException('Aborted', 'AbortError'))
			else
				request.signal.addEventListener(
					'abort',
					() => aborted.reject(new DOMException('Aborted', 'AbortError')),
					{ once: true },
				)
			return aborted.promise
		}
		throw new Error('Only the first preview request should be in flight')
	})
	const production = createProduction(
		directory,
		config,
		{ fetch },
		() => {},
		() => {},
	)
	try {
		await production.remember(workId, projectDir)
		const session = await production.get(workId)
		expect(session.snapshot().preparation).toBeUndefined()
		expect(fetch).not.toHaveBeenCalled()
		await session.start()
		await expect.poll(() => fetch.mock.calls.length).toBe(1)
		await previewStarted.promise
		const stopped = await session.stop()
		expect(stopped).toMatchObject({
			workId,
			mode: 'immediate',
			preparationStopped: true,
		})
		expect(session.snapshot().preparation).toMatchObject({
			status: 'stopped',
			stopReason: 'user',
		})
		expect(
			session.project.database
				.prepare(
					'SELECT status, stop_reason AS stopReason FROM preparation_state WHERE work_id = ?',
				)
				.get(workId),
		).toMatchObject({ status: 'stopped', stopReason: 'user' })
	} finally {
		await production.close()
	}
})

test('restart after a crash mid-preparation recovers stopped crashed and waits for continue', async () => {
	const { projectDir, workId } = await fixture(
		['第一章 纸船', '暮色中，一只纸船从桥下漂过。', ''].join('\n'),
	)
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)
	const previewStarted = Promise.withResolvers<void>()
	const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
		const request = new Request(input, init)
		const body = await request.json()
		if (isPreviewSegmentRequest(body)) {
			previewStarted.resolve()
			const aborted = Promise.withResolvers<never>()
			if (request.signal.aborted)
				aborted.reject(new DOMException('Aborted', 'AbortError'))
			else
				request.signal.addEventListener(
					'abort',
					() => aborted.reject(new DOMException('Aborted', 'AbortError')),
					{ once: true },
				)
			return aborted.promise
		}
		throw new Error('Crash recovery must not start new provider calls')
	})
	const crashed = createProduction(
		directory,
		config,
		{ fetch },
		() => {},
		() => {},
	)
	await crashed.remember(workId, projectDir)
	const crashedSession = await crashed.get(workId)
	await crashedSession.start()
	await expect.poll(() => fetch.mock.calls.length).toBe(1)
	await previewStarted.promise
	expect(
		crashedSession.project.database
			.prepare('SELECT status FROM preparation_state WHERE work_id = ?')
			.get(workId),
	).toMatchObject({ status: 'running' })
	// Deliberately do not close `crashed`: the process disappearing mid-call is
	// the crash being simulated, so its running row survives untouched.
	const restarted = createProduction(
		directory,
		config,
		{ fetch },
		() => {},
		() => {},
	)
	try {
		await restarted.remember(workId, projectDir)
		const session = await restarted.get(workId)
		expect(session.snapshot().preparation).toMatchObject({
			status: 'stopped',
			stopReason: 'crashed',
		})
		expect(
			session.project.database
				.prepare(
					'SELECT status, stop_reason AS stopReason FROM preparation_state WHERE work_id = ?',
				)
				.get(workId),
		).toMatchObject({ status: 'stopped', stopReason: 'crashed' })
		await restarted.getQueue()
		expect(fetch).toHaveBeenCalledTimes(1)
		await session.continue()
		await expect.poll(() => fetch.mock.calls.length).toBe(2)
	} finally {
		await restarted.close()
	}
})

test('a volume blocked by its crashed predecessor carries the owner work id', async () => {
	const { projectDir, workId } = await fixture()
	const secondWorkId = '7a49d711-b6f5-442f-8234-58b43df92da0'
	{
		using project = await Project.open(projectDir)
		const series = await project.read(projectFiles.series)
		const firstVolume = await project.read(projectFiles.volume('v0001'))
		const firstWork = await project.read(projectFiles.work('v0001', workId))
		await project.write(projectFiles.series, {
			...series,
			volumeIds: [...series.volumeIds, 'v0002'],
		})
		await project.write(projectFiles.volume('v0002'), {
			...firstVolume,
			volumeId: 'v0002',
			title: 'Second volume',
			workIds: [secondWorkId],
		})
		await project.write(projectFiles.work('v0002', secondWorkId), {
			...firstWork,
			workId: secondWorkId,
			title: 'Second volume work',
		})
		for (const chapterId of firstWork.chapterIds)
			await project.write(
				projectFiles.chapter({
					volumeId: 'v0002',
					workId: secondWorkId,
					chapterId,
				}),
				await project.read(
					projectFiles.chapter({ volumeId: 'v0001', workId, chapterId }),
				),
			)
		project.tasks.registerWork({ workId, title: firstWork.title })
		project.database
			.prepare(
				"UPDATE work SET status = 'paused', pause_reason = 'crashed' WHERE work_id = ?",
			)
			.run(workId)
	}
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)
	const fetch = vi.fn<typeof globalThis.fetch>(async () => {
		throw new Error('A blocked preparation must not call providers')
	})
	const production = createProduction(
		directory,
		config,
		{ fetch },
		() => {},
		() => {},
	)
	try {
		await production.remember(secondWorkId, projectDir)
		const session = await production.get(secondWorkId)
		await session.start()
		await expect
			.poll(() => session.snapshot().preparation, { timeout: 10_000 })
			.toMatchObject({
				status: 'blocked',
				blocked: {
					kind: 'earlier-volume',
					workId,
					volumeId: 'v0001',
				},
			})
		expect(fetch).not.toHaveBeenCalled()
		expect(
			session.project.database
				.prepare(
					'SELECT status, blocked_kind AS kind, blocked_work_id AS owner, blocked_volume_id AS volume FROM preparation_state WHERE work_id = ?',
				)
				.get(secondWorkId),
		).toMatchObject({
			status: 'blocked',
			kind: 'earlier-volume',
			owner: workId,
			volume: 'v0001',
		})
	} finally {
		await production.close()
	}
})

test('graceful close during preparation does not persist a misleading failure', async () => {
	const { projectDir, workId } = await fixture(
		['第一章 纸船', '暮色中，一只纸船从桥下漂过。', ''].join('\n'),
	)
	const config = createConfigStore(directory, createTestCipher(), true)
	await config.update(configuration)
	const previewStarted = Promise.withResolvers<void>()
	const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
		const request = new Request(input, init)
		const body = await request.json()
		if (isPreviewSegmentRequest(body)) {
			previewStarted.resolve()
			const aborted = Promise.withResolvers<never>()
			if (request.signal.aborted)
				aborted.reject(new DOMException('Aborted', 'AbortError'))
			else
				request.signal.addEventListener(
					'abort',
					() => aborted.reject(new DOMException('Aborted', 'AbortError')),
					{ once: true },
				)
			return aborted.promise
		}
		throw new Error('Only preparation preview should be in flight')
	})
	const production = createProduction(
		directory,
		config,
		{ fetch },
		() => {},
		() => {},
	)
	await production.remember(workId, projectDir)
	const session = await production.get(workId)
	await session.start()
	await previewStarted.promise
	await production.close()
	{
		using project = await Project.open(projectDir)
		expect(
			project.database
				.prepare('SELECT status FROM preparation_state WHERE work_id = ?')
				.get(workId),
		).toMatchObject({ status: 'running' })
	}
	const restarted = createProduction(
		directory,
		config,
		{ fetch },
		() => {},
		() => {},
	)
	try {
		await restarted.remember(workId, projectDir)
		const recovered = await restarted.get(workId)
		expect(recovered.snapshot().preparation).toMatchObject({
			status: 'stopped',
			stopReason: 'crashed',
		})
	} finally {
		await restarted.close()
	}
})
