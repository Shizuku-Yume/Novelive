import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createCrewToolContextFactory } from '../../../packages/creator/src/app/host/crew-bridge'
import { createConfigStore } from '../../../packages/creator/src/config'
import {
	createAttempt,
	failAttempt,
} from '../../../packages/creator/src/domain/assets'
import {
	ExecutionStore,
	startModelRequest,
	unverifiedImageRequests,
} from '../../../packages/creator/src/domain/execution'
import type { DomainProject } from '../../../packages/creator/src/domain/project'
import {
	imageQuotaPause,
	resumeImageQuota,
} from '../../../packages/creator/src/models'
import {
	bindDecision,
	prepareVisualResult,
	replayScenario,
} from '../../fixtures/crew-decisions'
import { kernelSse, textSse } from '../../fixtures/kernel-sse'
import { createTestCipher } from '../../fixtures/test-cipher'
import {
	assistant,
	chapterId,
	failure,
	pending,
	picture,
	plan,
	scene,
	start,
	volumeId,
	workId,
} from '../../fixtures/v8-k6'

async function offlineImages(
	project: DomainProject,
	mode: 'record' | 'strict',
	onSend: () => number,
	onResume: () => void,
	code = 'insufficient_quota',
	refuseAt = 1,
) {
	const config = createConfigStore(project.root, createTestCipher(), true)
	await config.update({
		models: {
			image: {
				baseUrl: 'https://quota-workflow.invalid/v1',
				apiKey: 'offline',
				model: 'seedream-4.5',
				retries: 0,
			},
		},
	})
	const connection = await config.resolveImageModel()
	resumeImageQuota(connection)
	const png = (await picture('teal')).toString('base64')
	let resumed = false
	return {
		offlineTurn: chapterTurn,
		readCrewConfig: async () => ({ models: { image: { concurrency: 1 } } }),
		readImagePause: async () => imageQuotaPause(connection)?.message,
		resumeImageQuota: async () => {
			resumeImageQuota(connection)
			resumed = true
			onResume()
		},
		toolContextFactory: createCrewToolContextFactory({
			config,
			strictReplayOptions: () => ({
				mode,
				directory: join(
					project.root,
					'..',
					'..',
					resumed ? 'resumed-images' : 'quota-images',
				),
				onReplay: async () => {
					onSend()
				},
				fetch: async () => {
					if (onSend() !== refuseAt)
						return Response.json({ data: [{ b64_json: png }] })
					if (code === 'bad_gateway')
						return new Response('Bad Gateway', { status: 502 })
					return Response.json(
						{
							error: {
								code,
								type: 'rate_limit_error',
								message: 'Service refused this request.',
							},
						},
						{ status: 429 },
					)
				},
			}),
		}),
	}
}

function chapterTurn(n: number, raw: string) {
	const { messages } = JSON.parse(raw)
	const system = String(messages[0].content)
	const text = JSON.stringify(messages.at(-1).content)
	if (messages.at(-1).role === 'tool') return textSse('已交付。')
	if (system.includes('Writer notes')) return textSse('备料：庭院雨声。')
	if (system.includes('Writer）'))
		return textSse(
			'scene 雨中庭院\nsource p0001-p0001\n\n: 灯下，雨声渐远。 #aaaa',
		)
	const chapter = text.includes('（ch-2）') ? 'ch-2' : chapterId
	if (text.includes('请审校章节'))
		return kernelSse('review_submit', {
			chapterId: chapter,
			verdict: 'pass',
			summary: '与原文一致。',
			issues: [],
		})
	if (text.includes('舞台分镜调度')) {
		const id = chapter === chapterId ? 'cg-rain' : 'cg-bridge'
		return kernelSse('art_direct', {
			chapterId: chapter,
			summary: '雨夜用庭院远景交代环境。',
			scenes: [
				{
					sceneId: /--- 场景 ([0-9a-f]{8})/.exec(text)?.[1],
					directives: [{ atLineId: 'aaaa', op: 'cg', asset: id }],
					aftermath: [{ lineId: 'aaaa', mode: 'end' }],
					newAssets: [
						{ id, kind: 'cg', name: '庭院', description: `雨夜庭院 ${id}` },
					],
				},
			],
		})
	}
	if (text.includes('主视觉样张'))
		return kernelSse('art_paint', {
			assetId: 'main_visual',
			kind: 'main-visual',
			subject: '雨中庭院',
			pose: '沿桥缓行',
			mood: '安静',
		})
	return assistant(n, raw)
}

for (const initial of [true, false])
	it(`W2 · ${initial ? '主视觉' : '章节出图'}额度暂停，后章审稿分镜照常交付，继续只补未交付画面`, () => {
		let sent = 0
		let resumes = 0
		return replayScenario(
			async (h, p) => {
				if (!initial)
					await prepareVisualResult({ project: p, workId, volumeId })
				await h.call('workflow.applyPreset', { workId, preset: 'full_auto' })
				await h.call('workflow.update', {
					workId,
					scopeKind: 'work',
					steps: [
						{
							stepId: 'outline',
							role: 'archivist',
							batchingMode: initial
								? 'write_volume_then_paint'
								: 'chapter_by_chapter',
							enabled: true,
							gate: 'auto',
						},
						{
							stepId: 'first_chapter_visual',
							role: 'painter',
							enabled: true,
							gate: 'auto',
						},
						{
							stepId: 'chapter_write',
							role: 'writer',
							enabled: true,
							gate: 'auto',
						},
						{
							stepId: 'chapter_review',
							role: 'reviewer',
							enabled: true,
							gate: 'auto',
						},
						{
							stepId: 'chapter_direct',
							role: 'director',
							enabled: true,
							gate: 'auto',
						},
						{
							stepId: 'chapter_paint',
							role: 'painter',
							enabled: true,
							gate: 'auto',
							failurePolicy: 'stop_and_wait',
						},
						{
							stepId: 'chapter_inspect',
							role: 'art_supervisor',
							enabled: false,
							gate: 'auto',
						},
						{
							stepId: 'ch1_playtest',
							role: 'producer',
							enabled: true,
							gate: 'auto',
						},
					],
				})
				const queue = await start(h)
				expect(queue.entries[0], JSON.stringify(queue)).toMatchObject({
					state: 'needs_attention',
					reason: expect.stringContaining('额度'),
				})
				expect(resumes).toBe(0)
				expect(sent).toBe(1)
				if (!initial) {
					const review = h.requests.find((raw) =>
						JSON.stringify(JSON.parse(raw).messages.at(-1)).includes(
							'请审校章节「雨中庭院 2」',
						),
					)
					expect(review).toContain('@cg cg-rain')
				}
				const steps = p.database.prepare(
					'SELECT step_id, status FROM workflow_step_state WHERE work_id=? AND scope_id=?',
				)
				for (const id of [chapterId, 'ch-2']) {
					const statuses = Object.fromEntries(
						steps.all(workId, id).map((s) => [s.step_id, s.status]),
					)
					expect(statuses).toMatchObject({
						chapter_write: 'completed',
						chapter_review: 'completed',
						chapter_direct: 'completed',
						chapter_paint: 'failed',
					})
					expect(statuses.chapter_publish).toBeUndefined()
					expect(p.store.getChapter(workId, id)?.published).toBe(false)
				}
				expect(unverifiedImageRequests(p, workId).size).toBe(0)
				expect(
					p.database
						.prepare(
							"SELECT target_id, state FROM model_request WHERE target_id GLOB 'cg-*' OR target_id='main_visual'",
						)
						.all(),
				).toEqual([
					{ target_id: initial ? 'main_visual' : 'cg-rain', state: 'rejected' },
				])
				const before = h.requests.length
				await h.call('crew.resume', { workId, retryFailed: !initial })
				const done = await h.idle()
				expect(done.entries[0], JSON.stringify(done)).toMatchObject({
					state: 'done',
				})
				expect(resumes).toBe(1)
				expect(sent).toBe(initial ? 4 : 3)
				expect(
					(await h.call('crew.items', { workId, status: 'open' })).items.filter(
						(i) => i.sourceKind === 'asset_failure',
					),
				).toEqual([])
				for (const id of [chapterId, 'ch-2'])
					expect(p.store.getChapter(workId, id)?.published).toBe(true)
				for (const id of ['cg-bridge', 'cg-rain'])
					expect(p.store.getAsset(workId, id)?.status).toBe('drawn')
				expect(
					h.requests
						.slice(before)
						.filter((raw) =>
							/请审校章节|舞台分镜调度/.test(
								JSON.stringify(JSON.parse(raw).messages.at(-1)),
							),
						),
				).toEqual([])
			},
			async (project, _b, mode) => {
				resumes = 0
				sent = 0
				const refusal = Promise.withResolvers<void>()
				const provider = await offlineImages(
					project,
					mode,
					() => {
						refusal.resolve()
						return ++sent
					},
					() => resumes++,
				)
				if (initial) return provider
				// 逐章模式会提前写下一章。等上一章请求发出再读章末，确保录制与回放
				// 的审稿输入都包含刚写入的 @cg，而不是碰巧读到分镜前的版本。
				const factory = provider.toolContextFactory
				provider.toolContextFactory = async (ctx) => {
					if (
						ctx.role === 'writer' &&
						ctx.project.store.getSession(ctx.sessionId)?.anchorId === 'ch-2'
					)
						await refusal.promise
					return factory(ctx)
				}
				return provider
			},
		)
	})

it('W2/S20 · 额度拒绝不越过章末确认，补图发布且创作者确认后才制作第二章', () => {
	let sent = 0
	let resumes = 0
	return replayScenario(
		async (h, p) => {
			pending(p, 'cg-rain')
			await scene(p, '@cg cg-rain\n: 雨落。 #aaaa')
			await plan(h, p)
			await h.call('workflow.update', {
				workId,
				scopeKind: 'chapter',
				scopeId: chapterId,
				steps: [
					{
						stepId: 'chapter_publish',
						role: 'producer',
						enabled: true,
						gate: 'auto',
						pauseAfter: true,
						pauseNote: '核对句尾',
					},
				],
			})
			await h.call('workflow.update', {
				workId,
				scopeKind: 'chapter',
				scopeId: 'ch-2',
				steps: [
					{
						stepId: 'chapter_write',
						role: 'writer',
						enabled: true,
						gate: 'auto',
					},
				],
			})
			const second = p.database.prepare(
				"SELECT status FROM workflow_step_state WHERE work_id=? AND scope_id='ch-2' AND step_id='chapter_write'",
			)
			const queue = await start(h)
			expect(queue.entries[0]).toMatchObject({
				state: 'needs_attention',
				reason: expect.stringContaining('额度'),
			})
			expect(sent).toBe(1)
			expect(second.get(workId)).toBeUndefined()
			expect(p.store.getChapter(workId, chapterId)?.published).toBe(false)
			expect(p.store.getChapter(workId, 'ch-2')?.published).toBe(false)
			await h.call('crew.resume', { workId })
			await h.idle()
			expect(resumes).toBe(1)
			expect(sent).toBe(2)
			expect(p.store.getChapter(workId, chapterId)?.published).toBe(true)
			expect(second.get(workId)).toBeUndefined()
			const checkpoint = (await h.item()).decisionRef
			expect(checkpoint).toMatchObject({
				decisionKind: 'checkpoint',
				target: { chapterId },
			})
			await h.call('session.proposal.resolve', bindDecision(checkpoint))
			await h.idle()
			expect(second.get(workId)?.status).toBe('completed')
			expect(p.store.getChapter(workId, 'ch-2')?.published).toBe(true)
			expect(sent).toBe(2)
		},
		(project, _b, mode) => {
			sent = 0
			resumes = 0
			return offlineImages(
				project,
				mode,
				() => ++sent,
				() => resumes++,
			)
		},
	)
})

it('W2 · 同批一张已返回下载地址、另一张额度拒绝，后章换通道时共享图只续下载', () => {
	let methods: string[] = []
	let switched = false
	return replayScenario(
		async (h, p) => {
			p.store.upsertAsset({
				workId,
				assetId: 'cg-a',
				kind: 'cg',
				scopeId: workId,
				scopeLevel: 'work',
				status: 'pending',
				filePath: 'assets/cg-a.webp',
				metadata: { description: '两章共用的雨夜庭院' },
			})
			pending(p, 'cg-b')
			await scene(p, '@cg cg-a\n: 雨落。 #aaaa\n@cg cg-b\n: 风起。 #bbbb')
			await scene(p, '@cg cg-a\n: 天晴。 #cccc', 'ch-2')
			await plan(h, p)
			const queue = await start(h)
			expect(queue.entries[0].reason).toContain('额度')
			expect(switched).toBe(true)
			expect(methods).toEqual(['POST', 'GET', 'POST', 'GET'])
			expect(
				p.database
					.prepare(
						"SELECT target_id,state FROM model_request WHERE target_id GLOB 'cg-*' ORDER BY rowid",
					)
					.all(),
			).toEqual([
				{ target_id: 'cg-a', state: 'delivered' },
				{ target_id: 'cg-b', state: 'rejected' },
			])
			expect(p.store.getAsset(workId, 'cg-a')?.status).toBe('drawn')
			expect(p.store.getChapter(workId, chapterId)?.published).toBe(false)
			expect(p.store.getChapter(workId, 'ch-2')?.published).toBe(true)
		},
		async (project, _b, mode) => {
			methods = []
			switched = false
			const config = createConfigStore(project.root, createTestCipher(), true)
			const image = {
				baseUrl: 'https://shared-gallery.invalid/v1',
				apiKey: 'offline',
				model: 'seedream-4.5',
				retries: 0,
			}
			await config.update({ models: { image } })
			resumeImageQuota(image)
			const png = await picture('olive')
			return {
				offlineTurn: assistant,
				readCrewConfig: async () => ({ models: { image: { concurrency: 1 } } }),
				readImagePause: async () => {
					if (!switched && imageQuotaPause(image)) {
						switched = true
						await config.update({
							models: {
								image: {
									...image,
									baseUrl: 'https://second-gallery.invalid/v1',
								},
							},
						})
					}
					return imageQuotaPause(await config.resolveImageModel())?.message
				},
				toolContextFactory: createCrewToolContextFactory({
					config,
					strictReplayOptions: () => ({
						mode,
						directory: join(
							project.root,
							'..',
							'..',
							switched ? 'second-gallery' : 'first-gallery',
						),
						onReplay: async (req) => {
							methods.push(req.method)
						},
						fetch: async (input, init) => {
							const { method } = new Request(input, init)
							methods.push(method)
							if (method === 'GET')
								return switched
									? new Response(new Uint8Array(png), {
											headers: { 'content-type': 'image/png' },
										})
									: new Response(null, { status: 404 })
							return methods.length === 1
								? Response.json({
										data: [{ url: 'https://shared-gallery.invalid/paid.png' }],
									})
								: Response.json(
										{
											error: {
												code: 'insufficient_quota',
												message: 'Quota exhausted.',
											},
										},
										{ status: 429 },
									)
						},
					}),
				}),
			}
		},
	)
})

it('W2 · 同批先交付再遇额度拒绝：排队的图没有请求收据，继续不重画已交付图', () => {
	let sent = 0
	let resumes = 0
	return replayScenario(
		async (h, p) => {
			const ids = ['cg-a', 'cg-b', 'cg-c']
			for (const id of ids) pending(p, id)
			await scene(
				p,
				'@cg cg-a\n: 雨落。 #aaaa\n@cg cg-b\n: 风起。 #bbbb\n@cg cg-c\n: 天晴。 #cccc',
			)
			await plan(h, p)
			const queue = await start(h)
			expect(queue.entries[0].reason).toContain('没有提供恢复时间')
			expect(sent).toBe(2)
			const rows = p.database
				.prepare(
					"SELECT target_id, state FROM model_request WHERE target_id GLOB 'cg-*' ORDER BY rowid",
				)
				.all()
			expect(rows.map((row) => row.state)).toEqual(['delivered', 'rejected'])
			expect(
				p.database
					.prepare(
						"SELECT count(*) AS n FROM asset_attempt WHERE asset_id GLOB 'cg-*'",
					)
					.get()?.n,
			).toBe(2)
			const good = String(rows[0].target_id)
			const original = p.store.getAsset(workId, good)?.currentContent
			expect(original).toBeTruthy()
			expect(p.store.getChapter(workId, chapterId)?.published).toBe(false)
			expect(
				p.database
					.prepare('SELECT 1 FROM asset WHERE placeholder_ref IS NOT NULL')
					.get(),
			).toBeUndefined()
			await h.restart()
			await h.idle()
			expect(sent).toBe(2)
			expect(resumes).toBe(0)
			await h.call('crew.resume', { workId })
			const result = await h.idle()
			expect(result.entries[0].state, JSON.stringify(result)).toBe('done')
			expect(resumes).toBe(1)
			expect(sent).toBe(4)
			expect(p.store.getAsset(workId, good)?.currentContent).toEqual(original)
			for (const id of ids)
				expect(p.store.getAsset(workId, id)?.status).toBe('drawn')
			expect(
				(await h.call('crew.items', { workId, status: 'open' })).items.filter(
					(i) => i.sourceKind === 'asset_failure',
				),
			).toEqual([])
		},
		(project, _b, mode) => {
			sent = 0
			resumes = 0
			return offlineImages(
				project,
				mode,
				() => ++sent,
				() => resumes++,
				'insufficient_quota',
				2,
			)
		},
	)
})

it('502 没有回执：单槽继续画同章下一张和后章，不暂停、不自动重发', () => {
	let sent = 0
	let resumes = 0
	return replayScenario(
		async (h, p) => {
			pending(p, 'cg-a')
			pending(p, 'cg-b')
			pending(p, 'cg-c', 'ch-2')
			await scene(p, '@cg cg-a\n: 雨。 #aaaa\n@cg cg-b\n: 风。 #bbbb')
			await scene(p, '@cg cg-c\n: 晴。 #cccc', 'ch-2')
			await plan(h, p)
			const queue = await start(h)
			const { item } = await failure(h, 'cg-a')
			if (!item.imageDeliveryUnknown) throw new Error('缺少原图确认入口')
			const { requestKey, executionId } = item.imageDeliveryUnknown
			const request = () => h.call('crew.item', { workId, itemId: requestKey })
			expect(await request()).toMatchObject({
				status: 'open',
				target: { id: executionId },
				actions: ['retry'],
			})
			expect(
				(await h.call('crew.items', { workId })).items.some(
					(i) => i.itemId === requestKey,
				),
			).toBe(false)
			expect(queue.entries[0].resumeRefs).toMatchObject([
				{
					...item.imageDeliveryUnknown,
					reason: 'no_receipt',
					requestKind: 'image',
				},
			])
			expect(
				p.database
					.prepare(
						"SELECT target_id,state FROM model_request WHERE target_id GLOB 'cg-*' ORDER BY rowid",
					)
					.all(),
			).toEqual([
				{ target_id: 'cg-a', state: 'unknown' },
				{ target_id: 'cg-b', state: 'delivered' },
				{ target_id: 'cg-c', state: 'delivered' },
			])
			expect(p.store.getChapter(workId, 'ch-2')?.published).toBe(true)
			expect(sent).toBe(3)
			expect(resumes).toBe(0)
			await h.restart()
			await h.call('crew.resume', { workId, retryFailed: true })
			await h.idle()
			expect(sent).toBe(3)
			expect((await request()).status).toBe('open')
			await h.call('crew.request.retry', {
				workId,
				...item.imageDeliveryUnknown,
			})
			await h.idle()
			expect(sent).toBe(4)
			expect((await request()).status).toBe('resolved')
			expect(p.store.getAsset(workId, 'cg-a')?.status).toBe('drawn')
		},
		(project, _, mode) => {
			sent = 0
			resumes = 0
			return offlineImages(
				project,
				mode,
				() => ++sent,
				() => resumes++,
				'bad_gateway',
			)
		},
	)
})

it('W2 · 单次普通限流不暂停后章，原样重试只重新发送失败的那一张', () => {
	let sent = 0
	let resumes = 0
	return replayScenario(
		async (h, p) => {
			const asset = pending(p, 'cg-rain')
			// 断电时旧版核对授权已落盘，但对应的旧失败卡尚未收起。
			const input = {
				assetId: asset.assetId,
				assetRevision: asset.revision,
				upstreamResultRefs: [],
				usage: 'cg',
				description: '旧稿',
				planRevision: 'old',
			}
			const request = startModelRequest(p, {
				workId,
				targetId: asset.assetId,
				inputRef: input,
			})
			request.accept('receipt')
			request.interrupt('原请求未交付')
			const old = createAttempt(p, {
				workId,
				assetId: asset.assetId,
				requestKey: request.requestKey,
				input,
			})
			failAttempt(p, old, '旧版未交付', 'unknown')
			new ExecutionStore(p).deliver(old.executionId, old.attemptId)
			p.database
				.prepare(
					'UPDATE model_request SET retry_approved_at=? WHERE request_key=?',
				)
				.run(Date.now(), request.requestKey)
			p.store.updateAssetStatus(workId, asset.assetId, 'pending', {
				bumpRevision: true,
			})
			pending(p, 'cg-bridge', 'ch-2')
			await scene(p, '@cg cg-rain\n: 雨落。 #aaaa')
			await scene(p, '@cg cg-bridge\n: 天晴。 #bbbb', 'ch-2')
			await plan(h, p)
			const queue = await start(h)
			expect(queue.entries[0].reason).not.toContain('额度')
			expect(sent).toBe(2)
			expect(resumes).toBe(0)
			const good = p.store.getAsset(workId, 'cg-bridge')?.currentContent
			expect(good).toBeTruthy()
			const open = (await h.call('crew.items', { workId, status: 'open' }))
				.items
			expect(
				open.filter(
					(i) =>
						i.sourceKind === 'asset_failure' && i.target.id === asset.assetId,
				),
			).toMatchObject([{ target: { revision: asset.revision + 1 } }])
			const { binding } = await failure(h, 'cg-rain')
			expect(binding.failedAttemptId).not.toBe(old.attemptId)
			await h.call('workflow.asset.retry', { ...binding, mode: 'same' })
			await h.idle()
			expect(resumes).toBe(1)
			expect(sent).toBe(3)
			expect(p.store.getAsset(workId, 'cg-bridge')?.currentContent).toEqual(
				good,
			)
			expect(p.store.getAsset(workId, 'cg-rain')?.status).toBe('drawn')
		},
		(project, _b, mode) => {
			sent = 0
			resumes = 0
			return offlineImages(
				project,
				mode,
				() => ++sent,
				() => resumes++,
				'rate_limited',
			)
		},
	)
})
