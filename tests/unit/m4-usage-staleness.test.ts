import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	defaultWorkSettings,
	formatVersion,
	projectFiles,
} from '@novelive/format/model'
import sharp from 'sharp'
import { expect, test, vi } from 'vitest'
import {
	applyBibleProposal,
	bibleRevision,
	getBible,
} from '../../packages/creator/src/bible/editing'
import { propagateStaleness } from '../../packages/creator/src/bible/staleness'
import { ChatStore } from '../../packages/creator/src/chat/store'
import { createConfigStore } from '../../packages/creator/src/config'
import { testTextConnection } from '../../packages/creator/src/models/text'
import * as artModels from '../../packages/creator/src/pipeline/art/models'
import { createArtContext } from '../../packages/creator/src/pipeline/art/production'
import { drawCostumeBatch } from '../../packages/creator/src/pipeline/art/visual-workbench'
import { Project } from '../../packages/creator/src/project'
import {
	chapterWorker,
	productionModels,
} from '../../packages/creator/src/project/production-worker'
import { readBible } from '../../packages/creator/src/synthesis/patch'
import {
	listUsage,
	recordImageUsage,
	withUsage,
} from '../../packages/creator/src/usage'
import { approvalNotice } from '../../packages/ui/src/pages/bible/approval-notice'
import { bible } from '../fixtures/cassettes/m1b-art/fixture'
import { configuration } from '../fixtures/cassettes/m1b-gate/fixture'
import { kernelSse } from '../fixtures/kernel-sse'
import { createTestCipher } from '../fixtures/test-cipher'

const workId = '00000000-0000-0000-0000-000000000001'

async function fixture(
	run: (project: Project, profile: string) => Promise<void>,
) {
	const root = await mkdtemp(join(tmpdir(), 'm4-usage-unit-'))
	try {
		using project = await Project.create(join(root, 'project'), {
			formatVersion,
			seriesId: 'usage',
			title: 'Usage',
			volumeIds: ['v1'],
		})
		await project.write(projectFiles.volume('v1'), {
			formatVersion,
			volumeId: 'v1',
			title: 'Volume',
			workIds: [workId],
		})
		await project.write(projectFiles.work('v1', workId), {
			formatVersion,
			workId,
			title: 'Work',
			chapterIds: [],
			version: 0,
			minReaderVersion: 1,
			appVersion: '0.1.0',
			language: 'en',
			settings: defaultWorkSettings(),
		})
		project.tasks.registerWork({ workId, title: 'Work' })
		const profile = join(root, 'profile')
		await mkdir(join(profile, 'projects'), { recursive: true })
		await writeFile(join(profile, 'projects', workId), project.root)
		await run(project, profile)
	} finally {
		await rm(root, { recursive: true, force: true })
	}
}

test.each(['appearance', 'costume'] as const)(
	'real visual confirmation without drawing tasks projects portraits stale after a %s edit',
	async (change) => {
		await fixture(async (project, profile) => {
			const before = await readBible(project)
			before.character = [
				{
					id: 'ada',
					name: 'Ada',
					aliases: [],
					status: 'confirmed',
					appearance: { description: 'Black hair' },
					costumes: [{ id: 'uniform', description: 'Uniform' }],
				},
			]
			const config = createConfigStore(profile, createTestCipher(), true)
			await config.update(configuration)
			const network = vi.fn(async () => {
				throw new Error('Network forbidden')
			})
			const { art } = chapterWorker(
				project,
				'v1',
				await project.read(projectFiles.work('v1', workId)),
				await productionModels(config),
				{ mode: 'strict', fetch: network },
			)
			const service = art()
			await project.writeFile(
				'source/candidate.png',
				await sharp({
					create: { width: 4, height: 4, channels: 4, background: '#eeeeee' },
				})
					.png()
					.toBuffer(),
			)
			// candidate.png stands in for the drawn costume candidate file.
			// The workbench flow (visual-direction task 06) installs a finalized
			// costume candidate through the session's installCostumeCandidate →
			// adopt() path: the registry entry lands drawn without any scheduler
			// rows. That install path is pinned end-to-end by the visual-workbench
			// tests; what this test needs is exactly the post-install state — a
			// drawn costume base in the registry, zero task rows — so it is
			// written directly, the same way the CG staleness test below seeds
			// its registry.
			await project.write(projectFiles.assetRegistry({ level: 'series' }), {
				formatVersion,
				entries: [
					{
						id: 'ada/uniform/neutral',
						path: 'assets/characters/ada/uniform/neutral.webp',
						type: 'character',
						status: 'drawn',
						aliases: [],
					},
				],
			})
			await project.writeFile(
				'assets/characters/ada/uniform/neutral.webp',
				await project.readFile('source/candidate.png'),
			)
			expect((await service.registry()).entries).toEqual([
				expect.objectContaining({
					id: 'ada/uniform/neutral',
					type: 'character',
					status: 'drawn',
				}),
			])
			expect(project.database.prepare('SELECT * FROM asset').all()).toEqual([])
			expect(project.database.prepare('SELECT * FROM task').all()).toEqual([])
			const after = structuredClone(before)
			if (change === 'appearance')
				after.character[0].appearance = { description: 'Silver hair' }
			else {
				const costume = after.character[0].costumes?.[0]
				if (!costume) throw new Error('Missing fixture costume')
				costume.description = 'New uniform'
			}
			await propagateStaleness(project, before, after)
			expect((await listUsage(profile)).staleAssets).toEqual([
				{ workId, assetKey: 'ada/uniform/neutral' },
			])
			expect(network).not.toHaveBeenCalled()
		})
	},
)

test('a CG depicting a character goes stale with her appearance while an unrelated CG stays drawn', async () => {
	await fixture(async (project, profile) => {
		const before = await readBible(project)
		before.character = [
			{
				id: 'ada',
				name: 'Ada',
				aliases: [],
				status: 'confirmed',
				appearance: { description: 'Black hair' },
				costumes: [{ id: 'uniform', description: 'Uniform' }],
			},
		]
		const entry = (
			id: string,
			type: 'character' | 'cg',
			depicts?: { characters: string[] },
		) => ({
			id,
			type,
			path: `assets/${type === 'cg' ? 'cg' : 'characters'}/${id}.webp`,
			status: 'drawn' as const,
			aliases: [],
			...(depicts ? { depicts } : {}),
		})
		await project.write(projectFiles.assetRegistry({ level: 'series' }), {
			formatVersion,
			entries: [
				entry('ada/uniform/neutral', 'character'),
				// The director recorded this CG's cast when it was registered.
				entry('cg-window', 'cg', { characters: ['ada/uniform'] }),
				// Registered before depiction records existed: no dependencies, so
				// it can never go stale.
				entry('cg-legacy', 'cg'),
				// Depicts nobody from the bible edit below.
				entry('cg-garden', 'cg', { characters: ['bea/coat'] }),
			],
		})
		for (const [id, kind] of [
			['ada/uniform/neutral', 'base'],
			['cg-legacy', 'cg'],
			['cg-garden', 'cg'],
		] as const)
			project.database
				.prepare(
					"INSERT INTO asset(work_id, asset_key, kind, status) VALUES (?, ?, ?, 'drawn')",
				)
				.run(workId, id, kind)
		const after = structuredClone(before)
		after.character[0].appearance = { description: 'Silver hair' }
		await propagateStaleness(project, before, after)
		expect((await listUsage(profile)).staleAssets).toEqual([
			{ workId, assetKey: 'ada/uniform/neutral' },
			{ workId, assetKey: 'cg-window' },
		])
		project.database.exec("UPDATE asset SET status = 'drawn'")
		before.location = [
			{
				id: 'room',
				name: 'Room',
				status: 'confirmed',
				description: 'Old room',
			},
		]
		project.database
			.prepare(
				"INSERT INTO asset(work_id, asset_key, kind, status) VALUES (?, 'cg-room', 'cg', 'drawn')",
			)
			.run(workId)
		const registry = await project.read(
			projectFiles.assetRegistry({ level: 'series' }),
		)
		registry.entries.push({
			id: 'cg-room',
			type: 'cg',
			path: 'assets/cg/cg-room.webp',
			status: 'drawn',
			aliases: [],
			depicts: { characters: [], location: 'room' },
		})
		await project.write(
			projectFiles.assetRegistry({ level: 'series' }),
			registry,
		)
		const relocated = structuredClone(before)
		relocated.location[0].description = 'New room'
		await propagateStaleness(project, before, relocated)
		expect((await listUsage(profile)).staleAssets).toEqual([
			{ workId, assetKey: 'cg-room' },
		])
	})
})

test('a costume edit stales only the CGs pinned to that costume', async () => {
	await fixture(async (project, profile) => {
		const before = await readBible(project)
		before.character = [
			{
				id: 'ada',
				name: 'Ada',
				aliases: [],
				status: 'confirmed',
				appearance: { description: 'Black hair' },
				costumes: [
					{ id: 'uniform', description: 'Uniform' },
					{ id: 'coat', description: 'Coat' },
				],
			},
		]
		await project.write(projectFiles.assetRegistry({ level: 'series' }), {
			formatVersion,
			entries: [
				{
					id: 'cg-uniform',
					type: 'cg',
					path: 'assets/cg/cg-uniform.webp',
					status: 'drawn',
					aliases: [],
					depicts: { characters: ['ada/uniform'] },
				},
				{
					id: 'cg-coat',
					type: 'cg',
					path: 'assets/cg/cg-coat.webp',
					status: 'drawn',
					aliases: [],
					depicts: { characters: ['ada/coat'] },
				},
			],
		})
		for (const id of ['cg-uniform', 'cg-coat'])
			project.database
				.prepare(
					"INSERT INTO asset(work_id, asset_key, kind, status) VALUES (?, ?, 'cg', 'drawn')",
				)
				.run(workId, id)
		const after = structuredClone(before)
		const costume = after.character[0].costumes?.[0]
		if (!costume) throw new Error('Missing fixture costume')
		costume.description = 'New uniform'
		await propagateStaleness(project, before, after)
		expect((await listUsage(profile)).staleAssets).toEqual([
			{ workId, assetKey: 'cg-uniform' },
		])
	})
})

test('characters and locations with the same Bible id invalidate only their own asset family', async () => {
	await fixture(async (project, profile) => {
		const before = await readBible(project)
		before.character = [
			{
				id: 'shared',
				name: 'Ada',
				aliases: [],
				status: 'confirmed',
				appearance: { description: 'Black hair' },
			},
		]
		before.location = [
			{
				id: 'shared',
				name: 'Room',
				status: 'confirmed',
				description: 'Old room',
			},
		]
		await project.write(projectFiles.assetRegistry({ level: 'series' }), {
			formatVersion,
			entries: [
				{
					id: 'shared/uniform/neutral',
					type: 'character',
					path: 'assets/portrait.webp',
					status: 'drawn',
					aliases: [],
				},
				{
					id: 'shared/day',
					type: 'location',
					path: 'assets/room.webp',
					status: 'drawn',
					aliases: [],
				},
			],
		})
		for (const id of ['shared/uniform/neutral', 'shared/day'])
			project.database
				.prepare(
					"INSERT INTO asset(work_id, asset_key, kind, status) VALUES (?, ?, 'base', 'drawn')",
				)
				.run(workId, id)
		const appearance = structuredClone(before)
		appearance.character[0].appearance = { description: 'Silver hair' }
		await propagateStaleness(project, before, appearance)
		expect(
			(await listUsage(profile)).staleAssets.map((row) => row.assetKey),
		).toEqual(['shared/uniform/neutral'])
		project.database.exec("UPDATE asset SET status = 'drawn'")
		const location = structuredClone(before)
		location.location[0].description = 'New room'
		await propagateStaleness(project, before, location)
		expect(
			(await listUsage(profile)).staleAssets.map((row) => row.assetKey),
		).toEqual(['shared/day'])
	})
})

test('chapterWorker and its ArtProduction attribute asynchronous model usage without a caller usage scope', async () => {
	// Kernel era: director staging, painter slots and the visual audit all run
	// through the agent kernel; usage is recorded from the stream's own usage
	// accounting inside the `usagePhase` scopes the worker establishes. The
	// synthetic responder answers every kernel finish tool with usage-bearing
	// frames; the image renderer seam stays mocked so the draw records exactly
	// one image before stopping.
	const usageFrame = {
		prompt_tokens: 11,
		completion_tokens: 7,
		total_tokens: 18,
	}
	const synthetic: typeof globalThis.fetch = async (input, init) => {
		const body = (await new Request(input, init).json().catch(() => ({}))) as {
			tools?: { function: { name: string } }[]
		}
		const tools = (body.tools ?? []).map(({ function: spec }) => spec.name)
		const tool = tools.find((name) => name.startsWith('submit_'))
		const args =
			tool === 'submit_staging'
				? { directives: [], newAssets: [], merges: {} }
				: tool === 'submit_image_slots'
					? {
							subject: 'A classroom',
							pose: 'empty',
							camera: 'wide',
							lighting: 'daylight',
							mood: 'quiet',
						}
					: {
							identity: 1,
							anchors: 1,
							description: 1,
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
							failedChecks: [],
							feedback: '',
						}
		return kernelSse(tool ?? 'submit_visual_audit', args, usageFrame)
	}
	const painted = new Error('Stop after recording the returned image')
	vi.spyOn(artModels, 'imageRenderer').mockImplementation(
		(config) => async () => {
			await Promise.resolve()
			recordImageUsage(config.model, 1)
			throw painted
		},
	)
	try {
		await fixture(async (project, profile) => {
			const config = createConfigStore(profile, createTestCipher(), true)
			await config.update(configuration)
			const work = await project.read(projectFiles.work('v1', workId))
			await project.write(
				projectFiles.chapter({ volumeId: 'v1', workId, chapterId: 'c1' }),
				{
					formatVersion,
					chapterId: 'c1',
					title: 'Boat',
					sceneIds: [],
					paragraphIds: ['p0001'],
					cg: [],
				},
			)
			await project.writeFile(
				projectFiles.chapterText('c1'),
				'A paper boat drifts under the bridge.\n',
			)
			await project.writeFile(
				'source/production/c1/draft.nvs',
				'scene Boat\nsource p0001-p0001\n\n: A paper boat drifts under the bridge.\n',
			)
			const { worker } = chapterWorker(
				project,
				'v1',
				work,
				await productionModels(config),
				// Record into the throwaway fixture directory: strict mode (the
				// forced test environment) would otherwise refuse the synthetic
				// responder's first-ever requests as missing cassette entries.
				{
					mode: 'record',
					directory: join(profile, 'usage-cassette'),
					fetch: synthetic,
				},
			)
			await worker.stage({
				workId,
				chapterId: 'c1',
				link: 'none',
				signal: new AbortController().signal,
			})
			// candidates() 随确认点 1 废止删除（visual-direction 任务 06）：
			// 工作台时代的候选出图是 visual-workbench.ts 的 drawCostumeBatch，
			// 与 candidates 同一条 paint/usage 通道。session 的候选批次同样
			// 裹在 withUsage(..., 'draw', ...) 里（runCostumeBatches 经
			// preparation 的 usage 作用域）——usage 归属的钉法不变。
			const character = bible.characters.find(({ id }) => id === 'ada')
			const costume = character?.costumes?.find(({ id }) => id === 'uniform')
			if (!character || !costume) throw new Error('fixture bible missing ada')
			const models = await productionModels(config)
			await expect(
				withUsage(project, workId, 'draw', () =>
					drawCostumeBatch(
						createArtContext(project, {
							main: models.main,
							portrait: models.portrait,
							fast: models.fast,
							visual: models.visual,
							image: models.image,
							replay: {
								mode: 'record',
								directory: join(profile, 'usage-cassette'),
								fetch: synthetic,
							},
							readScope: { level: 'work', volumeId: 'v1', workId },
							scope: { level: 'work', volumeId: 'v1', workId },
						}),
						bible,
						character,
						costume,
					),
				),
			).resolves.toEqual({ candidates: [], failed: 3 })
			// 批次语义（task06-d 修订 2/3）：单候选爆炸不再炸掉整批——
			// 计进 failed 张数由快照透出重试入口；usage 归属的钉法不变，
			// 模型调用都发生在候选爆炸之前。
			const records = (await listUsage(profile)).records.map(
				({ usage: row }) => ({
					workId: row.link.workId,
					phase: row.phase,
					kind: row.kind,
				}),
			)
			expect(records).toEqual(
				expect.arrayContaining([
					{ workId, phase: 'stage', kind: 'text' },
					{ workId, phase: 'draw', kind: 'text' },
					{ workId, phase: 'draw', kind: 'image' },
				]),
			)
			// Every record carries the work attribution even though no caller
			// usage scope was ever opened — the kernel-era multi-turn runs and
			// concurrent candidates record one row per model call, so the exact
			// count is not the contract; attribution is.
			expect(records.length).toBeGreaterThanOrEqual(3)
			expect(new Set(records.map(({ workId: id }) => id))).toEqual(
				new Set([workId]),
			)
		})
	} finally {
		vi.restoreAllMocks()
		vi.unstubAllGlobals()
		vi.unstubAllEnvs()
	}
})

test('usage keeps readable history and distinguishes broken bindings from empty projects', async () => {
	await fixture(async (project, profile) => {
		expect(await listUsage(join(profile, 'empty'))).toEqual({
			records: [],
			staleAssets: [],
			unreadableProjects: [],
		})
		expect(await listUsage(profile)).toEqual({
			records: [],
			staleAssets: [],
			unreadableProjects: [],
		})
		project.database
			.prepare(
				"INSERT INTO usage(usage_id,work_id,at,slot,purpose,model,usage_input,usage_output,usage_cache_read,usage_cache_write) VALUES ('usage', ?, 1, 'main', 'write', 'fixture', 11, 7, 0, 0)",
			)
			.run(workId)
		const history = await listUsage(profile)
		await writeFile(join(profile, 'projects', 'duplicate'), project.root)
		await writeFile(
			join(profile, 'projects', 'moved'),
			join(profile, 'missing'),
		)
		await mkdir(join(profile, 'projects', 'invalid-binding'))
		const partial = await listUsage(profile)
		expect(partial.records).toEqual(history.records)
		expect(partial.records).toHaveLength(1)
		expect(partial.unreadableProjects).toEqual([
			{ projectId: 'invalid-binding', reason: 'unreadable' },
			{
				projectId: 'moved',
				reason: 'moved',
				directory: join(profile, 'missing'),
			},
		])
		// 带标题行的绑定（remember 的真实格式）不再被误报 moved：
		// 目录行参与解析，标题行只是标签。
		await writeFile(
			join(profile, 'projects', 'titled'),
			`${project.root}\n纸船`,
		)
		const titled = await listUsage(profile)
		expect(titled.records).toEqual(history.records)
		expect(
			titled.unreadableProjects.map(({ projectId }) => projectId),
		).not.toContain('titled')
		// 标题绑定指向的文件夹真的读不到时，标题随行进 unreadable 行。
		await writeFile(
			join(profile, 'projects', 'titled-moved'),
			`${join(profile, 'missing-titled')}\n纸船`,
		)
		const titledMoved = await listUsage(profile)
		expect(titledMoved.unreadableProjects).toContainEqual({
			projectId: 'titled-moved',
			reason: 'moved',
			title: '纸船',
			directory: join(profile, 'missing-titled'),
		})
	})
})

test('usage listing propagates project corruption instead of mislabeling it unreadable', async () => {
	await fixture(async (project, profile) => {
		// The binding resolves and the directory exists, but the project itself
		// is corrupt: series.json holds invalid JSON. That is not a filesystem
		// failure — mislabeling it 'unreadable' would hide real corruption.
		await writeFile(join(project.root, 'series.json'), '{')
		await writeFile(join(profile, 'projects', 'corrupt'), project.root)
		await expect(listUsage(profile)).rejects.toMatchObject({
			code: 'invalid_document',
		})
	})
})

test('image rendering requests one image and meters all returned images', async () => {
	await fixture(async (project) => {
		const model = 'offline-single-image'
		const first = Buffer.from('first image')
		const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
			const request = new Request(input, init)
			const pathname = new URL(request.url).pathname
			if (pathname === '/v1/images/edits') {
				expect((await request.formData()).get('n')).toBe('1')
			} else {
				expect(pathname).toBe('/v1/images/generations')
				expect(await request.json()).toMatchObject({ n: 1 })
			}
			return Response.json({
				data: [
					{ b64_json: first.toString('base64') },
					{ url: 'https://relay.invalid/unused-second-image.png' },
				],
			})
		})
		const render = artModels.imageRenderer(
			{
				...configuration.models.image,
				model,
				baseUrl: 'https://relay.invalid/v1',
				upscaleTier: 'anime',
			},
			{
				replay: {
					mode: 'replay',
					directory: join(project.root, 'offline'),
					fetch,
				},
			},
		)
		for (const refs of [[], [Buffer.from('reference')]]) {
			expect(
				await withUsage(project, workId, 'draw', () =>
					render('A sprite', refs, { width: 1024, height: 1536 }, true),
				),
			).toEqual({ bytes: first })
		}
		expect(fetch).toHaveBeenCalledTimes(2)
		expect(
			project.database
				.prepare('SELECT model, image_count FROM usage ORDER BY rowid')
				.all(),
		).toEqual([
			{ model, image_count: 2 },
			{ model, image_count: 2 },
		])
	})
})

test('text provider usage preserves resolved slots even when every slot uses the same model', async () => {
	vi.stubEnv('NL_REPLAY', 'strict')
	try {
		await fixture(async (project, profile) => {
			const store = createConfigStore(profile, createTestCipher(), true)
			const connection = configuration.models.fast
			await store.update({
				models: {
					fast: connection,
					main: { ...connection, inheritFast: false },
					writing: { ...connection, inheritFast: false },
					visual: { ...connection, inheritFast: false },
				},
			})
			const fetch = vi.fn<typeof globalThis.fetch>(async () => {
				const chunks = [
					{ choices: [{ index: 0, delta: { content: 'OK' } }] },
					{ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
					{ choices: [], usage: { prompt_tokens: 11, completion_tokens: 7 } },
				]
				return new Response(
					`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`,
					{ headers: { 'content-type': 'text/event-stream' } },
				)
			})
			for (const slot of ['fast', 'main', 'writing', 'visual'] as const) {
				const model = await store.resolveTextModel(slot)
				await withUsage(project, workId, 'write', () =>
					testTextConnection(model, { fetch }),
				)
			}
			expect(
				project.database
					.prepare(
						'SELECT slot, usage_input, usage_output FROM usage ORDER BY at, rowid',
					)
					.all(),
			).toEqual(
				['fast', 'main', 'writing', 'visual'].map((slot) => ({
					slot,
					usage_input: 11,
					usage_output: 7,
				})),
			)
			expect(fetch).toHaveBeenCalledTimes(4)
		})
	} finally {
		vi.unstubAllEnvs()
	}
})

test('approving a general character description marks the base sprite and expression stale and reports it', async () => {
	await fixture(async (project, profile) => {
		const character = {
			id: 'ada',
			name: 'Ada',
			aliases: [],
			status: 'confirmed' as const,
			description: 'A red fox.',
		}
		const file = projectFiles.character({ level: 'series' }, character.id)
		await project.write(file, { formatVersion, entries: [character] })
		const base = 'ada/default/neutral'
		const expression = 'ada/default/curious'
		const unrelated = 'bea/default/neutral'
		const insert = project.database.prepare(
			"INSERT INTO asset(work_id, asset_key, kind, base_key, status) VALUES (?, ?, ?, ?, 'drawn')",
		)
		insert.run(workId, base, 'base', null)
		insert.run(workId, expression, 'variant', base)
		insert.run(workId, unrelated, 'base', null)
		const updated = { ...character, description: 'A silver fox.' }
		const payload = {
			kind: 'bible',
			volumeId: 'v1',
			expectedRevision: bibleRevision(await readBible(project)),
			changes: [
				{
					kind: 'character',
					op: 'update',
					entry: { ...updated, status: 'candidate' },
				},
			],
		}
		project.database
			.prepare(
				'INSERT INTO proposal(proposal_id, work_id, kind, prompt, payload, created_at) VALUES (?, ?, ?, ?, ?, 0)',
			)
			.run(
				'edit',
				workId,
				payload.kind,
				'Edit',
				JSON.stringify({ chapterIds: [], payload }),
			)
		const { proposal } = new ChatStore(project.database, workId).proposal(
			'edit',
		)
		const before = await getBible(project, { workId, volumeId: 'v1' })
		await expect(applyBibleProposal(project, proposal)).resolves.toEqual({
			status: 'applied',
		})
		expect(approvalNotice(proposal, before)).toBe(
			'已接受候选；受影响的已有图片已标记过期。',
		)
		expect((await project.read(file)).entries).toEqual([updated])
		expect((await listUsage(profile)).staleAssets).toEqual([
			{ workId, assetKey: expression },
			{ workId, assetKey: base },
		])
	})
})

test.each(['style', 'glossary'] as const)(
	'%s proposal approval ignores malformed asset registries when nothing becomes stale',
	async (kind) => {
		await fixture(async (project) => {
			if (kind === 'style')
				await project.write(projectFiles.style({ level: 'series' }), {
					formatVersion,
					entries: [
						{ id: 'style', description: 'Original style', status: 'confirmed' },
					],
				})
			const registry = projectFiles.assetRegistry({ level: 'series' })
			await project.writeFile(registry.path, '{"invalid":"registry"}')
			await expect(project.read(registry)).rejects.toBeDefined()
			const base = {
				volumeId: 'v1',
				expectedRevision: bibleRevision(await readBible(project)),
			}
			const payload =
				kind === 'style'
					? {
							...base,
							kind: 'bible',
							changes: [
								{
									kind: 'style',
									op: 'update',
									entry: {
										id: 'style',
										description: 'Ink wash',
										status: 'candidate',
									},
								},
							],
						}
					: {
							...base,
							kind: 'glossary',
							changes: [
								{
									id: 'boat',
									original: 'boat',
									written: 'Boat',
									category: 'object',
									status: 'candidate',
								},
							],
						}
			project.database
				.prepare(
					'INSERT INTO proposal(proposal_id, work_id, kind, prompt, payload, created_at) VALUES (?, ?, ?, ?, ?, 0)',
				)
				.run(
					'edit',
					workId,
					payload.kind,
					'Edit',
					JSON.stringify({ chapterIds: [], payload }),
				)
			const proposal = new ChatStore(project.database, workId).proposal(
				'edit',
			).proposal
			const reads = vi.spyOn(project, 'read')
			try {
				await expect(applyBibleProposal(project, proposal)).resolves.toEqual({
					status: 'applied',
				})
				expect(
					reads.mock.calls.some(([file]) => file.path === registry.path),
				).toBe(false)
			} finally {
				reads.mockRestore()
			}
			const after = await readBible(project)
			if (kind === 'style')
				expect(after.style).toEqual([
					expect.objectContaining({
						description: 'Ink wash',
						status: 'confirmed',
					}),
				])
			else
				expect(after.glossary).toEqual([
					expect.objectContaining({
						original: 'boat',
						written: 'Boat',
						status: 'confirmed',
					}),
				])
			expect(
				project.database
					.prepare("SELECT * FROM asset WHERE status = 'stale'")
					.all(),
			).toEqual([])
		})
	},
)
