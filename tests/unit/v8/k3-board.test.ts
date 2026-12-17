import { formatVersion, projectFiles } from '@novelive/format/model'
import { assert, expect, it } from 'vitest'
import {
	createAssetCandidateGroup,
	registerPainterCandidate,
} from '../../../packages/creator/src/domain'
import { replayScenario } from '../../fixtures/crew-decisions'
import { kernelSse } from '../../fixtures/kernel-sse'
import {
	adoptStyledCharacter,
	artTransport,
	assistant,
	chapterId,
	pending,
	picture,
	plan,
	scene,
	sceneId,
	start,
	upload,
	volumeId,
	workId,
} from '../../fixtures/v8-k6'
import { scanDtoForLeaks } from '../leak-scan'

const target = { workId, chapterId }
const scope = { workId, volumeId, level: 'work' } as const

it('C08 / R:608：500 章按卷、状态与名称走不同游标；队列、展开步骤和真实优先级同源', async () => {
	await replayScenario(async (h, p) => {
		const { session } = await h.call('session.open', {
			workId,
			role: 'producer',
			anchorKind: 'work',
			anchorId: workId,
		})
		await h.call('session.send', {
			workId,
			sessionId: session.sessionId,
			text: '请核对章节目录。',
		})
		await h.settled()
		expect(h.requests.length).toBeGreaterThan(0)
		const ids = Array.from({ length: 500 }, (_, index) => 'ch-' + (index + 1))
		const marked = [42, 373, 500]
		const names = [9, 222, 373]
		p.store.runInTransaction(() => {
			for (let seq = 3; seq <= 500; seq++)
				p.store.upsertChapter({
					workId,
					volumeId: seq > 250 ? 'vol-b' : volumeId,
					chapterId: ids[seq - 1],
					seq,
					title: names.includes(seq) ? '夜雨同名' : '已发布 · 同名',
					status: marked.includes(seq) ? 'needs_attention' : 'pending',
				})
		})
		const work = projectFiles.work(volumeId, workId)
		await p.write(work, { ...(await p.read(work)), chapterIds: ids })
		const summary = await h.call('crew.overview', { workId })
		expect(summary).toMatchObject({
			workId,
			volumeId,
			totals: { total: 500, published: 0, playable: 0, needsAttention: 3 },
			controls: { stopped: false },
			queue: { slotState: 'idle' },
		})
		expect(summary).not.toHaveProperty('chapters')
		expect(summary).not.toHaveProperty('pendingProposals')
		const seen: string[] = []
		let cursor: string | undefined
		do {
			const page = await h.call('crew.chapters', { workId, limit: 37, cursor })
			expect(page.total).toBe(500)
			expect(page.rows).toHaveLength(Math.min(37, 500 - seen.length))
			expect(page.seq).toBe(summary.seq)
			seen.push(...page.rows.map((c) => c.chapterId))
			cursor = page.nextCursor ?? undefined
		} while (cursor)
		expect(seen).toEqual(ids)
		expect(
			(
				await h.call('crew.chapters', { workId, status: 'needs_attention' })
			).rows.map((c) => c.seq),
		).toEqual(marked)
		const search = await h.call('crew.chapters', {
			workId,
			query: '夜雨',
			limit: 2,
		})
		expect(search.total).toBe(3)
		expect(search.rows.map((c) => c.seq)).toEqual([9, 222])
		assert(search.nextCursor, '夜雨查询应有第 3 项')
		expect(
			(
				await h.call('crew.chapters', {
					workId,
					query: '夜雨',
					cursor: search.nextCursor,
				})
			).rows.map((c) => c.seq),
		).toEqual([373])
		expect(
			(
				await h.call('crew.chapters', {
					workId,
					query: '夜雨',
					volumeId: 'vol-b',
					status: 'needs_attention',
				})
			).rows.map((c) => c.chapterId),
		).toEqual(['ch-373'])
		const shown = await h.call('crew.chapters', {
			workId,
			volumeId: 'vol-b',
			limit: 1,
		})
		expect(shown.total).toBe(250)
		expect(shown.rows[0]).toMatchObject({
			seq: 251,
			status: 'pending',
			published: false,
			playable: false,
			placeholderCount: 0,
			itemIds: [],
			thumbnails: [],
		})
		expect(
			shown.rows[0].steps.every((s) =>
				['pending', 'disabled'].includes(s.status),
			),
		).toBe(true)
		await expect(
			h.call('crew.chapters', { workId, cursor: 'not-a-chapter' }),
		).rejects.toThrow()
		const priority = await h.call('workflow.chapter.setPriority', {
			workId,
			chapterId: 'ch-373',
			priority: true,
			expectedRevision: 1,
		})
		expect(priority.priorityOrder).toBe(1)
		expect(
			(
				await h.call('workflow.chapter.setPriority', {
					workId,
					chapterId: 'ch-373',
					priority: false,
					expectedRevision: priority.revision,
				})
			).priorityOrder,
		).toBeNull()
		const beforeRetry = p.store.getChapter(workId, chapterId)
		assert(beforeRetry)
		const retry = await h.call('workflow.chapter.retry', {
			...target,
			startProduction: false,
		})
		expect(retry.queued).toBe(false)
		expect(
			(await h.call('crew.chapters', { workId, limit: 1 })).rows[0].revision,
		).toBe(beforeRetry.revision)
		expect((await h.call('workflow.chapter.chain', target)).scenes).toEqual([
			{ sceneId, assetIds: [] },
		])
	})
})

it('C08 / C21 / R:608：录制回放完成出图和监修，再启动从门禁、事项、计划与会话恢复，不从同名标题猜进度', async () => {
	await replayScenario(
		async (h, p) => {
			pending(p, 'cg-bridge')
			await scene(p, '@cg cg-bridge\n: 夜雨。 #1111')
			await plan(h, p, { inspect: true, gate: true })
			const began = (await h.call('crew.overview', { workId })).seq
			await start(h)
			const page = await h.call('crew.chapters', { workId })
			expect(page.rows[0], JSON.stringify(page.rows)).toMatchObject({
				workId,
				chapterId,
				status: 'published',
				playable: true,
				published: true,
				paint: { total: 1, running: 0, done: 1 },
				inspect: { total: 1, running: 0, done: 1 },
				placeholderCount: 0,
				thumbnails: [
					{
						assetId: 'cg-bridge',
						cachePath: expect.stringMatching(/\.webp$/u),
					},
				],
			})
			const first = page.rows[0]
			const stage = first.steps.find((s) => s.stepId === 'ch1_playtest')
			expect(stage).toMatchObject({
				status: 'waiting',
				executionId: expect.any(String),
			})
			expect(
				first.steps.find((s) => s.stepId === 'chapter_write')?.status,
			).toBe('disabled')
			expect(
				first.steps.find((s) => s.stepId === 'chapter_paint'),
			).toMatchObject({
				status: 'completed',
				role: 'painter',
				sessionId: expect.any(String),
				planRevision: expect.any(String),
				inputRevision: 1,
			})
			const detail = await h.call('workflow.chapter.chain', target)
			expect(detail.scenes).toEqual([{ sceneId, assetIds: ['cg-bridge'] }])
			expect(detail.steps).toEqual(first.steps)
			const item = await h.item()
			expect(first.itemIds).toContain(item.itemId)
			const overview = await h.call('crew.overview', { workId })
			expect(
				overview.queue.entries.find((e) => e.workId === workId)
					?.blockingItemIds,
			).toContain(item.itemId)
			expect(overview.actionableCount).toBe(1)
			expect(page.rows[1]).toMatchObject({
				published: false,
				playable: false,
				paint: { done: 0, running: 0, total: 0 },
			})
			expect(
				page.rows[1].steps.find((s) => s.stepId === 'chapter_paint')?.status,
			).toBe('pending')
			const deltas = h.events.flatMap((e) =>
				e.type === 'crew.boardChanged' &&
				e.payload.workId === workId &&
				e.payload.seq > began
					? [e.payload]
					: [],
			)
			expect(
				deltas.some(
					(d) =>
						d.chapterIds.includes(chapterId) &&
						d.changedScopes.includes(chapterId),
				),
			).toBe(true)
			expect(deltas.every((d, i) => !i || d.seq > deltas[i - 1].seq)).toBe(true)
			expect(deltas.at(-1)).toMatchObject({
				seq: page.seq,
				totals: overview.totals,
			})
			const count = h.requests.length
			await h.restart()
			const restored = await h.call('crew.chapters', { workId })
			expect(restored.rows).toEqual(page.rows)
			expect(h.requests.length).toBe(count)
			expect(item.proposalId).toBe(item.decisionRef.proposalId)
			const timeline = await h.call('session.get', {
				workId,
				sessionId: item.sessionId,
				proposalId: item.decisionRef.proposalId,
				limit: 3,
			})
			expect(timeline.relatedProposals.map((p) => p.proposalId)).toContain(
				item.proposalId,
			)
			const card = timeline.entries.find((e) => e.card?.cardId)
			if (!card?.card?.cardId) throw new Error('没有找到门禁卡。')
			const located = await h.call('session.get', {
				workId,
				sessionId: item.sessionId,
				cardId: card.card.cardId,
				limit: 1,
			})
			expect(located.entries.map((e) => e.entryId)).toEqual([card.entryId])
		},
		(p, _b, mode) => ({
			...artTransport(p, mode, () => 'draw'),
			offlineTurn: (n, raw) => {
				const body = JSON.parse(raw) as {
					messages: { role: string; content: unknown }[]
				}
				const last = body.messages.at(-1)
				if (
					last?.role === 'user' &&
					JSON.stringify(last.content).includes('art_inspect')
				) {
					const version = p.database
						.prepare(
							"SELECT candidate_id FROM asset_candidate WHERE asset_id='cg-bridge'",
						)
						.get()?.candidate_id
					if (!version) throw new Error('没有可供监修的候选。')
					const detail = { pass: true, reason: '桥和灯均符合设定。' }
					return kernelSse('art_inspect', {
						assetId: 'cg-bridge',
						versionId: String(version),
						verdict: 'pass',
						scores: {
							identity: 1,
							anchors: 1,
							description: 1,
							style: 1,
							artifacts: 1,
						},
						styleItems: {
							lineWeight: detail,
							skin: detail,
							shadowDepth: detail,
							fragmentTexture: detail,
						},
						failedChecks: [],
						feedback: '线条与色彩符合要求。',
					})
				}
				return assistant(n, raw)
			},
		}),
	)
})

it('同章并行绘制的两张插图分别定位各自的画师与监修', async () => {
	await replayScenario(
		async (h, p) => {
			for (const id of ['cg-left', 'cg-right']) pending(p, id)
			await scene(p, '@cg cg-left\n: 雪。 #aaaa\n@cg cg-right\n: 雨。 #bbbb')
			await plan(h, p)
			await start(h)
			const painting = h.events.flatMap((e) =>
				e.type === 'workflow.assetChanged' && e.payload.status === 'painting'
					? [e.payload]
					: [],
			)
			const { assets } = await h.call('workflow.chapter.chain', target)
			expect(assets.map((a) => a.assetId)).toEqual(['cg-left', 'cg-right'])
			expect(new Set(painting.map((e) => e.sessionId)).size).toBe(2)
			for (const { assetId, painter, artSupervisor } of assets) {
				const id = painting.find((e) => e.assetId === assetId)?.sessionId
				assert(id)
				expect(painter?.sessionId).toBe(id)
				expect(artSupervisor?.linkedSessionId).toBe(id)
				for (const role of ['painter', 'art_supervisor'] as const) {
					const { session } = await h.call('session.open', {
						workId,
						role,
						anchorKind: 'cg',
						anchorId: assetId,
					})
					expect(session.sessionId).toBe(
						role === 'painter' ? id : artSupervisor?.sessionId,
					)
				}
			}
		},
		(p, _b, mode) => ({
			...artTransport(p, mode, () => 'draw'),
			offlineTurn: assistant,
		}),
	)
})

it('K3：会话摘要和时间线按索引翻页，跨会话游标或锚点不能串读', async () => {
	await replayScenario(async (h, p) => {
		const producer = await h.call('session.open', {
			workId,
			role: 'producer',
			anchorKind: 'work',
			anchorId: workId,
		})
		const sessionId = producer.session.sessionId
		await h.call('session.send', {
			workId,
			sessionId,
			text: '请核对庭院的灯。',
		})
		await h.settled()
		expect(h.requests).toHaveLength(1)
		for (let i = 0; i < 72; i++) {
			const anchor = 'book-' + i
			p.store.upsertChapter({
				workId,
				chapterId: anchor,
				volumeId,
				title: '新雨',
				seq: 3 + i,
			})
			await h.call('session.open', {
				workId,
				role: 'writer',
				anchorKind: 'chapter',
				anchorId: anchor,
				title: '灯笼 ' + i,
			})
		}
		const list = {
			workId,
			volumeId,
			role: 'writer',
			statuses: ['idle'],
			query: '灯笼',
			limit: 13,
		} as const
		const first = await h.call('session.list', {
			...list,
			statuses: [...list.statuses],
		})
		expect(first.sessions).toHaveLength(13)
		expect(first.groupCounts).toEqual([{ role: 'writer', count: 72 }])
		assert(first.nextCursor, '72 个编剧会话应有下一页')
		const next = await h.call('session.list', {
			...list,
			statuses: [...list.statuses],
			cursor: first.nextCursor,
		})
		expect(
			new Set([...first.sessions, ...next.sessions].map((s) => s.sessionId))
				.size,
		).toBe(26)
		expect(
			(await h.call('session.list', { ...list, statuses: ['done'] })).sessions,
		).toEqual([])
		const records = Array.from({ length: 131 }, (_, i) =>
			p.store.appendSessionEntry({
				sessionId,
				kind: 'sync',
				origin: 'user',
				actor: 'user',
				content: { summary: '庭院记录 ' + i },
			}),
		)
		const recent = await h.call('session.get', { workId, sessionId, limit: 9 })
		expect(recent.entries.map((e) => e.entryId)).toEqual(
			records.slice(-9).map((e) => e.entryId),
		)
		assert.exists(recent.nextBeforeSeq, '最近 9 条之前还有记录')
		const previous = await h.call('session.get', {
			workId,
			sessionId,
			beforeSeq: recent.nextBeforeSeq,
			limit: 4,
		})
		expect(previous.entries.map((e) => e.entryId)).toEqual(
			records.slice(-13, -9).map((e) => e.entryId),
		)
		const centered = await h.call('session.get', {
			workId,
			sessionId,
			aroundEntryId: records[42].entryId,
			limit: 5,
		})
		expect(centered.entries.map((e) => e.entryId)).toEqual(
			records.slice(40, 45).map((e) => e.entryId),
		)
		await expect(
			h.call('session.get', {
				workId,
				sessionId: first.sessions[0].sessionId,
				aroundEntryId: records[42].entryId,
			}),
		).rejects.toThrow()
	})
})

it('C17 / C18 / C20 / R:611 / R:612 / R:613：分卷、截至章节、真实关系和使用位置；基准、变体、参考和候选按组读', async () => {
	await replayScenario(async (h, p) => {
		const base = 'courtyard/day'
		const variant = 'courtyard/night'
		const person = 'rin/coat/neutral'
		const status = 'confirmed' as const
		await p.write(projectFiles.character(scope, 'rin'), {
			formatVersion,
			entries: [
				{
					id: 'rin',
					name: '凛',
					originalName: '凜',
					aliases: ['小凛'],
					status,
					firstSeenChapter: chapterId,
					conflict: '披风颜色待定',
					appearance: {
						description: '蓝衣',
						anchorFeatures: ['银发', '短靴'],
						keyColors: { hair: '银', eyes: '蓝', clothing: '蓝' },
					},
					voice: {
						samples: [
							{ paragraphId: 'p0001', quote: '是雨。' },
							{ paragraphId: 'p0001', quote: '听。' },
						],
					},
					evidence: [{ chapterId, paragraphId: 'p0001' }],
					changes: [{ chapterId: 'ch-2', field: '衣服', value: '换上红衣' }],
				},
			],
		})
		await p.write(projectFiles.character(scope, 'alice'), {
			formatVersion,
			entries: [
				{
					id: 'alice',
					name: '爱丽丝',
					aliases: [],
					status,
					firstSeenChapter: chapterId,
				},
			],
		})
		await p.write(projectFiles.location(scope, 'courtyard'), {
			formatVersion,
			entries: [
				{
					id: 'courtyard',
					name: '庭院',
					status,
					description: '石桥横跨小池。',
					variants: [{ id: 'night', description: '灯笼照亮池面。' }],
					references: [{ path: 'garden.webp', description: '石桥构图' }],
				},
			],
		})
		await p.write(projectFiles.relations(scope), {
			formatVersion,
			entries: [
				{
					id: 'partners',
					from: 'rin',
					to: 'alice',
					status,
					description: '沿石桥同行的搭档',
				},
				{
					id: 'secret',
					from: 'alice',
					to: 'rin',
					status,
					revealedChapter: 'ch-2',
					description: '真实委托人',
				},
			],
		})
		await p.write(projectFiles.timeline(scope), {
			formatVersion,
			entries: [
				{ id: 'rain', chapterId, status, event: '入园' },
				{ id: 'sun', chapterId: 'ch-2', status, event: '揭秘' },
			],
		})
		await p.write(projectFiles.foreshadowing(scope), {
			formatVersion,
			entries: [
				{
					id: 'key',
					description: '发亮的钥匙',
					plantedChapter: chapterId,
					resolvedChapter: 'ch-2',
					status,
				},
			],
		})
		await p.write(projectFiles.glossary(scope), {
			formatVersion,
			entries: [
				{
					id: 'bridge',
					status,
					original: '橋',
					written: '桥',
					category: '地名',
					note: '指池边的石桥',
				},
			],
		})
		const original = await upload(h, base, 'blue', 0, 'location')
		await adoptStyledCharacter(h, p, person, 'navy', 'rin')
		const groupId = createAssetCandidateGroup(p, workId, [variant])
		const candidate = await registerPainterCandidate(p, {
			workId,
			volumeId,
			assetId: variant,
			kind: 'variant',
			baseAssetId: base,
			groupId,
			baseRef: original.currentContent,
			styleRef: p.store.getAsset(workId, 'main_visual')?.currentContent,
			imageData: await picture('black'),
		})
		await h.call('bibleAssets.adoptCandidate', {
			workId,
			assetId: variant,
			candidateId: candidate.candidate.candidateId,
			targetRevision: candidate.asset.revision,
		})
		await scene(
			p,
			'@bg courtyard/day\n@show rin/coat/neutral left\nrin: 夜雨。 #aaaa\n@bg courtyard/night\n: 灯火。 #bbbb',
		)
		await plan(h, p, { paint: false })
		await start(h)
		expect(h.requests.length).toBeGreaterThan(0)
		const early = { workId, volumeId, throughChapterId: chapterId }
		const facts = await h.call('bibleAssets.get', {
			...early,
			assetId: person,
			objectId: 'rin',
			domain: 'character',
		})
		expect(facts.uses).toEqual([
			{ chapterId, sceneId, usage: 'show', chapterRevision: 1 },
		])
		expect(facts.relations.map((r) => r.description)).toEqual([
			'沿石桥同行的搭档',
		])
		assert(facts.details, '凛应有角色设定')
		const rin = facts.details.bible.character[0]
		expect(rin).toMatchObject({
			name: '凛',
			originalName: '凜',
			aliases: ['小凛'],
			appearance: {
				keyColors: { hair: '银' },
				anchorFeatures: ['银发', '短靴'],
			},
			evidence: [{ chapterId, paragraphId: 'p0001' }],
			changes: [],
		})
		expect(rin.voice?.samples.map((s) => s.quote)).toEqual(['是雨。', '听。'])
		expect(facts.details?.conflicts).toEqual([
			{ id: 'rin', domain: 'character', reason: '披风颜色待定' },
		])
		const complete = await h.call('bibleAssets.get', {
			workId,
			objectId: 'rin',
			domain: 'character',
		})
		expect(complete.details?.bible.character[0].changes).toEqual([
			{ chapterId: 'ch-2', field: '衣服', value: '换上红衣' },
		])
		expect(complete.relations.map((r) => r.description)).toContain('真实委托人')
		const world = await h.call('bibleAssets.list', {
			...early,
			domain: 'world',
		})
		expect(world.outline?.chapters).toEqual([
			{ chapterId, progress: '看见了石桥。' },
		])
		expect(world.bible.timeline.map((t) => t.event)).toEqual(['入园'])
		expect(world.bible.foreshadowing).toEqual([
			{
				id: 'key',
				description: '发亮的钥匙',
				plantedChapter: chapterId,
				status,
			},
		])
		expect(world.bible.glossary[0].note).toBe('指池边的石桥')
		const garden = await h.call('bibleAssets.get', {
			...early,
			assetId: base,
			objectId: 'courtyard',
			domain: 'location',
		})
		expect(garden.asset?.currentContent).toEqual(original.currentContent)
		expect(garden.variants).toMatchObject([
			{
				assetId: variant,
				baseAssetId: base,
				cachePath: expect.stringMatching(/\.webp$/u),
			},
		])
		expect(garden.details?.bible.location).toEqual([
			{
				id: 'courtyard',
				name: '庭院',
				status,
				description: '石桥横跨小池。',
				variants: [{ id: 'night', description: '灯笼照亮池面。' }],
				references: [{ path: 'garden.webp', description: '石桥构图' }],
			},
		])
		assert(facts.asset?.assetId === person, '应上传至凛的原立绘')
		for (const kind of ['full_body', 'face'] as const) {
			await h.call('bibleAssets.uploadReference', {
				workId,
				assetId: person,
				targetRevision: facts.asset.revision,
				referenceKind: kind,
				filename: kind + '.png',
				note: '保留银色发饰。',
				dataBase64: (await picture('white')).toString('base64'),
			})
		}
		const afterRefs = await h.call('bibleAssets.get', {
			workId,
			assetId: person,
		})
		expect(afterRefs.references.map((r) => [r.referenceKind, r.note])).toEqual([
			['full_body', '保留银色发饰。'],
			['face', '保留银色发饰。'],
		])
		expect(afterRefs.asset?.revision).toBe(facts.asset.revision)
		expect(afterRefs.uses).toEqual(facts.uses)
		expect(afterRefs.relations.map((r) => r.description)).toContain(
			'沿石桥同行的搭档',
		)
		expect(afterRefs.details?.bible.character[0].id).toBe('rin')
		expect(afterRefs.asset?.currentContent).toEqual(facts.asset.currentContent)
		const pendingGroup = createAssetCandidateGroup(p, workId, [base])
		const ids = []
		for (const color of ['red', 'orange', 'green', 'purple', 'gold']) {
			const result = await registerPainterCandidate(p, {
				workId,
				volumeId,
				assetId: base,
				kind: 'location',
				groupId: pendingGroup,
				imageData: await picture(color),
			})
			ids.push(result.candidate.candidateId)
		}
		const list = await h.call('bibleAssets.list', {
			workId,
			domain: 'assets',
			query: 'courtyard',
			limit: 1,
		})
		expect(list.assets).toMatchObject([
			{
				assetId: base,
				pendingCount: 5,
				currentContent: original.currentContent,
			},
		])
		assert(list.nextCursor, '应可翻页查看庭院变体')
		const next = await h.call('bibleAssets.list', {
			workId,
			domain: 'assets',
			query: 'courtyard',
			limit: 1,
			cursor: list.nextCursor,
		})
		expect(next.assets.map((a) => a.assetId)).toEqual([variant])
		expect(next.nextCursor).toBeNull()
		const books = await h.call('bibleAssets.list', {
			workId,
			domain: 'character',
			query: '小凛',
		})
		expect(books.bible.character.map((c) => c.id)).toEqual(['rin'])
		const items: string[] = []
		let cursor: string | undefined
		do {
			const batch = await h.call('bibleAssets.candidates', {
				workId,
				assetId: base,
				groupId: pendingGroup,
				cursor,
				limit: 2,
			})
			expect(
				batch.candidates.every((c) => c.cachePath && c.state === 'pending'),
			).toBe(true)
			items.push(...batch.candidates.map((c) => c.candidateId))
			cursor = batch.nextCursor ?? undefined
		} while (cursor)
		expect(items.sort()).toEqual(ids.sort())
		await expect(
			h.call('bibleAssets.candidates', { workId, assetId: base, groupId }),
		).rejects.toThrow()
		await expect(
			h.call('bibleAssets.list', { workId, volumeId: 'wrong-volume' }),
		).rejects.toThrow()
	})
})

it('K3：机读句柄不掩盖文案中的编号泄漏', () => {
	const id = '00000000-0000-4000-8000-000000000001'
	expect(scanDtoForLeaks({ scopeId: id, seriesId: 'series-' + id })).toEqual([])
	expect(
		scanDtoForLeaks({
			title: '内部编号 ' + id,
			scopeId: '正文 ' + id,
			seriesId: '系列 ' + id,
		}),
	).toHaveLength(3)
})
