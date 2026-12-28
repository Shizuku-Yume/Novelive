import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatVersion, projectFiles } from '@novelive/format/model'
import sharp from 'sharp'
import { assert, expect, it, vi } from 'vitest'
import {
	directionIllustration,
	type IllustrationContext,
	IllustrationPaused,
	painterRevision,
	sampleDrawing,
} from '../../../packages/creator/src/app/handlers/illustration'
import { createPictureRenderer } from '../../../packages/creator/src/app/host/picture'
import { createConfigStore } from '../../../packages/creator/src/config'
import type { DirectionNeed } from '../../../packages/creator/src/contract/direction'
import {
	ConcurrentAssetPool,
	requestExplicitRetry,
} from '../../../packages/creator/src/crew'
import {
	contentRefForBytes,
	getAssetCandidate,
	listAssetCandidates,
} from '../../../packages/creator/src/domain/assets'
import {
	checkDirectionDraft,
	directionContext,
} from '../../../packages/creator/src/domain/direction'
import { putDraft } from '../../../packages/creator/src/domain/drafts'
import {
	readModelRequest,
	startModelRequest,
	unverifiedImageRequests,
} from '../../../packages/creator/src/domain/execution'
import { DomainProject } from '../../../packages/creator/src/domain/project'
import {
	illustrateSample,
	openSample,
	runSample,
} from '../../../packages/creator/src/domain/sample'
import { indexImportedSource } from '../../../packages/creator/src/domain/source'
import { quoteSpend } from '../../../packages/creator/src/infra/usage'
import { imageChannel } from '../../../packages/creator/src/models/image/channel'
import { makeProject } from '../../fixtures/crew-decisions'
import { createTestCipher } from '../../fixtures/test-cipher'
import { ref, scene, sceneId } from '../../fixtures/v8-k6'
import { scope, series, work } from '../../fixtures/work-packages/series'

const { workId, volumeId } = scope
const [chapterId] = work.chapterIds
async function openProject(dir: string) {
	const project = await DomainProject.create(join(dir, 'book'), {
		...series,
		formatVersion,
	})
	project.store.upsertWork({ workId, volumeId, title: work.title })
	project.store.upsertChapter({
		workId,
		volumeId,
		chapterId,
		title: '下雨',
		seq: 1,
	})
	return project
}
const picture = (background: string) =>
	sharp({ create: { width: 160, height: 90, channels: 3, background } })
		.png()
		.toBuffer()

const need: DirectionNeed = {
	kind: 'cg',
	assetId: 'cg-rain',
	baseAssetId: 'cg-dry',
	characters: ['lin'],
	name: '雨中庭院',
	description: '阿凛撑开伞。',
	reason: '原画是晴天。',
	lineIds: ['aaaa'],
}
const taskId = 'sample:rain'
const signal = new AbortController().signal
const approve = async () => undefined

it('样片绘制途中额度暂停：保留已付费图，未发送的图仍可单独确认', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'nl-sample-quota-'))
	try {
		using project = await openProject(dir)
		const id = { workId, chapterId }
		const title = '雨夜'
		await project.write(projectFiles.work(volumeId, workId), {
			...work,
			formatVersion,
		})
		await project.write(projectFiles.chapter({ ...id, volumeId }), {
			formatVersion,
			chapterId,
			title,
			sceneIds: [],
			cg: [],
			paragraphIds: ['p0001'],
		})
		indexImportedSource(project.database, [
			{
				workId,
				volumeId,
				chapters: [
					{
						chapterId,
						title,
						paragraphs: [{ id: 'p0001', text: '下雨了。' }],
					},
				],
			},
		])
		const cache = async (path: string) => path
		const defaults = async () => undefined
		const open = () => openSample(project, id, undefined, cache)
		const { revision } = await open()
		const { sampleId } = await runSample(
			project,
			{ ...id, revision, sourceIds: ['p0001'] },
			signal,
			defaults,
			cache,
			async () => ({
				beforeText: '',
				afterText: 'scene 雨夜\nsource p0001\n\nlin as 林: 下雨了。 #aaaa',
				diff: '',
				validation: { ok: true, issues: [] },
			}),
		)
		const { art } = await illustrateSample(
			project,
			{ ...id, sampleId },
			signal,
			defaults,
			cache,
		)
		assert(art)
		let pause: string | undefined
		let calls = 0
		const assetPool = new ConcurrentAssetPool(1)
		const ctx: IllustrationContext = {
			ensureScheduler: () => ({ assetPool }),
			deps: {
				readImagePause: async () => pause,
				async drawPicture(_project, _work, { sample }) {
					assert(sample)
					sample.onDispatch()
					calls++
					pause = '额度已用完'
					return picture('blue')
				},
			},
		}
		const drawing = sampleDrawing(
			ctx,
			project,
			workId,
			await painterRevision(ctx),
			signal,
		)
		await expect(
			illustrateSample(
				project,
				{
					...id,
					sampleId,
					revision: art.revision,
					assetIds: art.targets.map((t) => t.assetId),
					imageRequests: 2,
				},
				signal,
				defaults,
				cache,
				drawing,
			),
		).rejects.toBeInstanceOf(IllustrationPaused)
		expect(calls).toBe(1)
		expect((await open()).latest?.art?.targets).toMatchObject([
			{ status: 'ready', drawn: true },
			{ status: 'missing', drawn: false },
		])
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

it('确认后改绘图连接、额度暂停或基准图变动均不发送；画面含基准图和人物参考，只交付为私有候选', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'nl-illustration-'))
	try {
		using project = await openProject(dir)
		const chapter = project.store.getChapter(workId, chapterId)
		assert(chapter)
		const base = await picture('red')
		const person = await picture('blue')
		const paths = ['assets/dry.webp', 'assets/lin.webp']
		await project.writeFile(paths[0], base)
		await project.writeFile(paths[1], person)
		await project.write(
			projectFiles.assetRegistry({ level: 'work', workId, volumeId }),
			{
				formatVersion,
				entries: [
					{
						id: 'cg-dry',
						type: 'cg',
						path: paths[0],
						aliases: [],
						status: 'drawn',
					},
					{
						id: 'lin/coat/neutral',
						type: 'character',
						path: paths[1],
						aliases: [],
						status: 'drawn',
					},
				],
			},
		)
		const config = createConfigStore(project.root, createTestCipher(), true)
		await config.update({
			models: {
				image: {
					model: 'offline-image',
					baseUrl: 'https://offline.invalid/v1',
					apiKey: 'offline-only',
					family: 'openai',
				},
			},
		})
		const requests: Request[] = []
		const drawPicture = createPictureRenderer(config, () => ({
			mode: 'record',
			directory: join(dir, 'pictures'),
			fetch: async (input, init) => {
				requests.push(new Request(input, init))
				return Response.json({ data: [{ b64_json: base.toString('base64') }] })
			},
		}))
		let pause: string | undefined
		const assetPool = new ConcurrentAssetPool(1)
		const ctx = {
			deps: { drawPicture, readImagePause: async () => pause },
			ensureScheduler: () => ({ assetPool }),
		}
		const art = await directionIllustration(ctx, project, chapter, need)
		const pin = await painterRevision(ctx)
		pause = '额度已用完'
		await expect(art.draw(taskId, pin, signal, approve)).rejects.toBeInstanceOf(
			IllustrationPaused,
		)
		pause = undefined
		await expect(
			art.draw(taskId, pin, signal, async () => {
				await config.update({
					models: { image: { baseUrl: 'https://other.invalid/v1' } },
				})
				return undefined
			}),
		).rejects.toMatchObject({ code: 'conflict' })
		const current = await painterRevision(ctx)
		await expect(art.draw(taskId, pin, signal, approve)).rejects.toMatchObject({
			code: 'conflict',
		})
		await project.writeFile(paths[0], person)
		await expect(
			art.draw(taskId, current, signal, approve),
		).rejects.toMatchObject({ code: 'conflict' })
		expect(requests).toHaveLength(0)
		await project.writeFile(paths[0], base)
		await art.draw(taskId, current, signal, approve)
		expect(requests).toHaveLength(1)
		const form = await requests[0].formData()
		expect(
			[...form.values()].filter((part) => typeof part !== 'string'),
		).toHaveLength(2)
		const key = requests[0].headers.get('x-client-request-id')
		assert(key)
		const result = readModelRequest(project, key)
		assert(result?.resultRef)
		expect(result.state).toBe('delivered')
		expect(
			getAssetCandidate(project, result.resultRef, 'sample'),
		).toMatchObject({
			workId,
			assetId: need.assetId,
			targetRevision: 0,
			state: 'pending',
			baseAssetId: need.baseAssetId,
			baseRef: contentRefForBytes(paths[0], base),
		})
		expect(listAssetCandidates(project, workId, need.assetId)).toEqual([])
		expect(project.store.getAsset(workId, need.assetId)).toBeFalsy()
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

it.each(['draft', 'connection'] as const)(
	'排队等待绘图时修改 %s：不发送、不计费、不再次消费重试批准',
	async (change) => {
		const dir = await mkdtemp(join(tmpdir(), 'nl-dispatch-'))
		try {
			using project = await makeProject(join(dir, 'book'), ref.workId, 2)
			await scene(project, ': 雨停了。 #aaaa\n: 天晴了。 #bbbb')
			const chapter = project.store.getChapter(ref.workId, ref.chapterId)
			assert(chapter)
			const nvs = (
				await project.readFile(projectFiles.scene(ref, sceneId))
			).toString()
			const input = {
				...ref,
				sceneId,
				baseRevision: chapter.revision,
				fromLineId: 'aaaa',
				toLineId: 'bbbb',
				scenes: [{ sceneId, sourceIds: ['p0001'], nvs }],
			}
			const checkBasis = async () => {
				const { selection, saved } = await directionContext(project, input)
				return () => checkDirectionDraft(project, selection, saved)
			}
			const previous = startModelRequest(project, {
				workId: ref.workId,
				taskId,
				targetId: need.assetId,
				inputRef: {
					assetId: need.assetId,
					assetRevision: 0,
					upstreamResultRefs: [],
				},
			})
			previous.interrupt('原请求未交付')
			const authorize = vi.fn(async () => {
				const checkDraft = await checkBasis()
				checkDraft()
				await requestExplicitRetry(project, {
					workId: ref.workId,
					requestKey: previous.requestKey,
					executionId: previous.executionId,
				})
				return previous.requestKey
			})
			const config = createConfigStore(project.root, createTestCipher(), true)
			await config.update({
				models: {
					image: {
						model: `queued-${change}`,
						baseUrl: 'https://offline.invalid/v1',
						apiKey: 'offline-only',
						family: 'openai',
					},
				},
			})
			const queued = Promise.withResolvers<void>()
			const release = Promise.withResolvers<void>()
			const provider = vi.fn(async () => Response.json({}, { status: 400 }))
			const drawPicture = createPictureRenderer(config, () => ({
				mode: 'record',
				directory: join(dir, 'pictures'),
				fetch: provider,
				async spend(request, send) {
					if (change === 'connection') {
						queued.resolve()
						await release.promise
					}
					return send(request, await quoteSpend(request))
				},
			}))
			const assetPool = new ConcurrentAssetPool(1)
			const ctx = {
				deps: { drawPicture },
				ensureScheduler: () => ({ assetPool }),
			}
			const art = await directionIllustration(ctx, project, chapter, {
				...need,
				baseAssetId: undefined,
			})
			const image = await config.resolveImageModel()
			const channel = imageChannel(image)
			const blockers =
				change === 'draft'
					? Array.from({ length: 4 }, () =>
							channel.run(image, undefined, () => release.promise),
						)
					: []
			const run = channel.run.bind(channel)
			using spy = vi
				.spyOn(channel, 'run')
				.mockImplementation((config, signal, send) => {
					const result = run(config, signal, send)
					if (change === 'draft') queued.resolve()
					return result
				})
			const drawing = art.draw(
				taskId,
				await painterRevision(ctx),
				signal,
				authorize,
				checkBasis,
			)
			try {
				await Promise.race([queued.promise, drawing])
				if (change === 'draft') {
					putDraft(project, {
						workId: ref.workId,
						kind: 'script',
						ownerId: ref.chapterId,
						baseRevision: chapter.revision,
						content: {
							scenes: [
								{ ...input.scenes[0], nvs: nvs.replace('雨停了', '又下雨了') },
							],
						},
					})
				} else {
					await config.update({
						models: { image: { baseUrl: 'https://other.invalid/v1' } },
					})
				}
			} finally {
				release.resolve()
				await Promise.all(blockers)
			}
			await expect(drawing).rejects.toMatchObject({ code: 'conflict' })
			expect(spy).toHaveBeenCalledOnce()
			expect(authorize).toHaveBeenCalledOnce()
			expect(provider).not.toHaveBeenCalled()
			expect(
				project.database
					.prepare('SELECT state FROM model_request WHERE request_key != ?')
					.all(previous.requestKey),
			).toEqual([{ state: 'rejected' }])
			expect(project.database.prepare('SELECT * FROM usage').all()).toEqual([])
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	},
)
it('已付费候选写入回滚后不得重发；核对该请求并明确批准后只接续一次', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'nl-illustration-tx-'))
	try {
		using project = await openProject(dir)
		const chapter = project.store.getChapter(workId, chapterId)
		assert(chapter)
		const sent: string[] = []
		const assetPool = new ConcurrentAssetPool(1)
		const ctx: IllustrationContext = {
			ensureScheduler: () => ({ assetPool }),
			deps: {
				async drawPicture(_project, _work, { sample }) {
					assert(sample)
					sample.onDispatch()
					sent.push(sample.requestKey)
					return picture('skyblue')
				},
			},
		}
		const art = await directionIllustration(ctx, project, chapter, {
			...need,
			baseAssetId: undefined,
		})
		const pin = await painterRevision(ctx)
		project.database.exec(`CREATE TEMP TRIGGER interrupt_delivery BEFORE UPDATE OF state ON model_request
			WHEN new.state='delivered' BEGIN SELECT RAISE(ABORT, 'disk full'); END`)
		await art.draw(taskId, pin, signal, approve)
		project.database.exec('DROP TRIGGER interrupt_delivery')
		const interrupted = readModelRequest(project, sent[0])
		assert(interrupted)
		expect(interrupted.state).toBe('unknown')
		expect(
			project.database.prepare('SELECT * FROM asset_candidate').all(),
		).toEqual([])
		await expect(art.draw(taskId, pin, signal, approve)).rejects.toMatchObject({
			code: 'conflict',
		})
		expect(sent).toHaveLength(1)
		await art.draw(taskId, pin, signal, async () => {
			await requestExplicitRetry(project, {
				workId,
				requestKey: interrupted.requestKey,
				executionId: interrupted.executionId,
			})
			return interrupted.requestKey
		})
		expect(sent).toHaveLength(2)
		expect(readModelRequest(project, sent[1])?.state).toBe('delivered')
		expect(unverifiedImageRequests(project, workId).has(need.assetId)).toBe(
			false,
		)
		await expect(
			art.draw(taskId, pin, signal, async () => interrupted.requestKey),
		).rejects.toMatchObject({ code: 'conflict' })
		expect(sent).toHaveLength(2)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})
