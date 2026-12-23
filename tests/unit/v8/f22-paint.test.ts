import { formatVersion, projectFiles } from '@novelive/format/model'
import sharp from 'sharp'
import { assert, expect, it } from 'vitest'
import { persistUiCard } from '../../../packages/creator/src/agent-runtime'
import {
	type AssetPoolRunOptions,
	ConcurrentAssetPool,
} from '../../../packages/creator/src/crew'
import { createArtPaintTool } from '../../../packages/creator/src/crew/tools/art/paint'
import {
	getAssetCandidate,
	listAssetCandidates,
} from '../../../packages/creator/src/domain'
import { unverifiedImageRequests } from '../../../packages/creator/src/domain/execution'
import { noChapterModel, replayScenario } from '../../fixtures/crew-decisions'
import { kernelSse, kernelSseTurn, textSse } from '../../fixtures/kernel-sse'
import {
	artTransport,
	assistant,
	chapterId,
	paint,
	pending,
	plan,
	scene,
	volumeId,
	workId,
} from '../../fixtures/v8-k6'
import {
	firstChapterCast,
	offlineOutfitTurn,
} from '../../fixtures/v8-w2/outfits'
import { draft, recorded, writerReply } from '../../fixtures/writer-runtime'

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
