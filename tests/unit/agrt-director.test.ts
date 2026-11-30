import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type AssetRegistry, projectFiles } from '@novelive/format/model'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { AgentRunError } from '../../packages/creator/src/agent/index.js'
import { createConfigStore } from '../../packages/creator/src/config'
import { importTxtProject } from '../../packages/creator/src/import/wizard'
import { directChapterArt } from '../../packages/creator/src/pipeline/art/director'
import { Project } from '../../packages/creator/src/project'
import {
	chapterWorker,
	productionModels,
} from '../../packages/creator/src/project/production-worker'
import {
	bible,
	empty,
	main,
	projectSeed,
} from '../fixtures/cassettes/m1b-art/fixture'
import { configuration } from '../fixtures/cassettes/m1b-gate/fixture'
import { kernelRequestText, kernelSse, textSse } from '../fixtures/kernel-sse'
import { createTestCipher } from '../fixtures/test-cipher'

const twoSceneScript = `scene 教室
source p0001-p0001

ada: 窗外下雨了。 #0010

scene 走廊
source p0002-p0002

ada: 她跑过走廊。 #0020
`
const testWorkId = '00000000-0000-0000-0000-000000000001'

const moderationResponse = () =>
	new Response(
		JSON.stringify({
			error: { message: 'content moderation policy blocked' },
		}),
		{ status: 400 },
	)

const unauthorizedResponse = () =>
	Response.json({ error: { message: 'invalid API key' } }, { status: 401 })

let tempDir: string

beforeEach(async () => {
	vi.stubEnv('NL_REPLAY', '')
	tempDir = await mkdtemp(join(tmpdir(), 'novelive-agrt-director-'))
})

afterEach(async () => {
	vi.unstubAllEnvs()
	await rm(tempDir, { recursive: true, force: true })
})

async function createDirectorProject() {
	const project = await Project.create(join(tempDir, 'project'), {
		...projectSeed,
		volumeIds: ['v1'],
	})
	project.tasks.registerWork({
		workId: testWorkId,
		title: projectSeed.title,
	})
	return project
}

function scenePayload(id: string, kind: 'location', description: string) {
	return {
		directives: [{ afterLineId: '', op: 'bg', args: { asset: id } }],
		newAssets: [{ id, kind, description, reason: '首次出现' }],
		merges: {},
	}
}

function journalRows(project: Project) {
	return project.database
		.prepare(
			'SELECT scope_key, status, reason FROM agent_run ORDER BY started_at ASC, rowid ASC',
		)
		.all() as {
		scope_key: string
		status: string
		reason: string | null
	}[]
}

test('escalated scene degrades with recorded step issue while keeping sibling directives and ok journal rows', async () => {
	using project = await createDirectorProject()
	const stepIssues: string[] = []
	const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
		const body = await new Request(input, init).json()
		const text = kernelRequestText(body)
		if (text.includes('Scene 2 of 2'))
			return textSse('Cannot decide staging yet.')
		return kernelSse(
			'submit_staging',
			scenePayload('room/day', 'location', '教室'),
		)
	})

	const staged = await directChapterArt(twoSceneScript, bible, empty, {
		main,
		fetch,
		db: project.database,
		workId: testWorkId,
		chapterId: 'ch0001',
		concurrency: 2,
		recordStepIssue: (detail) => stepIssues.push(detail),
	})

	expect(staged.script).toContain('@bg room/day')
	expect(staged.script).toContain(
		'scene 走廊\nsource p0002-p0002\n\nada: 她跑过走廊。 #0020',
	)
	expect(staged.items).toEqual([
		{ id: 'room/day', kind: 'location', description: '教室' },
	])
	expect(staged.needsAttention).toBe(true)
	expect(staged.degradedScenes).toHaveLength(1)
	expect(staged.degradedScenes[0]).toMatchObject({
		sceneIndex: 1,
		reason: 'escalated',
	})
	expect(stepIssues).toEqual([staged.degradedScenes[0].detail])

	const rows = journalRows(project)
	const scene1 = rows.find((row) => row.scope_key === 'direct:ch0001:scene:0')
	const scene2 = rows.find((row) => row.scope_key === 'direct:ch0001:scene:1')
	expect(scene1?.status).toBe('ok')
	expect(scene2?.status).toBe('escalated')
})

test('policy_blocked scene retries only itself once with non-explicit constraints and succeeds', async () => {
	using project = await createDirectorProject()
	const stepIssues: string[] = []
	const sceneOneRequests: string[] = []
	const sceneTwoRequests: string[] = []
	const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
		const body = await new Request(input, init).json()
		const text = kernelRequestText(body)
		if (text.includes('Scene 2 of 2')) {
			sceneTwoRequests.push(text)
			if (sceneTwoRequests.length === 1) return moderationResponse()
			return kernelSse(
				'submit_staging',
				scenePayload('corridor/day', 'location', '走廊'),
			)
		}
		sceneOneRequests.push(text)
		return kernelSse(
			'submit_staging',
			scenePayload('room/day', 'location', '教室'),
		)
	})

	const staged = await directChapterArt(twoSceneScript, bible, empty, {
		main,
		fetch,
		db: project.database,
		workId: testWorkId,
		chapterId: 'ch0001',
		concurrency: 2,
		recordStepIssue: (detail) => stepIssues.push(detail),
	})

	expect(sceneOneRequests).toHaveLength(1)
	expect(sceneOneRequests[0]).not.toContain('<red-lines>')
	expect(sceneTwoRequests).toHaveLength(2)
	expect(sceneTwoRequests[0]).not.toContain('<red-lines>')
	expect(sceneTwoRequests[1]).toContain('<red-lines>')
	expect(sceneTwoRequests[1]).toContain('non-explicit, non-graphic')

	expect(staged.script).toContain('@bg room/day')
	expect(staged.script).toContain('@bg corridor/day')
	expect(staged.items.map((item) => item.id)).toEqual([
		'room/day',
		'corridor/day',
	])
	expect(staged.degradedScenes).toEqual([])
	expect(staged.needsAttention).toBe(false)
	expect(stepIssues).toEqual([])

	const rows = journalRows(project)
	expect(
		rows.find((row) => row.scope_key === 'direct:ch0001:scene:0')?.status,
	).toBe('ok')
	expect(
		rows.find((row) => row.scope_key === 'direct:ch0001:scene:1')?.status,
	).toBe('interrupted')
	expect(
		rows.find((row) => row.scope_key === 'direct:ch0001:scene:1:non-explicit')
			?.status,
	).toBe('ok')
})

test('policy_blocked twice degrades only that scene, records step issue, never throws, and keeps sibling ok', async () => {
	using project = await createDirectorProject()
	const stepIssues: string[] = []
	let sceneOneCalls = 0
	let sceneTwoCalls = 0
	const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
		const body = await new Request(input, init).json()
		const text = kernelRequestText(body)
		if (text.includes('Scene 2 of 2')) {
			sceneTwoCalls++
			return moderationResponse()
		}
		sceneOneCalls++
		return kernelSse(
			'submit_staging',
			scenePayload('room/day', 'location', '教室'),
		)
	})

	const staged = await directChapterArt(twoSceneScript, bible, empty, {
		main,
		fetch,
		db: project.database,
		workId: testWorkId,
		chapterId: 'ch0001',
		concurrency: 2,
		recordStepIssue: (detail) => stepIssues.push(detail),
	})

	expect(sceneOneCalls).toBe(1)
	expect(sceneTwoCalls).toBe(2)
	expect(staged.script).toContain('@bg room/day')
	expect(staged.script).not.toContain('corridor/day')
	expect(staged.items).toEqual([
		{ id: 'room/day', kind: 'location', description: '教室' },
	])
	expect(staged.needsAttention).toBe(true)
	expect(staged.degradedScenes).toHaveLength(1)
	expect(staged.degradedScenes[0]).toMatchObject({
		sceneIndex: 1,
		reason: 'policy_blocked',
	})
	expect(stepIssues).toEqual([staged.degradedScenes[0].detail])

	const rows = journalRows(project)
	expect(
		rows.find((row) => row.scope_key === 'direct:ch0001:scene:0')?.status,
	).toBe('ok')
	expect(
		rows.find((row) => row.scope_key === 'direct:ch0001:scene:1')?.status,
	).toBe('interrupted')
	expect(
		rows.find((row) => row.scope_key === 'direct:ch0001:scene:1:non-explicit')
			?.status,
	).toBe('interrupted')
})

test('verify rejects a cross-costume expression merge back to the model', async () => {
	using project = await createDirectorProject()
	const registry: AssetRegistry = {
		formatVersion: 1,
		entries: [
			{
				id: 'ada/coat/angry',
				type: 'expression',
				path: 'assets/characters/ada/coat/angry.webp',
				status: 'drawn',
				aliases: [],
			},
		],
	}
	const singleScene =
		'scene 教室\nsource p0001-p0001\n\nada: 窗外下雨了。 #0010\n'
	let turn = 0
	const toolResults: string[] = []
	const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
		const body = await new Request(input, init).json()
		const messages = (body.messages ?? []) as {
			role?: string
			content?: unknown
		}[]
		for (const msg of messages) {
			if (msg.role === 'tool')
				toolResults.push(
					typeof msg.content === 'string'
						? msg.content
						: JSON.stringify(msg.content),
				)
		}
		turn++
		if (turn === 1)
			return kernelSse('submit_staging', {
				directives: [],
				newAssets: [
					{
						id: 'ada/uniform/happy',
						kind: 'expression',
						description: 'Happy',
						reason: 'test',
					},
				],
				merges: { 'ada/uniform/happy': 'ada/coat/angry' },
			})
		return kernelSse('submit_staging', {
			directives: [],
			newAssets: [],
			merges: {},
		})
	})

	const staged = await directChapterArt(singleScene, bible, registry, {
		main,
		fetch,
		db: project.database,
		workId: testWorkId,
		chapterId: 'ch0001',
	})

	expect(
		toolResults.some((text) =>
			text.includes('is not an expression of the same costume'),
		),
	).toBe(true)
	expect(staged.items).toContainEqual(
		expect.objectContaining({ id: 'ada/uniform/happy', kind: 'expression' }),
	)
})

test('cancellation propagates and preserves already-completed sibling journal rows', async () => {
	using project = await createDirectorProject()
	const controller = new AbortController()
	const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
		const body = await new Request(input, init).json()
		const text = kernelRequestText(body)
		if (text.includes('Scene 1 of 2')) {
			return kernelSse(
				'submit_staging',
				scenePayload('room/day', 'location', '教室'),
			)
		}
		controller.abort()
		return new Response('aborted', { status: 500 })
	})

	await expect(
		directChapterArt(twoSceneScript, bible, empty, {
			main,
			fetch,
			db: project.database,
			workId: testWorkId,
			chapterId: 'ch0001',
			concurrency: 1,
			signal: controller.signal,
		}),
	).rejects.toThrow(AgentRunError)

	const rows = journalRows(project)
	expect(
		rows.find((row) => row.scope_key === 'direct:ch0001:scene:0')?.status,
	).toBe('ok')
	expect(
		rows.find((row) => row.scope_key === 'direct:ch0001:scene:1')?.status,
	).toBe('interrupted')
})

test('a fatal scene error discards queued scenes without making requests', async () => {
	const parent = new AbortController()
	const fetch = vi
		.fn<typeof globalThis.fetch>()
		.mockResolvedValueOnce(unauthorizedResponse())
		.mockImplementation(async () =>
			kernelSse(
				'submit_staging',
				scenePayload('corridor/day', 'location', '走廊'),
			),
		)

	await expect(
		directChapterArt(twoSceneScript, bible, empty, {
			main,
			fetch,
			concurrency: 1,
			signal: parent.signal,
		}),
	).rejects.toMatchObject({ kind: 'model_error', code: 'auth' })
	await new Promise<void>((resolve) => setImmediate(resolve))
	expect(fetch).toHaveBeenCalledTimes(1)
	expect(parent.signal.aborted).toBe(false)
})

test('a fatal scene error aborts and drains in-flight siblings without invalidating successful runs', async () => {
	using project = await createDirectorProject()
	const script = `${twoSceneScript}
scene 操场
source p0003-p0003

ada: 雨停了。 #0030
`
	const siblingStarted = Promise.withResolvers<AbortSignal>()
	const releaseSibling = Promise.withResolvers<void>()
	const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
		const request = new Request(input, init)
		const text = kernelRequestText(await request.json())
		if (text.includes('Scene 2 of 3')) {
			await siblingStarted.promise
			return unauthorizedResponse()
		}
		if (text.includes('Scene 3 of 3')) {
			siblingStarted.resolve(request.signal)
			await releaseSibling.promise
			request.signal.throwIfAborted()
			return kernelSse(
				'submit_staging',
				scenePayload('yard/day', 'location', '操场'),
			)
		}
		return kernelSse(
			'submit_staging',
			scenePayload('room/day', 'location', '教室'),
		)
	})
	const sceneRun = (index: number) =>
		journalRows(project).find(
			(row) => row.scope_key === `direct:ch0001:scene:${index}`,
		)
	const outcome = directChapterArt(script, bible, empty, {
		main,
		fetch,
		db: project.database,
		workId: testWorkId,
		chapterId: 'ch0001',
		concurrency: 2,
	}).catch((error: unknown) => ({
		error,
		siblingAtFailure: sceneRun(2)?.status,
	}))

	let siblingAborted: boolean
	try {
		await expect.poll(() => sceneRun(1)?.status).toBe('interrupted')
		siblingAborted = (await siblingStarted.promise).aborted
	} finally {
		releaseSibling.resolve()
	}

	const failed = await outcome
	expect(siblingAborted).toBe(true)
	expect(failed).toEqual({
		error: expect.objectContaining({ kind: 'model_error', code: 'auth' }),
		siblingAtFailure: 'interrupted',
	})
	expect(sceneRun(0)?.status).toBe('ok')
})

test('production worker stage step forwards degraded scene issues via recordStepIssue', async () => {
	const sourcePath = join(tempDir, 'paper-boat.txt')
	await writeFile(
		sourcePath,
		'第一章 纸船\n暮色中，一只纸船从桥下漂过。\n\n桥边的灯亮了，纸船继续向前漂。\n',
	)
	const imported = await importTxtProject({
		sourcePath,
		folder: tempDir,
		title: 'Paper boat',
		encoding: 'utf-8',
		references: [],
	})
	if (imported.status !== 'ready') throw new Error('Fixture import failed')
	using project = await Project.open(imported.projectDir)
	const work = await project.read(projectFiles.work('v0001', imported.workId))
	const config = createConfigStore(tempDir, createTestCipher(), true)
	await config.update(configuration)

	const fetch: typeof globalThis.fetch = async (input, init) => {
		const body = await new Request(input, init).json()
		const text = kernelRequestText(body)
		if (text.includes('Scene 2 of 2')) return moderationResponse()
		return kernelSse('submit_staging', {
			directives: [
				{ afterLineId: '', op: 'bg', args: { asset: 'room/day' } },
				// Rejected by verify every turn so scene 1 finalizes partial
				// with an unresolved issue alongside degraded scene 2.
				{ afterLineId: 'ffff', op: 'bg', args: { asset: 'room/day' } },
			],
			newAssets: [
				{
					id: 'room/day',
					kind: 'location',
					description: 'Sunny classroom',
					reason: 'First appearance',
				},
			],
			merges: {},
		})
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
		[
			'scene 纸船',
			'source p0001-p0001',
			'',
			': 暮色中，一只纸船从桥下漂过。 #0001',
			'',
			'scene 河岸',
			'source p0002-p0002',
			'',
			': 桥边的灯亮了，纸船继续向前漂。 #0002',
			'',
		].join('\n'),
	)
	const stepIssues: string[] = []
	const queued = await worker.stage({
		workId: imported.workId,
		chapterId,
		link: 'none',
		signal: new AbortController().signal,
		recordStepIssue: (detail) => stepIssues.push(detail),
	})
	expect(queued).toMatchObject([{ assetId: 'room/day' }])
	expect(stepIssues).toHaveLength(2)
	expect(stepIssues[0]).toContain('内容审核拦截')
	expect(stepIssues[1]).toContain('未完全通过校验')
})
