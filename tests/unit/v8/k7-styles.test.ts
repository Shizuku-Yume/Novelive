import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import sharp from 'sharp'
import { expect, it, vi } from 'vitest'
import { createCreatorRuntime } from '../../../packages/creator/src/app/host'
import type {
	Command,
	CommandInput,
	CommandOutput,
	CreatorFrame,
} from '../../../packages/creator/src/contract'
import {
	registerPainterCandidate,
	replaceAssetWithLocalUpload,
} from '../../../packages/creator/src/domain'
import {
	connection,
	directory,
	e2eGeneratedDescription,
	e2eTrialInputPrompt,
	e2eUserDescription,
	imageModel,
	runnerReferenceKeys,
} from '../../fixtures/cassettes/style-library/fixture'
import { referencePng } from '../../fixtures/cassettes/style-library/images'
import {
	syntheticProvider,
	visionFor,
} from '../../fixtures/cassettes/style-library/provider'
import { makeProject } from '../../fixtures/crew-decisions'
import { kernelRequest } from '../../fixtures/kernel-sse'
import { tempdir } from '../../fixtures/tempdir'
import { createTestCipher } from '../../fixtures/test-cipher'
import { picture, volumeId, workId } from '../../fixtures/v8-k6'

async function setup() {
	vi.stubEnv('NL_REPLAY', 'strict')
	vi.stubEnv('NL_CASSETTE_DIR', directory)
	const root = await tempdir('nl-v8-style-')
	const dataDir = join(root, 'app')
	const frames: CreatorFrame[] = []
	const runtime = createCreatorRuntime({
		dataDir,
		generation: 1,
		cipher: createTestCipher(),
		keychainAvailable: true,
		onEvent: (f) => frames.push(f),
	})
	const call = <K extends Command>(name: K, input: CommandInput<K>) =>
		runtime.registry.run(name, input, new AbortController().signal) as Promise<
			CommandOutput<K>
		>
	return {
		call,
		root,
		dataDir,
		config: runtime.config,
		frames,
		async [Symbol.asyncDispose]() {
			await runtime.shutdown()
			vi.unstubAllEnvs()
			await rm(root, { recursive: true, force: true })
		},
	}
}
it('C11 C13 · 应用级条目不需要工程，排除词按序保留或显式清空；分类只改一张', async () => {
	await using host = await setup()
	const { call } = host
	expect(
		(await call('styleLibrary.create', { name: '空白' })).negativePrompts,
	).toEqual([])
	const negativePrompts = ['不要光晕', '不要噪点']
	const style = await call('styleLibrary.create', {
		name: '夜雨',
		negativePrompts,
	})
	expect(style.negativePrompts).toEqual(negativePrompts)
	const target = { styleId: style.id }
	expect(
		(
			await call('styleLibrary.updateDescription', {
				...target,
				userDescription: '冷调',
			})
		).negativePrompts,
	).toEqual(negativePrompts)
	expect(
		(
			await call('styleLibrary.updateDescription', {
				...target,
				negativePrompts: [],
			})
		).negativePrompts,
	).toEqual([])
	for (const key of ['heroine', 'hero'])
		await call('styleLibrary.uploadReference', {
			...target,
			fileName: `${key}.png`,
			bytesBase64: (await referencePng(key)).toString('base64'),
		})
	const current = (await call('styleLibrary.list', {})).styles.find(
		(s) => s.id === style.id,
	)
	if (!current) throw new Error('条目丢失')
	const changes = {
		assetType: 'sprite',
		tags: { gender: 'female', age: 'teen' },
		color: 'mono',
	} as const
	const updated = await call('styleLibrary.updateReference', {
		...target,
		referenceId: current.references[0].id,
		...changes,
	})
	expect(updated.references[0]).toMatchObject({
		...changes,
		classificationEdited: true,
	})
	expect(updated.references[1]).toEqual(current.references[1])
	for (const key of ['assetType', 'color', 'palette', 'tags'])
		expect(updated).not.toHaveProperty(key)
})
it('F5 · 写提示词实传人物图与描述，不拿画风原图顶替；坏图不发请求', async () => {
	await using host = await setup()
	const { call, config } = host
	await config.update({
		models: { visual: { ...connection, inheritFast: false } },
	})
	const { id: styleId } = await call('styleLibrary.create', { name: '雨巷' })
	await call('styleLibrary.uploadReference', {
		styleId,
		fileName: 'style.png',
		bytesBase64: (await referencePng('park')).toString('base64'),
	})
	const portrait = await referencePng('rival')
	const expected = await sharp(portrait)
		.flatten({ background: 'white' })
		.png()
		.toBuffer()
	const input = {
		styleId,
		assetType: 'sprite',
		mode: 'suggest',
		characterDescription: '提着红灯的少女',
		characterReference: {
			fileName: 'portrait.png',
			bytesBase64: portrait.toString('base64'),
		},
	} as const

	const provider = syntheticProvider()
	const requests: ReturnType<typeof kernelRequest>[] = []
	vi.stubEnv('NL_REPLAY', '')
	using transport = vi
		.spyOn(globalThis, 'fetch')
		.mockImplementation(async (url, init) => {
			const request = new Request(url, init)
			requests.push(kernelRequest(await request.clone().json()))
			return provider(request)
		})
	const reply = await call('styleLibrary.composeTrialPrompt', input)
	expect(reply.prompt).not.toBe('')
	expect(requests[0].tools).toEqual(['submit_trial_prompt'])
	expect(requests[0].text).toContain(input.characterDescription)
	const user = requests[0].body.messages?.find((m) => m.role === 'user')
	expect(user?.content).toEqual([
		expect.objectContaining({ type: 'text' }),
		expect.objectContaining({ type: 'text', text: '人物参考图：' }),
		expect.objectContaining({
			type: 'image_url',
			image_url: expect.objectContaining({
				url: `data:image/png;base64,${expected.toString('base64')}`,
			}),
		}),
	])
	expect((await call('styleLibrary.list', {})).styles[0].trials).toHaveLength(0)
	await expect(
		call('styleLibrary.composeTrialPrompt', {
			...input,
			characterReference: { fileName: 'bad.png', bytesBase64: 'YWJj' },
		}),
	).rejects.toMatchObject({
		code: 'invalid_state',
		message: expect.stringContaining('无法读取人物参考图'),
	})
	expect(transport).toHaveBeenCalledTimes(1)
})

it('C12 B14 R:614–616 · 未配置失败、停止和重试，严格录制回放完成三步，逐张确认、试画和删除', async () => {
	await using host = await setup()
	const { call, config, frames } = host
	const { id: styleId } = await call('styleLibrary.create', {
		name: '晴天',
		userDescription: e2eUserDescription,
	})
	const target = { styleId }
	for (const key of runnerReferenceKeys) {
		const upload = await call('styleLibrary.uploadReference', {
			styleId,
			fileName: `${key}.png`,
			bytesBase64: (await referencePng(key, { mono: key === 'ink' })).toString(
				'base64',
			),
		})
		expect(upload.status).not.toBe('ready')
	}
	await expect(call('styleLibrary.confirm', target)).rejects.toMatchObject({
		code: 'invalid_state',
	})
	const read = async () => (await call('styleLibrary.list', {})).styles[0]
	await call('styleLibrary.startAnalysis', target)
	await expect.poll(async () => (await read()).status).toBe('needs_attention')
	expect((await read()).steps.classify.error).toBeTruthy()
	await call('styleLibrary.stopAnalysis', target)
	await config.update({
		models: {
			visual: {
				...connection,
				model: visionFor('e2e').model,
				inheritFast: false,
			},
			image: {
				baseUrl: connection.baseUrl,
				apiKey: connection.apiKey,
				model: imageModel,
				nativeMaxEdge: 1536,
				concurrency: 1,
				retries: 0,
				quality: 'medium',
				postProcess: 'off',
				upscaleTier: 'anime',
				family: 'seedream',
			},
		},
	})
	await call('styleLibrary.startAnalysis', target)
	await expect
		.poll(async () => (await read()).status, { timeout: 15000 })
		.not.toBe('analyzing')
	const review = await read()
	expect(review.status, JSON.stringify(review.steps)).toBe('review')
	expect(review.generatedDescription).toBe(e2eGeneratedDescription)
	expect(Object.values(review.steps).map((s) => s.state)).toEqual([
		'done',
		'done',
		'done',
	])
	expect(
		frames.some(
			(f) =>
				f.type === 'event' &&
				f.envelope.event.type === 'styleLibrary.progress' &&
				f.envelope.event.payload.step === 'samples',
		),
	).toBe(true)
	const samples = review.references.filter((r) => r.origin === 'sample')
	expect(samples.length).toBeGreaterThan(1)
	expect(
		samples.every((r) => r.sampleSource && r.sampleStatus === 'pending'),
	).toBe(true)
	expect(
		samples.some((r) => r.sourceReferenceId === review.references[0].id),
	).toBe(true)
	await expect(call('styleLibrary.confirm', target)).rejects.toMatchObject({
		code: 'invalid_state',
	})
	const confirmed = await call('styleLibrary.confirmSamples', {
		styleId,
		keep: samples.map((s) => s.id),
		discard: [],
	})
	expect(
		confirmed.references.filter((r) => r.sampleStatus === 'confirmed'),
	).toHaveLength(samples.length)
	expect((await call('styleLibrary.confirm', target)).status).toBe('ready')
	const trial = { styleId, assetType: 'sprite' } as const
	for (const mode of ['polish', 'suggest'] as const) {
		const text = await call('styleLibrary.composeTrialPrompt', {
			...trial,
			mode,
			...(mode === 'polish' ? { prompt: e2eTrialInputPrompt } : {}),
		})
		expect(text.prompt.length).toBeGreaterThan(0)
	}
	const { trials } = await call('styleLibrary.drawTrial', {
		...trial,
		prompt: e2eTrialInputPrompt,
	})
	expect(trials[0].assetType).toBe('sprite')
	expect(
		(await call('styleLibrary.deleteTrial', { styleId, trialId: trials[0].id }))
			.trials,
	).toHaveLength(0)
	const discarded = await call('styleLibrary.confirmSamples', {
		styleId,
		keep: [],
		discard: [samples[0].id],
	})
	expect(
		discarded.references.some(
			(r) => r.id === samples[0].id && r.sampleStatus === 'confirmed',
		),
	).toBe(false)
}, 30000)
it('C13 C14 S37 · 正式样张独立入库，选择不采用；库被删除后仍可通过正式通道采用，旧修订拒绝', async () => {
	await using host = await setup()
	const { call, root, dataDir, frames } = host
	using project = await makeProject(join(root, 'project'))
	await mkdir(join(dataDir, 'projects'), { recursive: true })
	await writeFile(join(dataDir, 'projects', workId), project.root)
	const base = {
		workId,
		volumeId,
		assetId: 'main_visual',
		kind: 'style',
	} as const
	const negativePrompts = ['光晕', '噪点']
	const active = await replaceAssetWithLocalUpload(project, {
		...base,
		targetRevision: 0,
		imageData: await picture('#112233'),
		metadata: { description: '纯色', negativePrompts, primaryStyle: true },
	})
	const styleRef = active.currentContent
	const pending = await registerPainterCandidate(project, {
		...base,
		imageData: await picture('#222222'),
	})
	const before = project.store.getAsset(workId, base.assetId)
	await expect(
		call('styleLibrary.createFromWork', {
			workId,
			name: '尚未采用',
			styleRef: { ...styleRef, contentId: '0'.repeat(64) },
		}),
	).rejects.toMatchObject({ code: 'conflict' })
	const item = await call('styleLibrary.createFromWork', {
		workId,
		name: '夜色',
		styleRef,
	})
	expect(item).toMatchObject({
		negativePrompts,
		userDescription: '纯色',
		status: 'ready',
		references: [
			{ origin: 'sample', sampleSource: 'adopted', sampleStatus: 'confirmed' },
		],
	})
	expect(project.store.getAsset(workId, base.assetId)).toEqual(before)
	await expect(
		call('styleLibrary.workReference', { workId }),
	).rejects.toMatchObject({ code: 'not_found' })
	expect(
		frames.some(
			(f) =>
				f.type === 'event' &&
				f.envelope.event.type === 'styleLibrary.changed' &&
				f.envelope.event.payload.styleId === item.id,
		),
	).toBe(true)
	const fresh = await replaceAssetWithLocalUpload(project, {
		...base,
		targetRevision: pending.asset.revision,
		imageData: await picture('#334455'),
	})
	const dependent = 'rin/rain'
	const outfit = await replaceAssetWithLocalUpload(project, {
		workId,
		volumeId,
		assetId: dependent,
		kind: 'character',
		targetRevision: 0,
		metadata: { characterId: 'rin', styleRef: fresh.currentContent },
		imageData: await picture('teal'),
	})
	const old = await registerPainterCandidate(project, {
		workId,
		volumeId,
		assetId: dependent,
		kind: 'character',
		styleRef: fresh.currentContent,
		metadata: { characterId: 'rin' },
		imageData: await picture('cyan'),
	})
	const target = { styleId: item.id }
	const copy = await call('styleLibrary.selectForWork', { workId, ...target })
	expect(copy).toMatchObject({
		description: '纯色',
		negativePrompts,
		samples: [{ contentRef: { contentId: styleRef.contentId } }],
	})
	expect(project.store.getAsset(workId, base.assetId)?.currentContent).toEqual(
		fresh.currentContent,
	)
	await call('styleLibrary.updateDescription', {
		...target,
		negativePrompts: [],
		userDescription: '改名',
	})
	await call('styleLibrary.deleteStyle', target)
	expect(await call('styleLibrary.workReference', { workId })).toEqual(copy)
	const adopt = { workId, referenceId: copy.samples[0].referenceId }
	await expect(
		call('styleLibrary.adoptForWork', { ...adopt, expectedRevision: 0 }),
	).rejects.toMatchObject({ code: 'candidate_stale' })
	const result = await call('styleLibrary.adoptForWork', {
		...adopt,
		expectedRevision: fresh.revision,
	})
	expect(result.revision).toBeGreaterThan(fresh.revision)
	expect(result.staleDependentAssetIds).toEqual([dependent])
	expect(
		frames.some(
			(f) =>
				f.type === 'event' &&
				f.envelope.event.type === 'asset.changed' &&
				f.envelope.event.payload.reason === 'adopted' &&
				f.envelope.event.payload.revision === result.revision,
		),
	).toBe(true)
	const stale = project.store.getAsset(workId, dependent)
	expect(stale).toMatchObject({
		status: 'stale',
		currentContent: outfit.currentContent,
	})
	await expect(
		call('bibleAssets.adoptCandidate', {
			workId,
			assetId: dependent,
			candidateId: old.candidate.candidateId,
			targetRevision: old.asset.revision,
		}),
	).rejects.toThrow()
	expect(project.store.getAsset(workId, dependent)).toEqual(stale)
	expect(project.store.getAsset(workId, base.assetId)).toMatchObject({
		revision: result.revision,
		metadata: { negativePrompts },
		currentContent: result.styleRef,
	})
})
