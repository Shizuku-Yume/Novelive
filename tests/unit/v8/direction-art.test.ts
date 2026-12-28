import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectFiles } from '@novelive/format/model'
import { afterEach, assert, expect, it } from 'vitest'
import { createCrewAppRuntime } from '../../../packages/creator/src/app'
import type { CrewAppDependencies } from '../../../packages/creator/src/app/handlers/types'
import { createPictureRenderer } from '../../../packages/creator/src/app/host/picture'
import { createConfigStore } from '../../../packages/creator/src/config'
import type {
	Command,
	CommandInput,
	CommandOutput,
} from '../../../packages/creator/src/contract'
import type {
	DirectionArt,
	DirectionRequest,
} from '../../../packages/creator/src/contract/direction'
import {
	getAssetCandidate,
	listAssetCandidates,
} from '../../../packages/creator/src/domain/assets'
import {
	imageQuotaPause,
	resumeImageQuota,
} from '../../../packages/creator/src/models'
import { createRegistry } from '../../../packages/creator/src/registry'
import { makeProject } from '../../fixtures/crew-decisions'
import { textSse } from '../../fixtures/kernel-sse'
import { createTestCipher } from '../../fixtures/test-cipher'
import {
	chapterId,
	picture,
	ref,
	scene,
	sceneId,
	workId,
} from '../../fixtures/v8-k6'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close()
})
const chapter = { workId, chapterId }
const binding = ({ planId, revision }: DirectionArt) => ({ planId, revision })

async function fixture(
	drawPicture: NonNullable<CrewAppDependencies['drawPicture']>,
	readImagePause?: CrewAppDependencies['readImagePause'],
	resumeQuota?: CrewAppDependencies['resumeImageQuota'],
) {
	const root = await mkdtemp(join(tmpdir(), 'nl-direction-art-'))
	const project = await makeProject(join(root, 'book'), workId, 2)
	cleanup.push(async () => {
		project.close()
		await rm(root, { recursive: true, force: true })
	})
	await scene(
		project,
		': 远处的门开了。 #aaaa\n: 雨水从檐下落下。 #bbbb\n: 静了下来。 #cccc',
	)
	const record = project.store.getChapter(workId, chapterId)
	assert(record)
	const draft: DirectionRequest = {
		...chapter,
		sceneId,
		fromLineId: 'aaaa',
		toLineId: 'bbbb',
		baseRevision: record.revision,
		scenes: [
			{
				sceneId,
				sourceIds: ['p0001'],
				nvs: (
					await project.readFile(projectFiles.scene(ref, sceneId))
				).toString(),
			},
		],
	}
	const reply = {
		reason: '看看门外。',
		needArt: [
			{
				assetId: 'cg-door',
				kind: 'cg',
				name: '门外',
				description: '门外站着雨中的访客。',
				reason: '远景看不清门外的人。',
			},
		],
		groups: [
			{
				reason: '门开的瞬间',
				ops: [
					{ op: 'cg', asset: 'cg-door', atLineId: 'aaaa', untilLineId: 'bbbb' },
				],
			},
		],
	}
	const deps: CrewAppDependencies = {
		cacheDir: join(root, 'cache'),
		resolveProjectDir: async (id) => (id === workId ? project.root : null),
		publishEvent() {},
		drawPicture,
		readImagePause,
		resumeImageQuota: resumeQuota,
		resolveModel: async () => ({
			apiKey: 'offline-fixture',
			model: {
				id: 'offline',
				name: 'offline',
				provider: 'custom',
				api: 'openai-completions',
				baseUrl: 'https://offline.invalid/v1',
				input: ['text'],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				reasoning: false,
				contextWindow: 128000,
				maxTokens: 4096,
			},
		}),
		fetch: async () => textSse(reply),
	}
	let app = createCrewAppRuntime(deps)
	cleanup.push(() => app.shutdown())
	let registry = createRegistry()
	app.register(registry)
	async function reopen() {
		await app.shutdown()
		app = createCrewAppRuntime(deps)
		registry = createRegistry()
		app.register(registry)
	}
	const call = <K extends Command>(
		name: K,
		input: CommandInput<K>,
		signal = new AbortController().signal,
	) => registry.run(name, input, signal) as Promise<CommandOutput<K>>
	const proposal = await call('direction.propose', draft)
	assert(proposal.art)
	const id = proposal.needArt[0].assetId
	const confirm = {
		...draft,
		...binding(proposal.art),
		assetIds: [id],
		imageRequests: 1,
	}
	return { call, project, draft, id, confirm, reopen }
}

it('keeps unpaid plans private and refuses forged quantities, target substitutions, stale drafts and reused confirmations', async () => {
	let calls = 0
	const { call, project, confirm, id } = await fixture(async () => {
		calls++
		return picture('blue')
	})
	expect((await call('direction.openArt', chapter)).plans).toEqual([])
	for (const edit of [
		{ imageRequests: 2 },
		{ assetIds: [id, id], imageRequests: 2 },
		{ assetIds: ['cg-other'] },
		{ chapterId: 'ch-2' },
		{ revision: 'forged' },
		{
			scenes: confirm.scenes.map((s) => ({
				...s,
				nvs: s.nvs.replace('门开了', '门关了'),
			})),
		},
	]) {
		await expect(
			call('direction.drawArt', { ...confirm, ...edit }),
		).rejects.toBeDefined()
	}
	expect(calls).toBe(0)
	expect((await call('direction.openArt', chapter)).plans).toEqual([])
	const paid = await call('direction.drawArt', confirm)
	expect(paid.art.targets[0]).toMatchObject({
		status: 'ready',
		candidateId: expect.stringMatching(/^sample-/),
		cachePath: expect.stringMatching(/^crew\//),
	})
	await expect(call('direction.drawArt', confirm)).rejects.toBeDefined()
	await expect(
		call('direction.drawArt', { ...confirm, ...binding(paid.art) }),
	).rejects.toBeDefined()
	expect(calls).toBe(1)
	expect(project.store.getAsset(workId, id)).toBeFalsy()
	expect(listAssetCandidates(project, workId, id)).toEqual([])
	expect(
		(await call('direction.openArt', { ...chapter, chapterId: 'ch-2' })).plans,
	).toEqual([])
})

it('requires an explicit single-target approval for the exact interrupted request, never a general retry', async () => {
	let calls = 0
	const { call, confirm, project } = await fixture(
		async (_p, _w, { sample }) => {
			if (++calls === 1) {
				sample?.onDispatch()
				sample?.onAccepted('paid-without-reply')
				throw new Error('connection closed')
			}
			return picture('red')
		},
	)
	const unknown = await call('direction.drawArt', confirm)
	expect(unknown.art.targets[0].status).toBe('unknown')
	const retry = { ...confirm, ...binding(unknown.art) }
	await expect(call('direction.drawArt', retry)).rejects.toBeDefined()
	await expect(
		call('direction.drawArt', { ...confirm, redraw: true }),
	).rejects.toBeDefined()
	expect(calls).toBe(1)
	const next = await call('direction.drawArt', { ...retry, redraw: true })
	expect(next.art.targets[0].status).toBe('ready')
	expect(
		project.database
			.prepare(
				`SELECT count(*) AS n FROM task_execution e JOIN model_request prior ON prior.execution_id=e.resumes_execution_id WHERE prior.provider_ref=? AND prior.retry_approved_at IS NOT NULL`,
			)
			.get('paid-without-reply')?.n,
	).toBe(1)
	await expect(
		call('direction.drawArt', { ...retry, redraw: true }),
	).rejects.toBeDefined()
	expect(calls).toBe(2)
})

it('reopens and adopts the previous candidate without retrying an accepted redraw whose result is unknown', async () => {
	let calls = 0
	const { call, project, confirm, draft, id, reopen } = await fixture(
		async (_p, _w, { sample }) => {
			if (++calls === 1) return picture('orange')
			sample?.onDispatch()
			sample?.onAccepted('redraw-without-reply')
			throw new Error('connection closed')
		},
	)
	const paid = await call('direction.drawArt', confirm)
	const redraw = await call('direction.drawArt', {
		...confirm,
		...binding(paid.art),
		redraw: true,
	})
	expect(redraw.art.targets[0]).toEqual({
		...paid.art.targets[0],
		message: 'redraw_unknown',
	})
	await reopen()
	const [saved] = (await call('direction.openArt', chapter)).plans
	expect(saved.art.targets).toEqual(redraw.art.targets)
	await expect(
		call('direction.drawArt', { ...confirm, ...binding(saved.art) }),
	).rejects.toBeDefined()
	const pick = { ...draft, basis: saved.basis, groups: saved.groups }
	const preview = await call('direction.preview', {
		...pick,
		art: binding(saved.art),
	})
	expect(preview.registry?.entries[0].path).toBe(paid.art.targets[0].cachePath)
	const adopted = await call('direction.adoptArt', {
		...pick,
		...binding(saved.art),
	})
	expect(adopted.scenes).toEqual(preview.scenes)
	expect(project.store.getAsset(workId, id)).toBeDefined()
	expect(
		project.database
			.prepare(
				'SELECT state, retry_approved_at FROM model_request WHERE provider_ref=?',
			)
			.get('redraw-without-reply'),
	).toMatchObject({ state: 'unknown', retry_approved_at: null })
	expect(calls).toBe(2)
})

it('keeps a delivered candidate across redraw refusal, changed text, arrangement and stale discard', async () => {
	let calls = 0
	const { call, confirm, draft, project } = await fixture(
		async (_p, _w, { sample }) => {
			if (++calls !== 2) {
				sample?.onRefusal()
				throw new Error('rejected')
			}
			return picture('green')
		},
	)
	const failed = await call('direction.drawArt', confirm)
	expect(failed.art.targets[0].status).toBe('failed')
	const paid = await call('direction.drawArt', {
		...confirm,
		...binding(failed.art),
	})
	const candidateId = paid.art.targets[0].candidateId
	assert(candidateId)
	const retried = await call('direction.drawArt', {
		...confirm,
		...binding(paid.art),
		redraw: true,
	})
	expect(retried.art.targets[0]).toMatchObject({
		status: 'ready',
		candidateId,
		message: 'redraw_failed',
	})
	const changed = {
		...draft,
		scenes: draft.scenes.map((s) => ({
			...s,
			nvs: s.nvs.replace('门开了', '门敞开了'),
		})),
	}
	const arranged = await call('direction.arrangeArt', {
		...changed,
		...binding(retried.art),
	})
	assert(arranged.art)
	expect(arranged.basis).not.toBe(paid.basis)
	expect(arranged.art.targets[0]).toMatchObject({
		status: 'ready',
		candidateId,
	})
	expect(calls).toBe(3)
	await expect(
		call('direction.dismissArt', { ...chapter, ...binding(retried.art) }),
	).rejects.toBeDefined()
	expect((await call('direction.openArt', chapter)).plans[0].art).toEqual(
		arranged.art,
	)
	await call('direction.dismissArt', { ...chapter, ...binding(arranged.art) })
	expect((await call('direction.openArt', chapter)).plans).toEqual([])
	expect(getAssetCandidate(project, candidateId, 'sample')).toBeUndefined()
	expect(getAssetCandidate(project, candidateId)?.state).toBe('rejected')
	expect(
		project.store.getAsset(workId, paid.art.targets[0].assetId),
	).toBeUndefined()
})

it('allows progress reads during a draw and keeps bytes received at cancellation', async () => {
	const started = Promise.withResolvers<void>()
	const finish = Promise.withResolvers<void>()
	const stop = new AbortController()
	const { call, confirm } = await fixture(async () => {
		const image = await picture('yellow')
		started.resolve()
		await finish.promise
		stop.abort()
		return image
	})
	const drawing = call('direction.drawArt', confirm, stop.signal)
	try {
		await Promise.race([started.promise, drawing])
		expect(
			(await call('direction.openArt', chapter)).plans[0].art.targets[0].status,
		).toBe('drawing')
		await expect(call('direction.drawArt', confirm)).rejects.toBeDefined()
	} finally {
		finish.resolve()
	}
	await expect(drawing).rejects.toBeDefined()
	expect(
		(await call('direction.openArt', chapter)).plans[0].art.targets[0].status,
	).toBe('ready')
})

it('resumes an indefinite HTTP 402 pause only when the paused image is explicitly confirmed again', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nl-direction-quota-'))
	cleanup.push(() => rm(root, { recursive: true, force: true }))
	const config = createConfigStore(root, createTestCipher(), true)
	await config.update({
		models: {
			image: {
				model: 'offline-image',
				baseUrl: 'https://direction-quota.invalid/v1',
				apiKey: 'offline-only',
				family: 'openai',
				retries: 0,
			},
		},
	})
	const image = await config.resolveImageModel()
	cleanup.push(async () => resumeImageQuota(image))
	let sends = 0
	let resumes = 0
	const draw = createPictureRenderer(config, () => ({
		mode: 'record',
		directory: join(root, 'images'),
		fetch: async () => {
			if (++sends === 1)
				return Response.json(
					{ error: { message: 'Insufficient balance' } },
					{ status: 402 },
				)
			return Response.json({
				data: [{ b64_json: (await picture('teal')).toString('base64') }],
			})
		},
	}))
	const { call, confirm } = await fixture(
		draw,
		async () => imageQuotaPause(image)?.message,
		async () => {
			resumes++
			resumeImageQuota(image)
		},
	)
	const paused = await call('direction.drawArt', confirm)
	expect(paused.art.targets[0]).toMatchObject({
		status: 'failed',
		message: 'insufficient_balance',
	})
	expect(imageQuotaPause(image)?.statusCode).toBe(402)
	expect(imageQuotaPause(image)?.retryAt).toBeUndefined()
	const [saved] = (await call('direction.openArt', chapter)).plans
	await expect(call('direction.drawArt', confirm)).rejects.toBeDefined()
	expect([sends, resumes]).toEqual([1, 0])
	const retried = await call('direction.drawArt', {
		...confirm,
		...binding(saved.art),
	})
	expect(retried.art.targets[0].status).toBe('ready')
	expect([sends, resumes]).toEqual([2, 1])
	expect(imageQuotaPause(image)).toBeUndefined()
})

it('shows a quota stop without dispatching an image request', async () => {
	let calls = 0
	const { call, confirm } = await fixture(
		async () => {
			calls++
			return picture('red')
		},
		async () => 'insufficient_balance',
	)
	const result = await call('direction.drawArt', confirm)
	expect(result.art.targets[0]).toMatchObject({
		status: 'failed',
		message: 'insufficient_balance',
	})
	expect(calls).toBe(0)
})
