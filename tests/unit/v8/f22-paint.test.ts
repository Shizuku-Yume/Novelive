import { join } from 'node:path'
import { formatVersion, projectFiles } from '@novelive/format/model'
import sharp from 'sharp'
import { assert, expect, it, vi } from 'vitest'
import {
	persistAgentMessage,
	persistUiCard,
} from '../../../packages/creator/src/agent-runtime'
import { createCrewToolContextFactory } from '../../../packages/creator/src/app/host/crew-bridge'
import { createConfigStore } from '../../../packages/creator/src/config'
import {
	type AssetPoolRunOptions,
	ConcurrentAssetPool,
} from '../../../packages/creator/src/crew'
import { createArtTools } from '../../../packages/creator/src/crew/tools/art'
import { createArtPaintTool } from '../../../packages/creator/src/crew/tools/art/paint'
import { createAbortedRuntimeError } from '../../../packages/creator/src/crew/workflow/recovery'
import {
	getAssetCandidate,
	listAssetCandidates,
} from '../../../packages/creator/src/domain'
import {
	readModelRequest,
	resolveModelRequest,
	unverifiedImageRequests,
} from '../../../packages/creator/src/domain/execution'
import { noChapterModel, replayScenario } from '../../fixtures/crew-decisions'
import { kernelSse, kernelSseTurn, textSse } from '../../fixtures/kernel-sse'
import { createTestCipher } from '../../fixtures/test-cipher'
import {
	adoptStyledCharacter,
	artTransport,
	assistant,
	chapterId,
	paint,
	pending,
	plan,
	ref,
	requireFormalWrite,
	scene,
	sceneId,
	upload,
	volumeId,
	workId,
} from '../../fixtures/v8-k6'
import {
	firstChapterCast,
	offlineOutfitTurn,
} from '../../fixtures/v8-w2/outfits'
import { draft, recorded, writerReply } from '../../fixtures/writer-runtime'

it('局部变体只送指定区域，候选和采用后都保留框外原像素，可按原编号切回', () =>
	replayScenario(async (h, project, _, mode) => {
		const base = 'hall/day'
		const assetId = 'hall/open'
		const change = '把小窗推开一半'
		const pixels = Buffer.alloc(160 * 90 * 3)
		for (let i = 0; i < pixels.length; i++)
			pixels[i] = (i * 37 + (i >> 8)) % 256
		const data = await sharp(pixels, {
			raw: { width: 160, height: 90, channels: 3 },
		})
			.png()
			.toBuffer()
		const write = await h
			.call('bibleAssets.replaceUpload', {
				workId,
				assetId: base,
				anchorId: 'hall',
				kind: 'location',
				targetRevision: 0,
				dataBase64: data.toString('base64'),
			})
			.then(requireFormalWrite)
		const original = await project.readFile(write.asset.filePath)
		const source = await sharp(original).raw().toBuffer()
		await scene(
			project,
			'@bg hall/day\n: 风起了。 #a001\n: 窗子开了。 #a002\n: 窗子关了。 #a003',
		)
		const anchor = {
			workId,
			anchorKind: 'chapter' as const,
			anchorId: chapterId,
		}
		const { session: director } = await h.call('session.open', {
			...anchor,
			role: 'director',
		})
		const tools = createArtTools({
			project,
			workId,
			volumeId,
			role: 'director',
			sessionId: director.sessionId,
		})
		const look = tools.find((t) => t.name === 'assets_read')
		const direct = tools.find((t) => t.name === 'art_direct')
		assert(look && direct)
		look.onModelInput?.(true, [])
		const viewed = await look.execute('look', { action: 'look', ids: [base] })
		const label = viewed.content[0]
		assert(label.type === 'text')
		const contentId = label.text.match(/contentId=([a-f0-9]{64})/)?.[1]
		assert(contentId && contentId === write.currentContent?.contentId)
		const plan = (x: number, id = assetId, revision = contentId) =>
			direct.execute('direct', {
				chapterId,
				summary: '窗户的开合',
				scenes: [
					{
						sceneId,
						directives: [
							{ op: 'bg', asset: id, atLineId: 'a002' },
							{ op: 'bg', asset: base, atLineId: 'a003' },
						],
						newAssets: [
							{
								kind: 'variant',
								id,
								base,
								name: '开窗',
								description: '庭院',
								localEdit: {
									contentId: revision,
									x,
									y: 200,
									width: 250,
									height: 400,
									change,
								},
							},
						],
					},
				],
			})
		expect((await plan(250)).isError).toBe(true)
		look.onModelInput?.(true, [{ toolCallId: 'look', content: [label] }])
		expect((await plan(250)).isError).toBe(true)
		look.onModelInput?.(true, [{ toolCallId: 'look', content: viewed.content }])
		expect((await plan(250, assetId, 'stale')).isError).toBe(true)
		expect((await plan(900)).isError).toBe(true)
		expect((await plan(250, 'other/open')).isError).toBe(true)
		expect(project.store.getAsset(workId, assetId)).toBeFalsy()
		const planned = await plan(250)
		expect(planned.isError, JSON.stringify(planned.content)).not.toBe(true)
		const script = (
			await project.readFile(projectFiles.scene(ref, sceneId))
		).toString()
		expect(script).toContain(
			'@bg hall/open\n: 窗子开了。 #a002\n@bg hall/day\n: 窗子关了。 #a003',
		)
		const { session } = await h.call('session.open', {
			...anchor,
			role: 'painter',
		})
		const { imageEngine, requests } = artTransport(
			project,
			mode,
			() => 'draw',
			async (_, refs) => {
				expect(refs).toHaveLength(1)
				const expected = await sharp(original)
					.extract({ left: 40, top: 18, width: 40, height: 36 })
					.raw()
					.toBuffer()
				expect(await sharp(refs[0].bytes).raw().toBuffer()).toEqual(expected)
			},
		)
		const paint = createArtPaintTool({
			project,
			workId,
			volumeId,
			role: 'painter',
			sessionId: session.sessionId,
			imageEngine,
		})
		const args = {
			assetId,
			kind: 'variant' as const,
			subject: '窗户',
			pose: '向外打开',
			mood: '清晨',
		}
		const painted = await paint.execute('paint', args)
		expect(requests).toEqual([expect.stringContaining(change)])
		expect(painted.details, JSON.stringify(painted.content)).toMatchObject({
			checkPassed: true,
			width: 160,
			height: 90,
		})
		const [candidate] = listAssetCandidates(project, workId, assetId)
		expect(candidate.state).toBe('pending')
		expect(candidate.baseRef?.contentId).toBe(write.currentContent?.contentId)
		const composed = await project.readFile(candidate.filePath)
		const expected = Buffer.from(source)
		for (let row = 18; row < 54; row++)
			expected.fill(
				Buffer.from([89, 141, 183]),
				(row * 160 + 40) * 3,
				(row * 160 + 80) * 3,
			)
		expect((await sharp(composed).raw().toBuffer()).equals(expected)).toBe(true)
		const adopted = await h
			.call('bibleAssets.adoptCandidate', {
				workId,
				assetId,
				candidateId: candidate.candidateId,
				targetRevision: candidate.targetRevision,
			})
			.then(requireFormalWrite)
		expect(
			(await project.readFile(adopted.asset.filePath)).equals(composed),
		).toBe(true)
		expect(
			(await project.readFile(write.asset.filePath)).equals(original),
		).toBe(true)
		await h.call('bibleAssets.replaceUpload', {
			workId,
			assetId: base,
			anchorId: 'hall',
			kind: 'location',
			targetRevision: write.asset.revision,
			dataBase64: (await sharp(data).negate().png().toBuffer()).toString(
				'base64',
			),
		})
		expect((await plan(250, 'hall/again')).isError).toBe(true)
		expect((await paint.execute('changed', args)).isError).toBe(true)
		expect(requests).toHaveLength(1)
	}))

it.each(['edit', 'download', 'retry'] as const)(
	'局部变体：固定画布保留偏心标记，换底图后只取回已付结果（%s）',
	(scenario) =>
		replayScenario(async (h, project, _, mode) => {
			const baseAssetId = 'gate/day',
				assetId = 'gate/open'
			const base = await upload(h, baseAssetId, 'blue', 0, 'location')
			assert(base.currentContent)
			const { contentId } = base.currentContent
			project.store.upsertAsset({
				workId,
				assetId,
				baseAssetId,
				kind: 'variant',
				scopeLevel: 'work',
				scopeId: workId,
				status: 'pending',
				filePath: 'assets/gate/open.webp',
				metadata: {
					locationId: 'gate',
					localEdit: {
						contentId,
						x: 0,
						y: 0,
						width: 225,
						height: 400,
						change: '给门的左边贴一张红纸',
					},
				},
			})
			const { session } = await h.call('session.open', {
				workId,
				role: 'painter',
				anchorKind: 'chapter',
				anchorId: chapterId,
			})
			const context = {
				project,
				workId,
				volumeId,
				role: 'painter' as const,
				sessionId: session.sessionId,
			}
			const config = createConfigStore(project.root, createTestCipher(), true)
			await config.update({
				models: {
					image: {
						baseUrl: 'https://relay.invalid/v1',
						apiKey: 'offline',
						model: 'seedream-4.5',
					},
				},
			})
			const methods: string[] = []
			const draw = async (reopened = false) => {
				const factory = createCrewToolContextFactory({
					config,
					strictReplayOptions: () => ({
						mode,
						directory: join(
							project.root,
							'..',
							'..',
							reopened ? 'resume' : 'images',
						),
						onReplay: async (req, res) => {
							methods.push(req.method)
							res.headers.set('x-request-id', 'req_local')
						},
						fetch: async (input, init) => {
							const request = new Request(input, init)
							methods.push(request.method)
							if (request.method === 'POST') {
								const headers = { 'x-request-id': 'req_local' }
								if (scenario === 'retry')
									return Response.json({ data: [] }, { headers })
								if (scenario === 'download')
									return Response.json(
										{ data: [{ url: 'https://relay.invalid/paid.png' }] },
										{ headers },
									)
								const body = (await request.json()) as {
									image: string[]
									size: string
								}
								const bytes = Buffer.from(body.image[0].split(',')[1], 'base64')
								const { width, height } = await sharp(bytes).metadata()
								expect(`${width}x${height}`).toBe(body.size)
								const pad = Math.floor((width - height) / 2)
								const row = await sharp(bytes)
									.extract({ left: 0, top: 0, width, height: 1 })
									.removeAlpha()
									.raw()
									.toBuffer()
								expect(row[0]).toBe(128)
								expect(row[pad * 3 + 2]).toBeGreaterThan(240)
								const edited = await sharp(bytes)
									.composite([
										{
											left: pad + Math.round(height / 36),
											top: Math.round(height / 3),
											input: {
												create: {
													width: Math.round(height / 9),
													height: Math.round(height / 6),
													channels: 3,
													background: 'red',
												},
											},
										},
									])
									.png()
									.toBuffer()
								return Response.json(
									{ data: [{ b64_json: edited.toString('base64') }] },
									{ headers },
								)
							}
							if (!reopened) return new Response(null, { status: 404 })
							const data = await sharp({
								create: {
									width: 64,
									height: 36,
									channels: 3,
									background: 'red',
								},
							})
								.png()
								.toBuffer()
							return new Response(new Uint8Array(data), {
								headers: { 'content-type': 'image/png' },
							})
						},
					}),
				})
				const { imageEngine } = await factory(context)
				return createArtPaintTool({
					...context,
					imageEngine,
					manualImagePool: new ConcurrentAssetPool(1),
				}).execute('manual', {
					assetId,
					kind: 'variant',
					subject: '门',
					pose: '半开',
					mood: '清晨',
				})
			}
			const initial = await draw()
			if (scenario !== 'edit') {
				expect(initial.details, JSON.stringify(initial.content)).toMatchObject(
					scenario === 'retry'
						? { requestUncertain: true }
						: { localDeliveryPending: true },
				)
				const restarted = await h.restart()
				if (scenario === 'retry') {
					const [point] = restarted.entries[0].resumeRefs
					assert(point.requestKey && point.manualImage)
					await h.call('crew.request.retry', {
						workId,
						executionId: point.executionId,
						requestKey: point.requestKey,
					})
				}
				await upload(h, baseAssetId, 'green', base.asset.revision, 'location')
				const resumed = await draw(true)
				if (scenario === 'retry') {
					expect(resumed.details?.errorMessage).toContain('基准背景已更换')
					expect(methods).toEqual(['POST'])
					return
				}
				expect(methods).toEqual(['POST', 'GET', 'GET'])
				expect(
					resumed.details?.checkPassed,
					JSON.stringify(resumed.content),
				).toBe(true)
			} else
				expect(
					initial.details?.checkPassed,
					JSON.stringify(initial.content),
				).toBe(true)
			const [candidate] = listAssetCandidates(project, workId, assetId)
			expect(candidate.baseRef?.contentId).toBe(contentId)
			const rgb = await sharp(await project.readFile(candidate.filePath))
				.removeAlpha()
				.raw()
				.toBuffer()
			expect(rgb[(15 * 160 + 3) * 3]).toBeGreaterThan(230)
			if (scenario === 'edit')
				expect(rgb[(15 * 160 + 9) * 3 + 2]).toBeGreaterThan(230)
			expect(rgb[(15 * 160 + 36) * 3 + 2]).toBeGreaterThan(230)
		}),
)

it('同一回执的 URL、内嵌图分别成候选，坏图不补发、不重复记账', async () => {
	await replayScenario(async (h, project, _, mode) => {
		const assetId = 'cg-shore'
		pending(project, assetId)
		const { session } = await h.call('session.open', {
			workId,
			role: 'painter',
			anchorKind: 'chapter',
			anchorId: chapterId,
		})
		const config = createConfigStore(project.root, createTestCipher(), true)
		await config.update({
			models: {
				image: {
					baseUrl: 'https://relay.invalid/v1',
					apiKey: 'offline',
					model: 'seedream-4.5',
				},
			},
		})
		const png = (background: string) =>
			sharp({
				create: { width: 16, height: 9, channels: 3, background },
			})
				.png()
				.toBuffer()
		const calls: string[] = []
		const context = {
			project,
			workId,
			volumeId,
			role: 'painter' as const,
			sessionId: session.sessionId,
		}
		const factory = createCrewToolContextFactory({
			config,
			strictReplayOptions: () => ({
				mode,
				directory: join(project.root, '..', '..', 'images'),
				onReplay: async (request) => {
					calls.push(request.method)
				},
				fetch: async (input, init) => {
					const request = new Request(input, init)
					calls.push(request.method)
					if (request.method === 'POST')
						return Response.json({
							data: [
								null,
								{ error: { code: 'failed', message: 'bad' } },
								{ url: 'https://relay.invalid/missing.png' },
								{ b64_json: Buffer.from('not an image').toString('base64') },
								{ url: 'https://relay.invalid/first.png' },
								{ b64_json: (await png('#0000ff')).toString('base64') },
							],
							usage: { input_tokens: 12, output_tokens: 34 },
						})
					return request.url.endsWith('first.png')
						? new Response(new Uint8Array(await png('#ff0000')), {
								headers: { 'content-type': 'image/png' },
							})
						: new Response(null, { status: 404 })
				},
			}),
		})
		const { imageEngine } = await factory(context)
		const tool = createArtPaintTool({
			...context,
			imageEngine,
			targetDimensions: { landscape: { width: 64, height: 36 } },
		})
		const write = project.writeFile.bind(project)
		using staging = vi
			.spyOn(project, 'writeFile')
			.mockImplementation(async (path, bytes, signal) => {
				if (path.endsWith('.3.bytes'))
					throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
				await write(path, bytes, signal)
			})
		const result = await tool.execute('batch', {
			assetId,
			kind: 'cg',
			subject: '河岸',
			pose: '静止',
			mood: '平静',
		})
		expect(staging.mock.calls.some(([path]) => path.endsWith('.3.bytes'))).toBe(
			true,
		)
		expect(result.details?.checkPassed, result.details?.errorMessage).toBe(true)
		expect(calls).toEqual(['POST', 'GET', 'GET'])
		const candidates = listAssetCandidates(project, workId, assetId)
		expect(candidates).toHaveLength(2)
		const [first, second] = candidates
		expect(first.groupId).toBe(second.groupId)
		expect(result.details?.versionId).toBe(first.candidateId)
		expect(result.details?.candidateIds).toEqual([
			first.candidateId,
			second.candidateId,
		])
		const pixels = await Promise.all(
			candidates.map(async (candidate) => {
				expect(candidate.state).toBe('pending')
				return sharp(await project.readFile(candidate.filePath))
					.raw()
					.toBuffer()
			}),
		)
		expect(pixels[0][0]).toBeGreaterThan(240)
		expect(pixels[1][2]).toBeGreaterThan(240)
		expect(
			project.database
				.prepare(`SELECT r.state,r.result_ref,u.image_count,u.input_tokens,u.output_tokens
			FROM model_request r JOIN usage u USING(request_key) WHERE r.target_id=?`)
				.all(assetId),
		).toEqual([
			{
				state: 'delivered',
				result_ref: first.candidateId,
				image_count: 4,
				input_tokens: 12,
				output_tokens: 34,
			},
		])
		expect(
			await project.listDirectory(
				`volumes/${volumeId}/works/${workId}/inputs/image-delivery`,
			),
		).toEqual([])
	})
})

// 屏障放在离线图片传输入口，而不是 painting 事件或领取池槽处。
it('F22：同章三张插画真正同时进入出图；拒绝、未知与成功分开结算', async () => {
	let images: string[], release: PromiseWithResolvers<void>
	await replayScenario(
		async (h, p) => {
			const ids = ['cg-bridge', 'cg-storm', 'cg-tree']
			for (const id of ids) pending(p, id)
			await scene(
				p,
				'@cg cg-bridge\n: 桥。 #aaaa\n@cg cg-storm\n: 雷。 #bbbb\n@cg cg-tree\n: 树。 #cccc',
			)
			await plan(h, p)
			await h.call('crew.start', { workId })
			try {
				await expect.poll(() => images.length, { timeout: 5000 }).toBe(3)
				const rows = p.database
					.prepare(
						"SELECT session_id,request_key FROM asset_attempt WHERE status='painting'",
					)
					.all()
				expect(new Set(rows.map((row) => row.session_id)).size).toBe(3)
				expect(new Set(rows.map((row) => row.request_key)).size).toBe(3)
			} finally {
				release.resolve()
			}
			await h.idle()
			expect(
				p.database
					.prepare(
						'SELECT asset_id,status FROM asset_attempt ORDER BY asset_id',
					)
					.all(),
			).toEqual([
				{ asset_id: 'cg-bridge', status: 'adopted' },
				{ asset_id: 'cg-storm', status: 'unknown' },
				{ asset_id: 'cg-tree', status: 'failed' },
			])
			expect([...unverifiedImageRequests(p, workId).keys()]).toEqual([
				'cg-storm',
			])
			expect(p.store.getAsset(workId, 'cg-bridge')?.currentContent).toBeTruthy()
			expect(listAssetCandidates(p, workId, 'cg-bridge')).toHaveLength(1)
			await h.restart()
			await h.idle()
			expect(images).toHaveLength(3)
		},
		(p, _, mode) => {
			release = Promise.withResolvers<void>()
			const transport = artTransport(
				p,
				mode,
				(prompt) =>
					prompt.includes('cg-storm')
						? 'unknown'
						: prompt.includes('cg-tree')
							? 'refuse'
							: 'draw',
				() => release.promise,
			)
			images = transport.requests
			return { ...transport, offlineTurn: assistant }
		},
	)
})

it('F22：同一人物的两套首章造型并发，分开持久化候选，等待逐张确认', async () => {
	let images: string[], release: PromiseWithResolvers<void>
	await replayScenario(
		async (h, p) => {
			await plan(h, p, { paint: false })
			await h.call('workflow.update', {
				workId,
				scopeKind: 'work',
				steps: [
					...noChapterModel,
					{ stepId: 'outline', role: 'archivist', enabled: true, gate: 'auto' },
					{
						stepId: 'first_chapter_visual',
						role: 'painter',
						enabled: true,
						gate: 'auto',
						confirmCharacters: true,
					},
					{
						stepId: 'ch1_playtest',
						role: 'producer',
						enabled: true,
						gate: 'auto',
					},
				],
			})
			const person = firstChapterCast(true).find((c) => c.id === 'xiaoman')
			assert(person)
			person.costumes?.push({
				id: 'wrap',
				description: '裹着棉被。',
				eventOnly: true,
			})
			await p.write(
				projectFiles.character({ level: 'work', volumeId, workId }, person.id),
				{ formatVersion, entries: [person] },
			)
			await h.call('crew.start', { workId })
			try {
				await expect.poll(() => images.length, { timeout: 5000 }).toBe(2)
			} finally {
				release.resolve()
			}
			await h.idle()
			const ids = ['xiaoman/coat/neutral', 'xiaoman/shirt/neutral']
			expect(
				p.database
					.prepare(
						"SELECT asset_id,status FROM asset_attempt WHERE usage='choose_outfit' ORDER BY asset_id",
					)
					.all(),
			).toEqual(ids.map((asset_id) => ({ asset_id, status: 'candidate' })))
			for (const id of ids) {
				expect(listAssetCandidates(p, workId, id)).toMatchObject([
					{ state: 'pending' },
				])
				expect(p.store.getAsset(workId, id)?.currentContent).toBeFalsy()
			}
			expect(images).toHaveLength(2)
			for (const prompt of images)
				expect(prompt).toContain('front-facing or slight three-quarter view')
		},
		(p, _, mode) => {
			release = Promise.withResolvers<void>()
			const transport = artTransport(
				p,
				mode,
				() => 'draw',
				() => release.promise,
				true,
			)
			images = transport.requests
			return { ...transport, offlineTurn: offlineOutfitTurn }
		},
	)
})

it('立绘听从指定转身，改图与表情只标注实际底图，事件图不带站姿要求', () =>
	replayScenario(async (h, p, _, mode) => {
		const person = firstChapterCast(true).find((c) => c.id === 'xiaoman')
		assert(person)
		const assetId = 'xiaoman/coat/neutral'
		const { currentContent } = await adoptStyledCharacter(
			h,
			p,
			assetId,
			'blue',
			person.id,
		)
		assert(currentContent)
		const { contentId } = currentContent
		person.costumeFacings = [
			{ assetId, contentId: 'old', direction: 'right' },
			{ assetId, contentId, direction: 'left', asymmetric: true },
		]
		await p.write(
			projectFiles.character({ level: 'work', volumeId, workId }, person.id),
			{ formatVersion, entries: [person] },
		)
		const { session } = await h.call('session.open', {
			workId,
			role: 'painter',
			anchorKind: 'chapter',
			anchorId: chapterId,
		})
		const { requests, imageEngine } = artTransport(p, mode)
		const tool = createArtPaintTool({
			project: p,
			workId,
			volumeId,
			sessionId: session.sessionId,
			role: 'painter',
			imageEngine,
		})
		const args = {
			assetId,
			kind: 'character' as const,
			subject: '小满',
			pose: '站在右侧，转身背对观众',
			mood: '平静',
		}
		await tool.execute('turn', {
			...args,
			assetId: 'xiaoman/shirt/neutral',
			baseAssetId: assetId,
			retryNote: '按要求露出衣背',
		})
		await tool.execute('edit', { ...args, change: '把领口改成白色' })
		await tool.execute('smile', {
			...args,
			assetId: 'xiaoman/coat/smile',
			kind: 'expression',
			pose: 'fixed',
			expressionCue: '嘴角上扬',
		})
		pending(p, 'cg-storm')
		await tool.execute('scene', { ...args, assetId: 'cg-storm', kind: 'cg' })
		person.costumeFacings = [{ assetId, contentId, direction: 'front' }]
		await p.write(
			projectFiles.character({ level: 'work', volumeId, workId }, person.id),
			{ formatVersion, entries: [person] },
		)
		const sad = {
			...args,
			assetId: 'xiaoman/coat/sad',
			kind: 'expression' as const,
			pose: 'fixed',
			expressionCue: '眉头紧锁',
		}
		await tool.execute('legacy', sad)
		await adoptStyledCharacter(h, p, assetId, 'red', person.id)
		await tool.execute('replaced', { ...sad, assetId: 'xiaoman/coat/angry' })
		expect(requests).toHaveLength(6)
		const [turn, edit, smile, scene, legacy, replaced] = requests
		expect(turn).toContain(args.pose)
		expect(turn).toContain('按要求露出衣背')
		expect(turn).toContain('Follow explicit blocking, turns and gaze')
		expect(legacy).toContain('面向观众')
		expect(legacy).not.toContain('不对称')
		expect(replaced).not.toContain('现用立绘')
		for (const prompt of [turn, edit, smile]) {
			expect(prompt).toContain('朝画面左侧；有左右不对称的细节')
			expect(prompt).not.toContain('朝画面右侧')
		}
		expect(edit).toContain('把领口改成白色')
		expect(smile).toContain('pixel-aligned')
		expect(scene).not.toContain('现用立绘')
		for (const prompt of [edit, smile, scene])
			expect(prompt).not.toContain('three-quarter view')
	}))

it('绘图尚未返回时收窄为只读，首张留作候选，接续不能再画第二张', async () => {
	let images: string[]
	let release: PromiseWithResolvers<void>
	await replayScenario(
		async (h, project) => {
			for (const id of ['cg-river', 'cg-bridge']) pending(project, id)
			const {
				session: { sessionId },
			} = await h.call('session.create', { workId, role: 'painter' })
			const target = { workId, sessionId }
			const { entry } = await h.call('session.send', {
				...target,
				text: '先画河面',
			})
			try {
				await expect.poll(() => images.length).toBe(1)
				const correction = await h.call('session.send', {
					...target,
					mode: 'steer',
					text: '后面只核对，不再出图',
					authority: 'read_only',
					expectedExecutionId: entry.executionId,
				})
				expect(correction.entry.executionId).toBe(entry.executionId)
				expect(correction.entry.taskId).toBe(entry.taskId)
			} finally {
				release.resolve()
			}
			await h.settled()
			const { session } = await h.call('session.get', target)
			expect(session.status).toBe('error')
			assert(session.tailEntryId)
			await h.restart()
			await h.call('session.retry', {
				...target,
				tailEntryId: session.tailEntryId,
				interruptedExecutionId: session.executionId,
			})
			await h.settled()
			expect(h.requests.at(-1)).toContain('本轮未授权此操作')
			expect(images).toHaveLength(1)
			expect(listAssetCandidates(project, workId, 'cg-river')).toMatchObject([
				{ state: 'pending' },
			])
			expect(listAssetCandidates(project, workId, 'cg-bridge')).toEqual([])
		},
		(p, _, mode) => {
			release = Promise.withResolvers<void>()
			const transport = artTransport(
				p,
				mode,
				() => 'draw',
				() => release.promise,
			)
			images = transport.requests
			return {
				...transport,
				statuses: [200, 200, 401, 200, 200],
				offlineTurn: (n) => {
					if (n === 1) return paint('cg-river')
					if (n === 2)
						return kernelSse('bible_read', { collection: 'character' })
					if (n === 4) return paint('cg-bridge')
					return textSse('未再绘制。')
				},
			}
		},
	)
})

it('手动画图断线只允许创作者核对原请求，不派整部作品，也不在重启时重画', async () => {
	let images: string[]
	await replayScenario(
		async (h, p) => {
			const assetId = 'cg-board'
			pending(p, assetId)
			const {
				session: { sessionId },
			} = await h.call('session.open', {
				workId,
				role: 'painter',
				anchorKind: 'chapter',
				anchorId: chapterId,
			})
			await h.call('session.send', { workId, sessionId, text: '请画木桥。' })
			await h.settled()
			const queue = await h.call('crew.queue', {})
			const ref = queue.entries
				.find((e) => e.workId === workId)
				?.resumeRefs.find((r) => r.requestKind === 'image')
			assert(ref?.requestKey, '未生成待确认入口')
			expect(ref).toMatchObject({
				manualImage: true,
				resultUnknown: true,
				sessionId,
			})
			expect(images).toHaveLength(1)
			const key = {
				workId,
				requestKey: ref.requestKey,
				executionId: ref.executionId,
			}
			const reopened = await h.restart()
			expect(
				reopened.entries.some((e) =>
					e.resumeRefs.some((r) => r.requestKey === key.requestKey),
				),
			).toBe(true)
			await h.call('crew.request.retry', key)
			await expect(h.call('crew.request.retry', key)).rejects.toThrow()
			expect(images).toHaveLength(1)
			expect((await h.call('crew.queue', {})).activeWorkId).toBeNull()
			await h.call('session.send', {
				workId,
				sessionId,
				text: '请重新画木桥。',
			})
			await h.settled()
			expect(images).toHaveLength(2)
			expect(listAssetCandidates(p, workId, assetId)).toMatchObject([
				{ state: 'pending' },
			])
		},
		(p, _, mode) => {
			let attempt = 0
			const transport = artTransport(p, mode, () =>
				++attempt === 1 ? 'unknown' : 'draw',
			)
			images = transport.requests
			return {
				...transport,
				offlineTurn: (n) =>
					n === 1 || n === 3
						? kernelSse('art_paint', {
								assetId: 'cg-board',
								kind: 'cg',
								subject: '木桥',
								pose: '静止',
								mood: '安静',
							})
						: textSse('已核对结果。'),
			}
		},
	)
})

it('F22：同章画师中断后只收到新简报，误报旧编号也只为新图付费', async () => {
	const old = 'cg-black-wind'
	const target = 'cg-prisoners'
	let images: string[]
	await replayScenario(
		async (h, p) => {
			await upload(h, old, 'black')
			pending(p, target)
			await scene(p, `@cg ${target}\n: 三名俘虏。 #aaaa`)
			await plan(h, p)
			const { sessionId } = p.store.createSession({
				workId,
				role: 'painter',
				anchorKind: 'chapter',
				anchorId: chapterId,
				title: '本章插画',
				origin: 'pipeline',
			})
			await persistAgentMessage(p, sessionId, {
				role: 'user',
				content: `请绘制 ${old}：黑风中撑伞持剑。`,
				timestamp: Date.now(),
			})
			await h.call('crew.start', { workId })
			await h.idle()
			const sent = h.requests.find(
				(raw) => raw.includes(target) && raw.includes('art_paint'),
			)
			assert(sent)
			expect(sent).not.toContain('撑伞持剑')
			const history = JSON.stringify(p.store.listSessionEntries(sessionId))
			expect(history).toContain('撑伞持剑')
			expect(history).toContain(target)
			expect(images).toHaveLength(1)
			expect(images[0]).toContain('三名俘虏')
			expect(images[0]).not.toContain('撑伞持剑')
			expect(
				p.database
					.prepare(
						'SELECT target_id FROM model_request WHERE target_id IN (?, ?)',
					)
					.all(old, target),
			).toEqual([{ target_id: target }])
		},
		(p, _, mode) => {
			const transport = artTransport(p, mode, () => 'draw')
			images = transport.requests
			return {
				...transport,
				offlineTurn: (n, raw) =>
					raw.includes(target) && raw.includes('art_paint')
						? kernelSseTurn(
								'分别绘制。',
								[old, 'prisoners'].map((assetId) => ({
									name: 'art_paint',
									args: {
										assetId,
										kind: 'cg',
										subject: assetId === old ? '撑伞持剑' : '三名俘虏',
										pose: '站立',
										mood: '肃穆',
									},
								})),
							)
						: assistant(n, raw),
			}
		},
	)
})

it('F22：手动画师同一轮独立目标并行，重复目标只出一次，不直接采用', async () => {
	let images: string[], release: PromiseWithResolvers<void>
	const ids = ['cg-board', 'cg-river']
	await replayScenario(
		async (h, p) => {
			for (const id of ids) pending(p, id)
			const {
				session: { sessionId },
			} = await h.call('session.open', {
				workId,
				role: 'painter',
				anchorKind: 'chapter',
				anchorId: chapterId,
			})
			await h.call('session.send', {
				workId,
				sessionId,
				text: '请各画一张木桥和溪水。',
			})
			try {
				await expect.poll(() => images.length, { timeout: 5000 }).toBe(2)
			} finally {
				release.resolve()
			}
			await h.settled()
			expect(images).toHaveLength(2)
			for (const id of ids) {
				expect(listAssetCandidates(p, workId, id)).toMatchObject([
					{ state: 'pending', sessionId },
				])
				expect(p.store.getAsset(workId, id)?.currentContent).toBeFalsy()
			}
			expect(
				p.database
					.prepare(
						"SELECT count(*) n FROM model_request WHERE target_id IN ('cg-board','cg-river')",
					)
					.get()?.n,
			).toBe(2)
		},
		(p, _, mode) => {
			release = Promise.withResolvers<void>()
			const transport = artTransport(
				p,
				mode,
				() => 'draw',
				() => release.promise,
			)
			images = transport.requests
			return {
				...transport,
				offlineTurn: (n) =>
					n === 1
						? kernelSseTurn(
								'分别绘制。',
								[...ids, ids[0]].map((assetId) => ({
									name: 'art_paint',
									args: {
										assetId,
										kind: 'cg',
										subject: assetId === 'cg-board' ? '木桥' : '溪水',
										pose: '静止',
										mood: '清澈',
									},
								})),
							)
						: textSse('已核对绘制结果。'),
			}
		},
	)
})

it.each([1, 2])(
	'F22：config.update 配置并发 %i，真实生产与本地 HTTP 入口按上限放行，不重复领槽',
	async (concurrency) => {
		const ids = ['cg-east', 'cg-south', 'cg-west']
		const release = Promise.withResolvers<void>()
		let active = 0,
			peak = 0
		const png = await sharp({
			create: { width: 1536, height: 864, channels: 3, background: '#598db7' },
		})
			.png()
			.toBuffer()
		await recorded(
			async ({ call, project, configure, requests, mode, start }) => {
				const saved = await call('config.update', {
					models: { image: { concurrency } },
				})
				expect(saved.models.image.concurrency).toBe(concurrency)
				for (const id of ids) pending(project, id)
				await configure({ paint: true })
				const done = start()
				try {
					if (mode === 'record') {
						await expect.poll(() => active, { timeout: 7000 }).toBe(concurrency)
						expect(
							project.database
								.prepare(
									"SELECT count(*) n FROM asset_attempt WHERE status='painting'",
								)
								.get()?.n,
						).toBe(concurrency)
					}
				} finally {
					release.resolve()
				}
				expect(await done).toMatchObject({ state: 'done' })
				expect(peak).toBe(concurrency)
				expect(
					requests.filter((r) => r.path.includes('/images/')),
				).toHaveLength(3)
				expect(
					project.database
						.prepare(
							"SELECT count(DISTINCT request_key) n FROM asset_attempt WHERE status='adopted'",
						)
						.get()?.n,
				).toBe(3)
				const report = await call('usage.list', { workId })
				const usage = report.records.filter((r) => r.usage.kind === 'image')
				expect(usage).toHaveLength(3)
				expect(
					usage.every((r) => r.usage.taskId && r.usage.chapterId === chapterId),
				).toBe(true)
			},
			async (r, n) => {
				if (r.path.includes('/images/')) {
					active++
					peak = Math.max(peak, active)
					await release.promise
					active--
					return Response.json({
						data: [{ b64_json: png.toString('base64') }],
						usage: { input_tokens: 18, output_tokens: 31, total_tokens: 49 },
					})
				}
				if (JSON.stringify(r.body.messages[0]).includes('Writer）'))
					return textSse(
						draft.replace(
							': 雨中',
							'@cg cg-east\n: 东。 #bbbb\n@cg cg-south\n: 南。 #cccc\n@cg cg-west\n: 雨中',
						),
					)
				if (r.body.tools?.some((t) => t.function.name === 'art_paint'))
					return assistant(n, JSON.stringify(r.body))
				return writerReply(r)
			},
		)
	},
)

it('F22：八个默认槽已满时暂停作品，队尾的第九张不发请求', async () => {
	let images: string[], release: PromiseWithResolvers<void>
	await replayScenario(
		async (h, p) => {
			for (let i = 0; i < 9; i++) pending(p, `cg-stop-${i}`)
			await scene(p, '@cg cg-stop-0\n: 灯。 #aaaa')
			await plan(h, p)
			await h.call('crew.start', { workId })
			let stop: Promise<unknown> | undefined
			try {
				await expect.poll(() => images.length, { timeout: 7000 }).toBe(8)
				stop = h.call('crew.stop', { workId })
				await expect
					.poll(
						() =>
							p.database
								.prepare('SELECT manual_stop FROM work WHERE work_id=?')
								.get(workId)?.manual_stop,
					)
					.toBe(1)
			} finally {
				release.resolve()
			}
			await stop
			await h.idle()
			expect(images).toHaveLength(8)
			expect(
				p.database
					.prepare(
						"SELECT count(*) n FROM asset_attempt WHERE status='interrupted'",
					)
					.get()?.n,
			).toBe(8)
			expect(
				p.database
					.prepare(
						"SELECT count(*) n FROM model_request WHERE target_id LIKE 'cg-stop-%'",
					)
					.get()?.n,
			).toBe(8)
			expect(p.store.getWork(workId)?.status).toBe('paused')
		},
		(p, _, mode) => {
			release = Promise.withResolvers<void>()
			const transport = artTransport(
				p,
				mode,
				() => 'draw',
				() => release.promise,
			)
			images = transport.requests
			return { ...transport, offlineTurn: assistant }
		},
	)
})

it('F22：手动与生产争用同一个槽；批内重复、跨批重复和手动抢画均不二次出图', async () => {
	await replayScenario(async (h, project, _, mode) => {
		const pool = new ConcurrentAssetPool(1)
		const task = { assetId: 'cg-shore', kind: 'cg' as const, chapterId }
		pending(project, task.assetId)
		pending(project, 'cg-moon', 'ch-2')
		const release = Promise.withResolvers<void>()
		let formalAtManualStart: string | undefined
		let duplicateIssue: string | undefined
		const { imageEngine, requests } = artTransport(
			project,
			mode,
			() => 'draw',
			async (prompt) => {
				if (prompt.includes('河岸')) await release.promise
				else
					formalAtManualStart = project.store.getAsset(
						workId,
						task.assetId,
					)?.status
			},
		)
		const context = {
			project,
			workId,
			volumeId,
			imageEngine,
			role: 'painter' as const,
		}
		const args = {
			assetId: task.assetId,
			kind: 'cg' as const,
			subject: '河岸',
			pose: '静止',
			mood: '平静',
		}
		const options: AssetPoolRunOptions = {
			project,
			workId,
			maxRetries: 0,
			paintAsset: async ({ painterSession, signal }) => {
				const tool = createArtPaintTool({
					...context,
					sessionId: painterSession.sessionId,
				})
				const result = await tool.execute('pipeline', args, signal)
				duplicateIssue = (await tool.execute('same-attempt', args, signal))
					.details?.errorMessage
				const id = result.details?.versionId
				const candidate = id && getAssetCandidate(project, id)
				if (!candidate) throw new Error('生产绘制没有落盘候选')
				return {
					ok: true,
					versionId: candidate.candidateId,
					filePath: candidate.filePath,
				}
			},
		}
		const { session } = await h.call('session.open', {
			workId,
			role: 'painter',
			anchorKind: 'chapter',
			anchorId: 'ch-2',
		})
		const manual = createArtPaintTool({
			...context,
			sessionId: session.sessionId,
			manualImagePool: pool,
		})
		const batch = pool.runBatch([task, task], options)
		let later: ReturnType<typeof manual.execute>
		try {
			await expect.poll(() => requests.length, { timeout: 5000 }).toBe(1)
			await expect(manual.execute('duplicate', args)).rejects.toThrow(
				'这张画面已在绘制中',
			)
			later = manual.execute('manual', {
				...args,
				assetId: 'cg-moon',
				subject: '月色',
			})
			const repeated = await pool.runBatch([task], options)
			expect(repeated.orderedResults).toMatchObject([
				{ status: 'needs_attention', attempts: 0 },
			])
			expect(requests).toHaveLength(1)
		} finally {
			release.resolve()
		}
		expect((await batch).approvedAssetIds).toEqual([task.assetId])
		expect((await later).details?.checkPassed).toBe(true)
		expect(duplicateIssue).toBe('本次绘制已发过图片请求，不重复出图。')
		expect(formalAtManualStart).toBe('drawn')
		expect(requests).toHaveLength(2)
		expect(listAssetCandidates(project, workId, 'cg-moon')).toMatchObject([
			{ state: 'pending' },
		])
	})
})

it('W4：同一手动目标的不同写法共用一把锁；插话只撤下等待的画面', async () => {
	await replayScenario(async (h, project, _, mode) => {
		const pool = new ConcurrentAssetPool(1)
		const { session } = await h.call('session.open', {
			workId,
			role: 'painter',
			anchorKind: 'chapter',
			anchorId: chapterId,
		})
		const turn = new AbortController()
		const release = Promise.withResolvers<void>()
		const { requests, imageEngine } = artTransport(
			project,
			mode,
			() => 'draw',
			() => release.promise,
		)
		const tool = createArtPaintTool({
			project,
			workId,
			volumeId,
			sessionId: session.sessionId,
			role: 'painter',
			manualImagePool: pool,
			imageEngine,
			imageTurnSignal: () => turn.signal,
		})
		const args = {
			kind: 'main-visual' as const,
			assetId: 'my-poster',
			subject: '河岸',
			pose: '静止',
			mood: '平静',
		}
		pending(project, 'cg-other')
		project.store.upsertAsset({
			workId,
			assetId: 'xiaoman/coat/neutral',
			kind: 'character',
			scopeId: workId,
			scopeLevel: 'work',
			status: 'pending',
			filePath: 'assets/xiaoman/coat/neutral.webp',
			metadata: { characterId: 'xiaoman' },
		})
		const first = tool.execute('poster', args)
		try {
			await expect.poll(() => requests.length).toBe(1)
			await expect(
				tool.execute('alias', { ...args, assetId: 'another-name' }),
			).rejects.toThrow('这张画面已在绘制中')
			const short = {
				...args,
				assetId: 'xiaoman/coat',
				kind: 'character' as const,
			}
			expect(tool.prepareArguments(short)).toMatchObject({
				assetId: 'xiaoman/coat/neutral',
			})
			const waiting = tool.execute('short', short)
			await expect(
				tool.execute('neutral', { ...short, assetId: 'xiaoman/coat/neutral' }),
			).rejects.toThrow('这张画面已在绘制中')
			turn.abort()
			expect((await waiting).details).toMatchObject({
				assetId: 'xiaoman/coat/neutral',
				errorMessage: expect.stringContaining('尚未发送'),
			})
		} finally {
			release.resolve()
		}
		expect((await first).details).toMatchObject({
			assetId: 'main_visual',
			checkPassed: true,
		})
		expect(requests).toHaveLength(1)
		expect(
			project.database
				.prepare(`SELECT target_id,state FROM model_request`)
				.all(),
		).toEqual([{ target_id: 'main_visual', state: 'delivered' }])
	})
})

it('W4：手动画图下载中断，重启后原会话按原请求取回，期间不再生成', async () => {
	await replayScenario(async (h, project, _, mode) => {
		const assetId = 'cg-bridge'
		pending(project, assetId)
		const { session } = await h.call('session.open', {
			workId,
			role: 'painter',
			anchorKind: 'chapter',
			anchorId: chapterId,
		})
		const config = createConfigStore(project.root, createTestCipher(), true)
		await config.update({
			models: {
				image: {
					baseUrl: 'https://relay.invalid/v1',
					apiKey: 'offline',
					model: 'seedream-4.5',
				},
			},
		})
		const methods: string[] = []
		const draw = async (reopened: boolean) => {
			const factory = createCrewToolContextFactory({
				config,
				strictReplayOptions: () => ({
					mode,
					directory: join(
						project.root,
						'..',
						'..',
						reopened ? 'reopen' : 'images',
					),
					onReplay: async (req) => {
						methods.push(req.method)
					},
					fetch: async (input, init) => {
						const request = new Request(input, init)
						methods.push(request.method)
						if (request.method === 'POST')
							return Response.json({
								data: [{ url: 'https://relay.invalid/paid.png' }],
							})
						if (!reopened) return new Response(null, { status: 404 })
						const bytes = await sharp({
							create: {
								width: 64,
								height: 36,
								channels: 3,
								background: '#3377aa',
							},
						})
							.png()
							.toBuffer()
						return new Response(new Uint8Array(bytes), {
							headers: { 'content-type': 'image/png' },
						})
					},
				}),
			})
			const context = {
				project,
				workId,
				volumeId,
				role: 'painter' as const,
				sessionId: session.sessionId,
			}
			const { imageEngine } = await factory(context)
			return createArtPaintTool({
				...context,
				imageEngine,
				manualImagePool: new ConcurrentAssetPool(1),
				targetDimensions: { landscape: { width: 64, height: 36 } },
			}).execute(reopened ? 'resume' : 'draw', {
				assetId,
				kind: 'cg',
				subject: '河岸',
				pose: '静止',
				mood: '平静',
			})
		}
		expect((await draw(false)).details?.localDeliveryPending).toBe(true)
		const request = project.database
			.prepare('SELECT request_key FROM model_request WHERE target_id=?')
			.get(assetId)
		assert(request?.request_key)
		await h.restart()
		const result = await draw(true)
		expect(methods).toEqual(['POST', 'GET', 'GET'])
		expect(result.details?.checkPassed, result.details?.errorMessage).toBe(true)
		expect(
			readModelRequest(project, String(request.request_key)),
		).toMatchObject({
			state: 'delivered',
			resultRef: result.details?.versionId,
		})
		expect(listAssetCandidates(project, workId, assetId)).toHaveLength(1)
	})
})

it('W4：Seedream 在受理后明确拒绝，不能当成结果未知', async () => {
	await replayScenario(async (h, project, _, mode) => {
		const assetId = 'cg-shore'
		pending(project, assetId)
		const { session } = await h.call('session.open', {
			workId,
			role: 'painter',
			anchorKind: 'chapter',
			anchorId: chapterId,
		})
		const config = createConfigStore(project.root, createTestCipher(), true)
		await config.update({
			models: {
				image: {
					baseUrl: 'https://relay.invalid/v1',
					apiKey: 'offline',
					model: 'seedream-4.5',
				},
			},
		})
		const factory = createCrewToolContextFactory({
			config,
			strictReplayOptions: () => ({
				mode,
				directory: join(project.root, '..', '..', 'images'),
				onReplay: async (_, response) => {
					response.headers.set('x-request-id', 'req_refused')
				},
				fetch: async () =>
					Response.json(
						{
							data: [
								{
									error: {
										code: 'invalid_image',
										message: 'Image not accepted',
									},
								},
							],
						},
						{ headers: { 'x-request-id': 'req_refused' } },
					),
			}),
		})
		const context = {
			project,
			workId,
			volumeId,
			role: 'painter' as const,
			sessionId: session.sessionId,
		}
		const { imageEngine } = await factory(context)
		const result = await createArtPaintTool({
			...context,
			imageEngine,
		}).execute('draw', {
			assetId,
			kind: 'cg',
			subject: '河岸',
			pose: '静止',
			mood: '平静',
		})
		expect(result.details?.invalidImage).toBe(true)
		expect(
			project.database
				.prepare(
					'SELECT state,provider_ref FROM model_request WHERE target_id=?',
				)
				.all(assetId),
		).toEqual([{ state: 'rejected', provider_ref: 'req_refused' }])
		await h.restart()
		expect(unverifiedImageRequests(project, workId).has(assetId)).toBe(false)
	})
})

it('W4：手动画图空回执不补发，只有原会话获准再画一次，迟到的旧结果不改新图', async () => {
	await replayScenario(async (h, project, _, mode) => {
		const assetId = 'cg-shore'
		pending(project, assetId)
		const { session } = await h.call('session.open', {
			workId,
			role: 'painter',
			anchorKind: 'chapter',
			anchorId: chapterId,
		})
		const { session: other } = await h.call('session.open', {
			workId,
			role: 'producer',
			anchorKind: 'work',
			anchorId: workId,
		})
		const config = createConfigStore(project.root, createTestCipher(), true)
		await config.update({
			models: {
				image: {
					baseUrl: 'https://relay.invalid/v1',
					apiKey: 'offline',
					model: 'seedream-4.5',
					retries: 3,
				},
			},
		})
		let calls = 0
		// 盒带只保留 content-type 和 retry-after，回放也提供同一个模拟受理编号。
		const factory = createCrewToolContextFactory({
			config,
			strictReplayOptions: () => ({
				mode,
				directory: join(project.root, '..', '..', 'images'),
				onReplay: async (_, response) => {
					calls++
					response.headers.set('x-request-id', 'req_paid')
				},
				fetch: async () => {
					calls++
					return Response.json(
						{ data: [] },
						{ headers: { 'x-request-id': 'req_paid' } },
					)
				},
			}),
		})
		const args = {
			assetId,
			kind: 'cg' as const,
			subject: '河岸',
			pose: '静止',
			mood: '平静',
		}
		const draw = async (sessionId: string) => {
			const context = {
				project,
				workId,
				volumeId,
				role: 'painter' as const,
				sessionId,
			}
			const { imageEngine } = await factory(context)
			return createArtPaintTool({
				...context,
				imageEngine,
				manualImagePool: new ConcurrentAssetPool(1),
			}).execute('manual', args)
		}
		expect((await draw(session.sessionId)).details).toMatchObject({
			requestUncertain: true,
		})
		expect(calls).toBe(1)
		const [point] = (await h.restart()).entries[0].resumeRefs
		assert(point.requestKey && point.manualImage)
		const exact = {
			workId,
			executionId: point.executionId,
			requestKey: point.requestKey,
		}
		expect((await draw(session.sessionId)).details?.requestUncertain).toBe(true)
		await h.call('crew.request.retry', exact)
		await expect(h.call('crew.request.retry', exact)).rejects.toThrow()
		expect((await draw(other.sessionId)).details?.requestUncertain).toBe(true)
		expect(calls).toBe(1)
		expect((await draw(session.sessionId)).details?.requestUncertain).toBe(true)
		expect(calls).toBe(2)
		const next = unverifiedImageRequests(project, workId).get(assetId)
		assert(next && next !== point.requestKey)
		await resolveModelRequest(
			project,
			point.requestKey,
			async () => 'late-result',
		)
		expect(readModelRequest(project, point.requestKey)?.resultRef).toBe(
			'late-result',
		)
		expect(unverifiedImageRequests(project, workId).get(assetId)).toBe(next)
		expect((await draw(session.sessionId)).details?.requestUncertain).toBe(true)
		expect(calls).toBe(2)
	})
})

it('验收途中叫停监修：画好的图留着待验收，不记成驳回，也不重画', async () => {
	await replayScenario(async (_h, project, _, mode) => {
		const task = { assetId: 'cg-shore', kind: 'cg' as const, chapterId }
		pending(project, task.assetId)
		const { imageEngine, requests } = artTransport(project, mode, () => 'draw')
		const batch = await new ConcurrentAssetPool(1).runBatch([task], {
			project,
			workId,
			maxRetries: 1,
			paintAsset: async ({ painterSession, signal }) => {
				const result = await createArtPaintTool({
					project,
					workId,
					volumeId,
					imageEngine,
					role: 'painter',
					sessionId: painterSession.sessionId,
				}).execute(
					'pipeline',
					{
						assetId: task.assetId,
						kind: 'cg',
						subject: '河岸',
						pose: '静止',
						mood: '平静',
					},
					signal,
				)
				const id = result.details?.versionId
				const candidate = id && getAssetCandidate(project, id)
				assert(candidate)
				return {
					ok: true,
					versionId: candidate.candidateId,
					filePath: candidate.filePath,
				}
			},
			inspectAsset: async () => {
				throw createAbortedRuntimeError()
			},
		})
		expect(batch.orderedResults).toMatchObject([
			{ status: 'needs_attention', attempts: 1 },
		])
		expect(requests).toHaveLength(1)
		expect(listAssetCandidates(project, workId, task.assetId)).toMatchObject([
			{ state: 'pending' },
		])
		expect(
			project.database.prepare('SELECT status FROM asset_attempt').all(),
		).toEqual([{ status: 'interrupted' }])
	})
})

it('W1：立绘技术检查未过也登记为候选并保留文件，创作者仍可采用，其他候选文件不删', async () => {
	await replayScenario(async (h, p, _, mode) => {
		const person = firstChapterCast(true).find((c) => c.id === 'xiaoman')
		assert(person)
		await p.write(
			projectFiles.character({ level: 'work', volumeId, workId }, person.id),
			{ formatVersion, entries: [person] },
		)
		const { session } = await h.call('session.open', {
			workId,
			role: 'painter',
			anchorKind: 'chapter',
			anchorId: chapterId,
		})
		const tool = createArtPaintTool({
			project: p,
			workId,
			volumeId,
			sessionId: session.sessionId,
			role: 'painter',
			imageEngine: artTransport(p, mode, () => 'draw').imageEngine,
		})
		const args = {
			assetId: 'xiaoman/coat/neutral',
			kind: 'character' as const,
			subject: '小满穿外套站立',
			pose: '双手垂放',
			mood: '平静',
		}
		const results = [
			await tool.execute('opaque-1', args),
			await tool.execute('opaque-2', args),
		]
		const ids = results.map((r) => String(r.details?.versionId))
		for (const [i, r] of results.entries()) {
			expect(r.isError).toBe(true)
			const c = getAssetCandidate(p, ids[i])
			assert(c)
			expect(c.state).toBe('rejected')
			expect(c.inspectionSummary).toMatch(/^技术检查：/u)
			expect(await p.exists(c.filePath)).toBe(true)
		}
		// 被退回的图要跟着卡片到对话里，创作者才看得见。
		const card = tool.present?.(args, results[0], {
			toolName: tool.name,
			toolCallId: 'opaque-1',
			status: 'error',
		})
		assert(card)
		persistUiCard(p, session.sessionId, card, { actor: 'tool' })
		const { entries } = await h.call('session.get', {
			workId,
			sessionId: session.sessionId,
		})
		expect(entries.at(-1)?.card?.candidateIds).toEqual([ids[0]])
		await h.call('bibleAssets.adoptCandidate', {
			workId,
			assetId: args.assetId,
			candidateId: ids[0],
			targetRevision: p.store.getAsset(workId, args.assetId)?.revision ?? 0,
		})
		expect(p.store.getAsset(workId, args.assetId)?.currentContent).toBeTruthy()
		const second = getAssetCandidate(p, ids[1])
		assert(second)
		expect(await p.exists(second.filePath)).toBe(true)
		expect(
			(
				await h.call('bibleAssets.candidates', {
					workId,
					assetId: args.assetId,
					groupId: second.groupId,
				})
			).candidates.map((c) => [c.number, c.reason?.startsWith('技术检查：')]),
		).toContainEqual([2, true])
	})
})
it('W4：主视觉排队等槽时接到纠正，只有新方案发给图片服务', async () => {
	let images: string[], release: PromiseWithResolvers<void>
	const ids = Array.from({ length: 8 }, (_, i) => `cg-wait-${i}`)
	await replayScenario(
		async (h, p) => {
			for (const id of ids) pending(p, id)
			const { session } = await h.call('session.open', {
				workId,
				role: 'painter',
				anchorKind: 'chapter',
				anchorId: chapterId,
			})
			await h.call('workflow.applyPreset', { workId, preset: 'full_auto' })
			await h.call('workflow.update', {
				workId,
				scopeKind: 'work',
				steps: [
					...noChapterModel,
					{ stepId: 'outline', role: 'archivist', enabled: true, gate: 'auto' },
					{
						stepId: 'first_chapter_visual',
						role: 'painter',
						enabled: true,
						gate: 'auto',
					},
					{
						stepId: 'chapter_inspect',
						role: 'art_supervisor',
						enabled: false,
						gate: 'auto',
					},
				],
			})
			await h.call('session.send', {
				workId,
				sessionId: session.sessionId,
				text: '并行绘制八幅画。',
			})
			try {
				await expect.poll(() => images.length).toBe(8)
				await h.call('crew.start', { workId })
				await expect
					.poll(() => p.locks.isLocked(`image-asset:${workId}:main_visual`))
					.toBe(true)
				const painter = p.store.findSessionByAnchor(
					workId,
					'painter',
					'style',
					workId,
				)
				assert(painter)
				await h.call('session.send', {
					workId,
					sessionId: painter.sessionId,
					mode: 'steer',
					text: '改用清晨江面。',
				})
				await expect
					.poll(() =>
						h.requests.some((body) => body.includes('改用清晨江面。')),
					)
					.toBe(true)
				expect(images).toHaveLength(8)
			} finally {
				release.resolve()
			}
			await h.idle()
			// 队列空闲不代表手动启动的八图会话已经收完工具结果。
			await expect
				.poll(async () => {
					const { session: manual } = await h.call('session.get', {
						workId,
						sessionId: session.sessionId,
					})
					return manual.status
				})
				.toBe('done')
			expect(images).toHaveLength(9)
			expect(images[8]).toContain('清晨江面')
			expect(images[8]).not.toContain('夜半月色')
		},
		(p, _, mode) => {
			release = Promise.withResolvers<void>()
			const transport = artTransport(
				p,
				mode,
				() => 'draw',
				() => release.promise,
			)
			images = transport.requests
			return {
				...transport,
				offlineTurn: (n, body) => {
					if (n === 1)
						return kernelSseTurn(
							'绘制插画',
							ids.map((assetId) => ({
								name: 'art_paint',
								args: {
									assetId,
									kind: 'cg',
									subject: assetId,
									pose: '远景',
									mood: '安静',
								},
							})),
						)
					if (body.includes('本轮只画这一张'))
						return kernelSse('art_paint', {
							assetId: 'main_visual',
							kind: 'main-visual',
							subject: body.includes('改用清晨江面。')
								? '清晨江面'
								: '夜半月色',
							pose: '远景',
							mood: '平静',
						})
					return textSse('已核对。')
				},
			}
		},
	)
})

it('F28：手动 CG 占用唯一槽时，首章主视觉先锁定目标、等空槽再出图', async () => {
	const release = Promise.withResolvers<void>()
	let active = 0
	let peak = 0
	const png = await sharp({
		create: { width: 1536, height: 864, channels: 3, background: '#598db7' },
	})
		.png()
		.toBuffer()
	await recorded(
		async ({ call, project, mode, start, requests }) => {
			await call('config.update', { models: { image: { concurrency: 1 } } })
			await call('workflow.applyPreset', { workId, preset: 'full_auto' })
			await call('workflow.update', {
				workId,
				scopeKind: 'work',
				steps: [
					...noChapterModel,
					{ stepId: 'outline', role: 'archivist', enabled: true, gate: 'auto' },
					{
						stepId: 'first_chapter_visual',
						role: 'painter',
						enabled: true,
						gate: 'auto',
					},
					{
						stepId: 'chapter_inspect',
						role: 'art_supervisor',
						enabled: false,
						gate: 'auto',
					},
				],
			})
			const { session } = await call('session.open', {
				workId,
				role: 'painter',
				anchorKind: 'chapter',
				anchorId: chapterId,
			})
			await call('session.send', {
				workId,
				sessionId: session.sessionId,
				text: '请画石桥插画。',
			})
			const manual = () => listAssetCandidates(project, workId, 'cg-bridge')
			if (mode === 'record')
				await expect.poll(() => active, { timeout: 5000 }).toBe(1)
			else await expect.poll(() => manual().length, { timeout: 5000 }).toBe(1)
			const done = start()
			try {
				if (mode === 'record') {
					await expect
						.poll(
							() =>
								peak > 1 ||
								project.locks.isLocked(`image-asset:${workId}:main_visual`),
							{ timeout: 5000 },
						)
						.toBe(true)
				}
			} finally {
				release.resolve()
			}
			await done
			expect(peak).toBe(1)
			expect(requests.filter((r) => r.path.includes('/images/'))).toHaveLength(
				2,
			)
			expect(manual()).toHaveLength(1)
			expect(project.store.getAsset(workId, 'main_visual')?.status).toBe(
				'drawn',
			)
		},
		async (r) => {
			if (r.path.includes('/images/')) {
				peak = Math.max(peak, ++active)
				await release.promise
				active--
				return Response.json({ data: [{ b64_json: png.toString('base64') }] })
			}
			const last = r.body.messages.at(-1)
			if (
				last?.role === 'user' &&
				r.body.tools?.some((t) => t.function.name === 'art_paint')
			) {
				if (JSON.stringify(last.content).includes('石桥插画'))
					return paint('cg-bridge')
				return kernelSse('art_paint', {
					assetId: 'main_visual',
					kind: 'main-visual',
					subject: '石桥雨夜',
					pose: '回首',
					mood: '平静清澈',
				})
			}
			return textSse('已核对。')
		},
	)
})

it('上一章还在出图时就开始写下一章，两章各自发布', async () => {
	let images: string[], release: PromiseWithResolvers<void>
	await replayScenario(
		async (h, p) => {
			pending(p, 'cg-bridge')
			await scene(p, '@cg cg-bridge\n: 桥。 #aaaa')
			await plan(h, p)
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
			await h.call('crew.start', { workId })
			try {
				await expect.poll(() => images.length, { timeout: 5000 }).toBe(1)
				await expect
					.poll(
						() => h.requests.some((r) => r.includes('（`ch-2`）编写完整')),
						{
							timeout: 5000,
						},
					)
					.toBe(true)
				expect(p.store.getChapter(workId, chapterId)?.published).toBe(false)
			} finally {
				release.resolve()
			}
			await h.idle()
			for (const id of [chapterId, 'ch-2'])
				expect(p.store.getChapter(workId, id)?.published).toBe(true)
		},
		(p, _, mode) => {
			release = Promise.withResolvers<void>()
			const transport = artTransport(
				p,
				mode,
				() => 'draw',
				() => release.promise,
			)
			images = transport.requests
			return {
				...transport,
				offlineTurn: (n, raw) =>
					raw.includes('编写完整 .nvs')
						? textSse('scene 雨后\nsource p0001-p0001\n\n: 雨停了。')
						: assistant(n, raw),
			}
		},
	)
})
