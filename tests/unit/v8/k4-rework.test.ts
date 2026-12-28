import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import sharp from 'sharp'
import { assert, expect, it } from 'vitest'
import type { CommandInput } from '../../../packages/creator/src/contract'
import { currentPublicationId } from '../../../packages/creator/src/domain/publication'
import {
	bindDecision,
	type Harness,
	replayScenario,
} from '../../fixtures/crew-decisions'
import {
	adoptStyledCharacter,
	artTransport,
	assistant,
	chapterId,
	failure,
	inspect,
	paint,
	pending,
	picture,
	plan,
	start as produce,
	ref,
	scene,
	sceneId,
	upload,
	volumeId,
	workId,
} from '../../fixtures/v8-k6'

const req = {
	workId,
	actionKind: 'batch_redraw' as const,
	targets: ['cg-bridge'],
	reason: '新视角',
}
async function start(h: Harness, i: CommandInput<'crew.rework.preview'>) {
	const preview = await h.call('crew.rework.preview', i)
	const { batchId } = await h.call('crew.rework.propose', {
		...i,
		previewRef: preview.previewRef,
		start: true,
	})
	if (!batchId) throw new Error('未建立批次')
	return { workId, batchId }
}
it('指定数量、保留正式图、真实画师回放、状态事件与结果', () =>
	replayScenario(
		async (h, p) => {
			pending(p, 'cg-bridge')
			const args = { ...req, count: 2 }
			const preview = await h.call('crew.rework.preview', args)
			expect(preview.usageRef.images).toBe(2)
			const key = await start(h, args)
			await h.idle()
			const result = await h.call('crew.rework.get', key)
			expect(result).toMatchObject({
				status: 'success',
				targets: [{ targetId: 'cg-bridge', status: 'success' }],
			})
			expect(result.targets[0].candidateIds).toHaveLength(2)
			expect(p.store.getAsset(workId, 'cg-bridge')?.currentContent).toBeNull()
			expect(
				h.events.some(
					(e) =>
						e.type === 'crew.reworkChanged' && e.payload.status === 'success',
				),
			).toBe(true)
			expect(h.requests.length).toBeGreaterThan(0)
		},
		(p, _, mode) => ({
			imageEngine: artTransport(p, mode, () => 'draw').imageEngine,
			offlineTurn: assistant,
		}),
	))

import { projectFiles } from '@novelive/format/model'
import {
	getAttempt,
	listAssetCandidates,
	registerPainterCandidate,
} from '../../../packages/creator/src/domain'
import { kernelSse, textSse } from '../../fixtures/kernel-sse'

it('第二张生成期间放弃已返回的第一张，不能因此多请求一张', async () => {
	let edits = 0
	let decline: () => Promise<void>
	await replayScenario(
		async (h, p) => {
			edits = 0
			const assetId = req.targets[0]
			pending(p, assetId)
			decline = async () => {
				const [first] = listAssetCandidates(p, workId, assetId)
				await h.call('bibleAssets.rejectCandidate', {
					workId,
					assetId,
					candidateId: first.candidateId,
				})
			}
			const key = await start(h, { ...req, count: 2 })
			await h.idle()
			expect(edits).toBe(2)
			expect((await h.call('crew.rework.get', key)).status).toBe('success')
			expect(
				listAssetCandidates(p, workId, assetId).map((c) => c.state),
			).toEqual(['rejected', 'pending'])
		},
		(p, _, mode) => ({
			imageEngine: artTransport(
				p,
				mode,
				() => 'draw',
				async () => {
					if (++edits === 2) await decline()
				},
			).imageEngine,
			offlineTurn: assistant,
		}),
	)
})

it('返工各角色只认实际成果；重写和重排接着做到重新发布', () =>
	replayScenario(
		async (h, p) => {
			await h.call('workflow.applyPreset', { workId, preset: 'full_auto' })
			for (const actionKind of [
				're_review_chapter',
				'restage_chapter',
				'resynthesize_volume',
				'redo_chapter',
			] as const) {
				const targets = [
					actionKind === 'resynthesize_volume' ? volumeId : chapterId,
				]
				const args = { ...req, actionKind, targets }
				const key = await start(h, args)
				await h.idle()
				const result = await h.call('crew.rework.get', key)
				expect(
					result,
					JSON.stringify(result) +
						JSON.stringify(
							p.store.listSessions(workId).map((s) =>
								p.store
									.listSessionEntries(s.sessionId)
									.filter((e) => e.kind === 'tool')
									.map((e) => e.content.message),
							),
						).slice(-850),
				).toMatchObject({
					status: 'success',
					targets: [{ targetId: targets[0], status: 'success' }],
				})
				expect(result.targets[0].outputRef).toBeTruthy()
				expect(
					p.database
						.prepare(
							"SELECT count(*) n FROM task_execution WHERE task_kind='production'",
						)
						.get()?.n,
				).toBe(0)
			}
			expect((await p.read(projectFiles.skeleton(volumeId))).overview).toBe(
				'雨后的庭院',
			)
			const doc = await p.read(projectFiles.chapter(ref))
			expect(
				(await p.readFile(projectFiles.scene(ref, doc.sceneIds[0]))).toString(),
			).toContain('新编剧稿')
			// 新稿不能停在光秃秃的剧本上。
			const chapter = p.store.getChapter(workId, chapterId)
			expect(currentPublicationId(p, workId, chapterId)).toBeTruthy()
			expect(chapter?.status).toBe('published')
		},
		(p, _, mode) => ({
			imageEngine: artTransport(p, mode, () => 'draw').imageEngine,
			offlineTurn: (_, body) => {
				const last = JSON.parse(body).messages.at(-1)
				if (last.role === 'tool') return textSse('完成。')
				if (body.includes('art_paint')) return paint('cg-bridge')
				if (body.includes('art_inspect'))
					return inspect('cg-bridge', undefined, 'pass')
				const prompt = JSON.stringify(last)
				if (body.includes('# 编剧备料（Writer notes）'))
					return textSse('第一段交代雨后庭院。')
				if (prompt.includes('review_submit'))
					return kernelSse('review_submit', {
						chapterId,
						verdict: 'pass',
						summary: '符合原文。',
						issues: [],
					})
				if (prompt.includes('art_direct')) {
					const text = (path: string) =>
						readFileSync(join(p.root, path), 'utf8')
					const { sceneIds } = JSON.parse(text(projectFiles.chapter(ref).path))
					const nvs = text(projectFiles.scene(ref, sceneIds[0]))
					const lineId = /#([0-9a-f]{4})/.exec(nvs)?.[1]
					assert(lineId)
					return kernelSse('art_direct', {
						chapterId,
						summary: '雨夜用远景交代环境，让人物的动作成为画面重点。',
						scenes: [
							{
								sceneId: sceneIds[0],
								aftermath: [{ lineId, mode: 'end' }],
								directives: [
									{
										atLineId: lineId,
										op: 'cg',
										asset: 'cg-bridge',
									},
								],
								newAssets: [
									{
										id: 'cg-bridge',
										kind: 'cg',
										name: '石桥',
										description: '石桥',
									},
								],
							},
						],
					})
				}
				if (prompt.includes('bible_write'))
					return kernelSse('bible_write', {
						collection: 'outline',
						entry: { overview: '雨后的庭院' },
					})
				return textSse('scene 黄昏\nsource p0001-p0001\n\n: 新编剧稿。 #bbbb\n')
			},
		}),
	))
it('重画整章：先换立绘，表情照新立绘画，剧本不动，重新发布', () => {
	const base = 'rin/coat/neutral'
	const face = 'rin/coat/earnest'
	let repainting = false
	return replayScenario(
		async (h, p) => {
			repainting = false
			await p.write(
				projectFiles.character({ workId, volumeId, level: 'work' }, 'rin'),
				{
					formatVersion: 1,
					entries: [
						{ id: 'rin', name: '凛', aliases: [], status: 'confirmed' },
					],
				},
			)
			for (const assetId of [base, face])
				p.store.upsertAsset({
					workId,
					assetId,
					kind: assetId === base ? 'character' : 'expression',
					baseAssetId: assetId === base ? undefined : base,
					scopeId: workId,
					scopeLevel: 'work',
					filePath: `assets/${assetId}.webp`,
					metadata: { characterId: 'rin', outfitId: 'coat', chapterId },
				})
			const asset = (id: string) => {
				const found = p.store.getAsset(workId, id)
				assert(found?.currentContent)
				return found
			}
			await scene(p, `@show ${face} left\nrin: 石桥灯火。 #1111`)
			await plan(h, p)
			await produce(h)
			const before = currentPublicationId(p, workId, chapterId)
			const old = asset(base).currentContent
			const revision = p.store.getChapter(workId, chapterId)?.revision
			assert(before)
			repainting = true
			await start(h, { ...req, actionKind: 'repaint', targets: [chapterId] })
			await h.idle()
			expect(asset(base).currentContent).not.toEqual(old)
			expect(asset(base).status).toBe('drawn')
			expect(asset(face).status).toBe('drawn')
			expect(
				listAssetCandidates(p, workId, face).at(-1)?.baseRef?.contentId,
			).toBe(asset(base).currentContent?.contentId)
			expect(currentPublicationId(p, workId, chapterId)).not.toBe(before)
			expect(p.store.getChapter(workId, chapterId)?.revision).toBe(revision)
			expect(h.requests.at(-1)).toContain(req.reason)
			// 只补缺的：画好的立绘不在清单里。
			p.store.updateAssetStatus(workId, face, 'placeholder')
			const missing = await h.call('crew.rework.preview', {
				...req,
				actionKind: 'repaint',
				targets: [chapterId],
				missingOnly: true,
			})
			expect(missing.repaintIds).toEqual([face])
		},
		(p, _, mode) => ({
			imageEngine: {
				async renderImage(request) {
					const drawn = await artTransport(
						p,
						mode,
						() => 'draw',
						undefined,
						true,
					).imageEngine.renderImage(request)
					// 重画出来的图要和原来的不一样，才看得出表情照的是哪张。
					return repainting
						? {
								...drawn,
								bytes: await sharp(drawn.bytes)
									.negate({ alpha: false })
									.png()
									.toBuffer(),
							}
						: drawn
				},
			},
			offlineTurn: (_n, body) => {
				const last = JSON.parse(body).messages.at(-1)
				const assetId = JSON.stringify(last.content).match(
					/资产「([^」]+)」/u,
				)?.[1]
				return last.role === 'user' && assetId
					? kernelSse('art_paint', {
							assetId,
							kind: assetId === base ? 'character' : 'expression',
							subject: '穿外套的凛',
							pose: '正面站立',
							mood: '恳切',
							expressionCue: '眉微蹙，直视前方',
						})
					: textSse('完成。')
			},
		}),
	)
})

it('按角色重画只派发冻结清单，镜头里的过期插画和同章待画、待修图不跟着重试', () => {
	const base = 'rin/coat/neutral'
	return replayScenario(
		async (h, p) => {
			p.store.upsertAsset({
				workId,
				assetId: base,
				kind: 'character',
				scopeId: workId,
				scopeLevel: 'work',
				filePath: `assets/${base}.webp`,
				metadata: { characterId: 'rin', outfitId: 'coat', chapterId },
			})
			await upload(h, 'cg-bridge', 'green')
			await scene(
				p,
				`@show ${base} left\n: 旅人。 #1111\n@cg cg-bridge\n: 石桥。 #2222`,
			)
			await scene(p, `@show ${base} right\n: 灯下。 #3333`, 'ch-2')
			await plan(h, p, { paint: false })
			await produce(h)
			assert(currentPublicationId(p, workId, chapterId))
			const shared = await h.call('workflow.publication', {
				workId,
				chapterId: 'ch-2',
			})
			expect(shared.placeholderIds).toEqual([base])
			await plan(h, p)
			p.store.updateAssetStatus(workId, 'cg-bridge', 'stale', {
				bumpRevision: true,
			})
			pending(p, 'cg-tree')
			pending(p, 'cg-garden')
			p.store.updateAssetStatus(workId, 'cg-garden', 'needs_attention')
			const others = ['cg-bridge', 'cg-tree', 'cg-garden']
			const before = others.map((id) => p.store.getAsset(workId, id))
			const args = {
				...req,
				actionKind: 'repaint' as const,
				targets: [chapterId],
			}
			expect((await h.call('crew.rework.preview', args)).repaintIds).toContain(
				'cg-bridge',
			)
			const scoped = { ...args, characterIds: ['rin'] }
			expect((await h.call('crew.rework.preview', scoped)).repaintIds).toEqual([
				base,
			])
			const from = h.requests.length
			await start(h, scoped)
			await h.idle()
			const dispatched = h.requests.slice(from).flatMap((body) => {
				const last = JSON.parse(body).messages.at(-1)
				if (last.role !== 'user') return []
				return (
					JSON.stringify(last.content)
						.match(/美术资产「([^」]+)」/u)
						?.slice(1) ?? []
				)
			})
			expect(dispatched).toEqual([base])
			expect(p.store.getAsset(workId, base)?.status).toBe('drawn')
			expect(others.map((id) => p.store.getAsset(workId, id))).toEqual(before)
			expect(currentPublicationId(p, workId, 'ch-2')).toBe(shared.publicationId)
		},
		(p, _, mode) => ({
			imageEngine: artTransport(p, mode, () => 'draw', undefined, true)
				.imageEngine,
			offlineTurn: (_, raw) =>
				JSON.parse(raw).messages.at(-1).role === 'tool'
					? textSse('完成。')
					: kernelSse('art_paint', {
							assetId: base,
							kind: 'character',
							characterId: 'rin',
							subject: '穿外套的旅人',
							pose: '静立',
							mood: '平静',
						}),
		}),
	)
})

it('重排写完一场后断线，重开只补遗漏的场次，再复查整章疑点', () => {
	const second = 'abcd1234'
	let turns = 0
	return replayScenario(
		async (h, p) => {
			await h.call('workflow.applyPreset', { workId, preset: 'full_auto' })
			const file = projectFiles.chapter(ref)
			await p.write(file, {
				...(await p.read(file)),
				sceneIds: [sceneId, second],
			})
			// 两场都实际清除旧调度；空场重交不应产生新版本。
			await scene(p, '@hide left\n: 灯下，雨声渐远。 #aaaa')
			await p.writeFile(
				projectFiles.scene(ref, second),
				'scene 门外\nsource p0001-p0001\n\n@hide right\nrin: 等等。 #aaaa\nrin: 别走。 #bbbb\nrin: 好吗？ #cccc\nrin: 求你。 #dddd\n',
			)
			const key = await start(h, {
				...req,
				actionKind: 'restage_chapter',
				targets: [chapterId],
			})
			await h.idle()
			expect(p.store.getChapter(workId, chapterId)?.revision).toBe(2)
			const source = async (id: string) =>
				(await p.readFile(projectFiles.scene(ref, id))).toString()
			expect(await source(sceneId)).not.toContain('@hide')
			expect(await source(second)).toContain('@hide right')
			await h.restart()
			await h.call('crew.resume', { workId })
			await h.idle()
			expect(await source(second)).not.toContain('@hide')
			const result = await h.call('crew.rework.get', key)
			expect(result, JSON.stringify(result)).toMatchObject({
				status: 'success',
			})
			const requests = h.requests
				.filter((raw) => raw.includes('# 导演（Director）'))
				.map((raw) => JSON.stringify(JSON.parse(raw).messages.at(-1).content))
			expect(requests).toHaveLength(4)
			expect(requests[2]).toContain(second)
			expect(requests[2]).not.toContain(sceneId)
			expect(requests[3]).toContain('没有上台')
			expect(p.store.getChapter(workId, chapterId)?.revision).toBe(3)
		},
		() => ({
			offlineTurn: (n, body) => {
				if (!body.includes('# 导演（Director）')) return assistant(n, body)
				turns++
				if (turns === 2) return new Response(null, { status: 401 })
				if (turns === 4) return textSse('门外只传来声音，不必上台。')
				return kernelSse('art_direct', {
					chapterId,
					summary: '门外的呼喊只闻其声。',
					scenes: [
						{
							sceneId: turns === 1 ? sceneId : second,
							replaceScene: true,
							directives: [],
						},
					],
				})
			},
		}),
	)
})

it('同一导演会话上次已交齐，本次只交一场不能沿用旧回执通过', () => {
	const other = 'abcd1234'
	let turns = 0
	return replayScenario(
		async (h, p) => {
			await h.call('workflow.applyPreset', { workId, preset: 'full_auto' })
			const file = projectFiles.chapter(ref)
			await p.write(file, {
				...(await p.read(file)),
				sceneIds: [sceneId, other],
			})
			await p.writeFile(
				projectFiles.scene(ref, other),
				'scene 门外\nsource p0001-p0001\n\n: 门外下着雨。 #bbbb\n',
			)
			const input = {
				...req,
				actionKind: 'restage_chapter' as const,
				targets: [chapterId],
			}
			const first = await start(h, input)
			await h.idle()
			expect((await h.call('crew.rework.get', first)).status).toBe('success')
			const second = await start(h, { ...input, reason: '改用人物近景' })
			const [after] = (await h.idle()).entries
			expect(after.state).toBe('needs_attention')
			expect((await h.call('crew.rework.get', second)).status).not.toBe(
				'success',
			)
			const requests = h.requests.filter((raw) =>
				raw.includes('# 导演（Director）'),
			)
			const last = JSON.stringify(
				JSON.parse(requests.at(-1) ?? '{}').messages.at(-1).content,
			)
			expect(last).toContain(other)
			expect(last).not.toContain(sceneId)
		},
		() => ({
			offlineTurn: (n, raw) => {
				if (!raw.includes('# 导演（Director）')) return assistant(n, raw)
				turns++
				if (turns > 2) return textSse('整章排好了。')
				return kernelSse('art_direct', {
					chapterId,
					summary: '庭院转入门外的雨景。',
					scenes: (turns === 1 ? [sceneId, other] : [sceneId]).map((id) => ({
						sceneId: id,
						replaceScene: true,
						directives: [{ op: 'bg', asset: 'yard/night', atLineId: '' }],
						newAssets: [
							{
								kind: 'location',
								id: 'yard/night',
								name: '庭院',
								description: '夜色中的庭院',
							},
						],
					})),
				})
			},
		}),
	)
})

it('重排断在半路：任务留着，继续后接着做完，会话里不露给模型的指令', () => {
	let down = true
	return replayScenario(
		async (h, p) => {
			await h.call('workflow.applyPreset', { workId, preset: 'full_auto' })
			const key = await start(h, {
				...req,
				actionKind: 'restage_chapter',
				targets: [chapterId],
			})
			await h.idle()
			expect((await h.call('crew.queue', {})).entries[0]).toMatchObject({
				state: 'needs_attention',
				canResume: true,
			})
			down = false
			await h.call('crew.resume', { workId })
			await h.idle()
			expect(await h.call('crew.rework.get', key)).toMatchObject({
				status: 'success',
			})
			const director = p.store
				.listSessions(workId)
				.find((s) => s.role === 'director')
			const { entries } = await h.call('session.get', {
				workId,
				sessionId: director?.sessionId ?? '',
			})
			expect(JSON.stringify(entries)).not.toContain('replaceScene')
		},
		() => ({
			offlineTurn: (_, body) => {
				if (down) return new Response(null, { status: 401 })
				const last = JSON.parse(body).messages.at(-1)
				return last.role === 'tool'
					? textSse('完成。')
					: kernelSse('art_direct', {
							chapterId,
							summary: '雨夜用远景交代环境，让人物的动作成为画面重点。',
							scenes: [
								{
									sceneId,
									replaceScene: true,
									directives: [{ op: 'bg', asset: 'yard/night', atLineId: '' }],
									newAssets: [
										{
											kind: 'location',
											id: 'yard/night',
											name: '庭院',
											description: '夜色中的庭院',
										},
									],
								},
							],
						})
			},
		}),
	)
})

it.each([1, 2])(
	'返工首张结果不明，后续目标仍交付；核对只补原候选，不替换正式图（每图 %i 张）',
	async (count) => {
		let images: string[]
		await replayScenario(
			async (h, p) => {
				for (const id of ['cg-bridge', 'cg-tree']) pending(p, id)
				const key = await start(h, {
					...req,
					targets: ['cg-bridge', 'cg-tree'],
					count,
				})
				await h.idle()
				const batch = await h.call('crew.rework.get', key)
				const [first, second] = batch.targets
				expect(first.status).toBe('failed')
				expect(second.status).toBe('success')
				expect(second.candidateIds).toHaveLength(count)
				const { item } = await failure(h, first.targetId)
				assert(item.imageDeliveryUnknown)
				await expect(
					h.call('crew.rework.retryFailed', {
						...key,
						targetIds: [first.targetId],
					}),
				).rejects.toThrow()
				expect(images).toHaveLength(count + 1)
				await h.call('crew.request.retry', {
					workId,
					...item.imageDeliveryUnknown,
				})
				await h.idle()
				expect(images).toHaveLength(count + 2)
				expect(images.at(-1)).toContain(first.targetId)
				const result = await h.call('crew.rework.get', key)
				expect(result.targets[1]).toEqual(second)
				expect(result.targets[0].candidateIds).toHaveLength(1)
				expect(result.status).toBe(count === 1 ? 'success' : 'partial_failure')
				expect(
					p.store.getAsset(workId, first.targetId)?.currentContent,
				).toBeNull()
				assert(item.failedAttemptId)
				expect(getAttempt(p, workId, item.failedAttemptId).status).toBe(
					'candidate',
				)
			},
			(p, _, mode) => {
				const t = artTransport(p, mode, () =>
					images.length === 1 ? 'unknown' : 'draw',
				)
				images = t.requests
				return { ...t, offlineTurn: assistant }
			},
		)
	},
)

it.each(['current', 'before', 'queued'] as const)(
	'已采用的共享图只补返工候选，确认前后均核对原稿（%s）',
	async (change) => {
		let images: string[]
		await replayScenario(
			async (h, p) => {
				const assetId = req.targets[0]
				await plan(h, p)
				const original = await upload(h, assetId, 'navy')
				for (const id of [chapterId, 'ch-2']) {
					await scene(p, '@cg cg-bridge\n: 雨。 #aaaa', id)
					p.database
						.prepare('INSERT INTO chapter_asset_ref VALUES (?,?,?,?,?,1,?)')
						.run(workId, id, 1, sceneId, assetId, 'cg')
				}
				const key = await start(h, req)
				await h.idle()
				const { item, binding } = await failure(h, assetId)
				assert(item.imageDeliveryUnknown)
				const exact = { workId, ...item.imageDeliveryUnknown }
				const edit = p.database.prepare(
					'UPDATE chapter SET revision=revision+1 WHERE work_id=? AND chapter_id=?',
				)
				const status = async () =>
					(await h.call('crew.item', { workId, itemId: item.itemId })).status
				expect(p.store.getAsset(workId, assetId)?.status).toBe('drawn')
				if (change === 'before') {
					edit.run(workId, chapterId)
					await expect(h.call('crew.request.retry', exact)).rejects.toThrow()
					expect(await status()).toBe('open')
					expect(
						p.database
							.prepare(
								'SELECT state,retry_approved_at FROM model_request WHERE request_key=?',
							)
							.get(exact.requestKey),
					).toEqual({ state: 'unknown', retry_approved_at: null })
					expect(images).toHaveLength(1)
					return
				}
				if (change === 'queued') await h.call('crew.stop', { workId })
				else await h.call('crew.start', { workId, autoStart: false })
				await h.call('crew.request.retry', exact)
				if (change === 'queued') {
					expect(await status()).toBe('in_progress')
					edit.run(workId, chapterId)
					await h.call('crew.resume', { workId })
				}
				await h.idle()
				const result = await h.call('crew.rework.get', key)
				if (change === 'queued') {
					expect(images).toHaveLength(1)
					expect(result.status).toBe('stale')
					expect(await status()).toBe('superseded')
					expect(getAttempt(p, workId, binding.failedAttemptId).status).toBe(
						'superseded',
					)
				} else {
					expect(images).toHaveLength(2)
					expect(await status()).toBe('resolved')
					expect(result.targets[0].candidateIds).toHaveLength(1)
					expect(p.store.getChapter(workId, 'ch-2')?.published).toBe(true)
				}
				expect(p.store.getAsset(workId, assetId)).toMatchObject({
					status: 'drawn',
					currentContent: original.currentContent,
					revision: original.asset.revision,
				})
			},
			(p, _, mode) => {
				const t = artTransport(p, mode, () =>
					images.length === 1 ? 'unknown' : 'draw',
				)
				images = t.requests
				return { ...t, offlineTurn: assistant }
			},
		)
	},
)

it('共享图真实位置、跨筛选选择、冻结去重、部分失败与只重试失败项', () =>
	replayScenario(
		async (h, p) => {
			for (const id of ['cg-bridge', 'cg-tree']) pending(p, id)
			const uses = p.database.prepare(
				'INSERT INTO chapter_asset_ref VALUES (?,?,?,?,?,1,?)',
			)
			for (const id of [chapterId, 'ch-2'])
				uses.run(workId, id, 1, sceneId, 'cg-bridge', 'cg')
			uses.run(workId, chapterId, 1, sceneId, 'cg-tree', 'cg')
			const scoped = await h.call('crew.rework.scope', {
				workId,
				chapterIds: ['ch-2'],
				selectedIds: ['cg-tree'],
			})
			expect(scoped.selectedIds).toEqual(['cg-tree'])
			expect(scoped.targets).toMatchObject([
				{
					targetId: 'cg-bridge',
					kind: 'cg',
					uses: [{ chapterId: 'ch-2', sceneId }],
					sharedUses: [{ chapterId, sceneId }],
				},
			])
			const request = {
				...req,
				actionKind: 'redraw_chapter_assets' as const,
				targets: [chapterId, 'ch-2'],
			}
			const preview = await h.call('crew.rework.preview', request)
			expect(preview.frozenTargets).toHaveLength(2)
			expect(preview.usageRef.images).toBe(2)
			const key = await start(h, request)
			await h.idle()
			const batch = await h.call('crew.rework.get', key)
			expect(batch.status, JSON.stringify(batch)).toBe('partial_failure')
			const bridge = batch.targets.find((t) => t.targetId === 'cg-bridge')
			const tree = batch.targets.find((t) => t.targetId === 'cg-tree')
			assert(tree?.executionId, '失败的树图应有原始执行记录')
			expect(bridge?.status).toBe('success')
			expect(tree.status).toBe('failed')
			await expect(
				h.call('crew.rework.retryFailed', { ...key, targetIds: ['cg-bridge'] }),
			).rejects.toThrow()
			await h.call('crew.rework.retryFailed', {
				...key,
				targetIds: ['cg-tree'],
			})
			await h.idle()
			const retried = await h.call('crew.rework.get', key)
			expect(retried.status, JSON.stringify(retried)).toBe('success')
			expect(retried.targets.find((t) => t.targetId === 'cg-bridge')).toEqual(
				bridge,
			)
			const retry = retried.targets.find((t) => t.targetId === 'cg-tree')
			assert(retry?.executionId, '重试应生成新执行')
			expect(retry.executionId).not.toBe(tree.executionId)
		},
		(p, _, mode) => {
			let first = true
			return {
				imageEngine: artTransport(p, mode, (prompt) => {
					if (first && prompt.includes('cg-tree')) {
						first = false
						return 'refuse'
					}
					return 'draw'
				}).imageEngine,
				offlineTurn: assistant,
			}
		},
	))
it('单图改画面绑定失败与方案版本，批准前不启动，与原图重试共用一份认领', () =>
	replayScenario(
		async (h, p) => {
			pending(p, 'cg-bridge')
			await scene(p, '@cg cg-bridge\n: 天凉。 #aaaa')
			await plan(h, p)
			await produce(h)
			const { binding: b } = await failure(h, 'cg-bridge')
			const rows = await h.call('crew.rework.scope', {
				workId,
				failedOnly: true,
			})
			expect(rows.targets[0]).toMatchObject({
				failedAttemptId: b.failedAttemptId,
				itemId: b.itemId,
			})
			const proposal = await h.call('crew.rework.propose', {
				...req,
				actionKind: 'art.desensitize',
				itemId: b.itemId,
				failedAttemptId: b.failedAttemptId,
				proposedVisual: '改为雨中的远景。',
			})
			expect(proposal.batchId).toBeUndefined()
			const original = getAttempt(p, workId, b.failedAttemptId)
			assert(proposal.planRevision, '改画面提案须保留原计划版本')
			expect(proposal.planRevision).toBe(original.input.planRevision)
			const ref = (await failure(h, 'cg-bridge')).item.decisionRef
			assert(ref, '改画面后应有待决定的提案')
			expect(ref.proposalId).toBe(proposal.proposalId)
			const binding = {
				assetId: b.assetId,
				failedAttemptId: b.failedAttemptId,
				planRevision: proposal.planRevision,
			}
			await expect(
				h.call(
					'session.proposal.resolve',
					bindDecision(ref, { ...binding, planRevision: 'wrong' }),
				),
			).rejects.toThrow()
			const approved = await h.call(
				'session.proposal.resolve',
				bindDecision(ref, binding),
			)
			const late = await h.call('workflow.asset.retry', { ...b, mode: 'same' })
			expect(late.claimId).toBe(approved.receipt.decisionId)
			await h.idle()
			const execution = getAttempt(p, workId, late.attemptId)
			expect(execution.input.description).toContain('改为雨中的远景。')
			expect(execution.status).toBe('adopted')
		},
		(p, _, mode) => {
			let n = 0
			return {
				imageEngine: artTransport(p, mode, () => (n++ ? 'draw' : 'refuse'))
					.imageEngine,
				offlineTurn: assistant,
			}
		},
	))

it('来源候选和选择的参考随实际绘制，跨目标拒绝，停止仅阻止本批', () => {
	let seen = 0
	const entered = Promise.withResolvers<void>()
	let release = Promise.withResolvers<void>()
	let pause = false
	return replayScenario(
		async (h, p, _, mode) => {
			pause = false
			pending(p, 'cg-bridge')
			const key = await start(h, req)
			await h.idle()
			const seed = (await h.call('crew.rework.get', key)).targets[0]
			expect(seed.candidateIds).toHaveLength(1)
			pending(p, 'cg-tree')
			const args = { ...req, candidateId: seed.candidateIds[0] }
			await expect(
				h.call('crew.rework.preview', { ...args, targets: ['cg-tree'] }),
			).rejects.toThrow()
			const revised = await start(h, args)
			await h.idle()
			expect((await h.call('crew.rework.get', revised)).status).toBe('success')
			expect(seen).toBeGreaterThan(0)
			expect(
				(await h.call('crew.rework.get', key)).targets[0].candidateIds,
			).toEqual(seed.candidateIds)
			pause = true
			release = Promise.withResolvers<void>()
			const cancel = await start(h, { ...req, count: 3 })
			if (mode === 'record') await entered.promise
			try {
				const stopped = await h.call('crew.rework.stop', cancel)
				expect(stopped.status).toBe('stopped')
			} finally {
				release.resolve()
			}
			await h.idle()
			expect(
				(await h.call('crew.rework.get', cancel)).targets[0].candidateIds
					.length,
			).toBeLessThan(3)
			expect((await h.call('crew.rework.get', key)).status).toBe('success')
		},
		(p, _, mode) => ({
			imageEngine: artTransport(
				p,
				mode,
				() => 'draw',
				async (_prompt, refs) => {
					if (refs.some((r) => r.role === 'identity')) seen++
				},
			).imageEngine,
			offlineTurn: assistant,
			beforeModel: async (_, role) => {
				if (pause && role === 'painter') {
					entered.resolve()
					await release.promise
				}
			},
		}),
	)
})
it('K1 提案不偷跑；按角色选择造型，按状态与地点保留原选择', () =>
	replayScenario(
		async (h, p) => {
			const id = 'ren/neutral'
			await adoptStyledCharacter(h, p, id, 'blue', 'ren')
			p.store.updateAssetStatus(workId, id, 'stale', { bumpRevision: true })
			const expected = await h.call('crew.rework.scope', {
				workId,
				characterIds: ['ren'],
				staleOnly: true,
			})
			expect(expected.targets[0]).toMatchObject({
				targetId: id,
				characterIds: ['ren'],
				stale: true,
			})
			const location = await h.call('crew.rework.scope', {
				workId,
				locationIds: ['garden'],
				selectedIds: [id],
			})
			expect(location).toEqual({ targets: [], selectedIds: [id] })
			const proposal = await h.call('crew.rework.propose', {
				...req,
				actionKind: 'redraw_character_sprites',
				targets: ['ren'],
			})
			expect(proposal.frozenTargets?.map((t) => t.targetId)).toEqual([id])
			assert(proposal.batchId, '角色重画提案应生成待执行批次')
			const key = { workId, batchId: proposal.batchId }
			expect((await h.call('crew.rework.get', key)).status).toBe('proposed')
			expect(h.requests).toEqual([])
			const { decisionRef } = await h.item()
			await h.call(
				'session.proposal.resolve',
				bindDecision(decisionRef, { batchId: key.batchId, choice: 'execute' }),
			)
			await h.idle()
			const done = await h.call('crew.rework.get', key)
			expect(done.status, JSON.stringify(done)).toBe('success')
			expect(done.targets[0].candidateIds).toHaveLength(1)
			expect(p.store.getAsset(workId, id)?.status).toBe('stale')
		},
		(p, _, mode) => ({
			imageEngine: artTransport(p, mode, () => 'draw', undefined, true)
				.imageEngine,
			offlineTurn: (_, raw) =>
				JSON.parse(raw).messages.at(-1).role === 'tool'
					? textSse('完成。')
					: kernelSse('art_paint', {
							assetId: 'ren/neutral',
							kind: 'character',
							characterId: 'ren',
							subject: '一位旅者',
							pose: '静立',
							mood: '平静',
						}),
		}),
	))

it('参考附件身份、全身/脸部说明、候选数组与明确放弃，变更后批准不抢占旧提案', () =>
	replayScenario(
		async (h, p) => {
			const assetId = 'cg-bridge'
			const a = await upload(h, assetId, 'blue')
			const ids = []
			for (const referenceKind of ['face', 'full_body'] as const) {
				const { reference } = await h.call('bibleAssets.uploadReference', {
					workId,
					assetId,
					targetRevision: a.asset.revision,
					filename: referenceKind + '.png',
					referenceKind,
					note: '保留轮廓',
					dataBase64: (await picture('red')).toString('base64'),
				})
				ids.push(reference.referenceId)
			}
			const args = { ...req, referenceIds: [ids[0]], count: 2 }
			const preview = await h.call('crew.rework.preview', args)
			expect(preview.referenceIds).toEqual([ids[0]])
			await expect(
				h.call('crew.rework.preview', {
					...args,
					referenceIds: ['not-selected'],
				}),
			).rejects.toThrow()
			const key = await start(h, args)
			await h.idle()
			const results = await h.call('crew.rework.get', key)
			const { groupId } = results.targets[0]
			assert(groupId, '重画完成应生成候选组')
			const inspect = () =>
				h.call('session.open', {
					workId,
					role: 'art_supervisor',
					anchorKind: 'cg',
					anchorId: assetId,
				})
			const { session: painter } = await h.call('session.open', {
				workId,
				role: 'painter',
				anchorKind: 'cg',
				anchorId: assetId,
			})
			const inspection = await inspect()
			expect(inspection.created).toBe(false)
			expect(inspection.session.linkedSessionId).toBe(painter.sessionId)
			expect((await inspect()).session.sessionId).toBe(
				inspection.session.sessionId,
			)
			const group = { workId, groupId }
			const pending = await h.call('bibleAssets.candidateGroup', group)
			expect(pending.state).toBe('pending')
			expect(pending.targets[0].candidates.map((c) => c.candidateId)).toEqual(
				results.targets[0].candidateIds,
			)
			expect(
				(await h.call('bibleAssets.abandonCandidate', { ...group, assetId }))
					.state,
			).toBe('closed')
			expect(p.store.getAsset(workId, assetId)?.currentContent).toEqual(
				a.currentContent,
			)
			const proposed = await h.call('crew.rework.propose', req)
			const item = await h.call('crew.item', {
				workId,
				itemId: proposed.proposalId,
			})
			assert(
				item.decisionRef && proposed.batchId,
				'修改素材前必须有可执行的提案和批次',
			)
			await upload(h, assetId, 'green', a.asset.revision)
			await expect(
				h.call(
					'session.proposal.resolve',
					bindDecision(item.decisionRef, {
						batchId: proposed.batchId,
						choice: 'execute',
					}),
				),
			).rejects.toThrow()
			expect(
				p.database
					.prepare('SELECT 1 FROM decision WHERE proposal_id=?')
					.get(proposed.proposalId),
			).toBeUndefined()
		},
		(p, _, mode) => ({
			offlineTurn: assistant,
			imageEngine: artTransport(
				p,
				mode,
				() => 'draw',
				async (_, refs) => {
					expect(refs.filter((r) => r.role === 'identity')).toHaveLength(1)
					expect(refs.some((r) => r.label.includes('保留轮廓'))).toBe(true)
				},
			).imageEngine,
		}),
	))
it('换基准后，旧差分不得成为正式图或清除过期标记；地点和变体范围按真实依赖筛选', () =>
	replayScenario(async (h, p) => {
		const base = 'courtyard/day',
			assetId = 'courtyard/night'
		const current = await upload(h, base, 'navy', 0, 'location')
		const create = () =>
			registerPainterCandidate(p, {
				workId,
				volumeId,
				assetId,
				kind: 'variant',
				baseAssetId: base,
				baseRef: current.currentContent,
				metadata: { locationId: 'courtyard' },
				imageData: pictureBytes,
			})
		const pictureBytes = await picture('black')
		const first = await create()
		await h.call('bibleAssets.adoptCandidate', {
			workId,
			assetId,
			candidateId: first.candidate.candidateId,
			targetRevision: first.asset.revision,
		})
		const old = await create()
		await upload(h, base, 'grey', current.asset.revision, 'location')
		const scope = await h.call('crew.rework.scope', {
			workId,
			staleOnly: true,
			locationIds: ['courtyard'],
		})
		expect(
			scope.targets.some(
				(t) => t.targetId === assetId && t.inputRef.baseAssetId === base,
			),
		).toBe(true)
		const draft = await h.call('crew.draft.put', {
			workId,
			kind: 'review',
			ownerId: assetId,
			baseRevision: old.asset.revision,
			content: { visual: { assetId, candidateId: old.candidate.candidateId } },
		})
		await expect(
			h.call('workflow.stage.preview', {
				workId,
				draftId: draft.draft.draftId,
			}),
		).rejects.toThrow()
		expect(p.store.getAsset(workId, assetId)?.status).toBe('stale')
		// 换回原来那张基准：差分重新对得上，不用重画。
		await upload(
			h,
			base,
			'navy',
			p.store.getAsset(workId, base)?.revision ?? 0,
			'location',
		)
		expect(p.store.getAsset(workId, assetId)?.status).toBe('drawn')
	}))
