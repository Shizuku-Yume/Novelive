import { formatVersion, projectFiles } from '@novelive/format/model'
import { expect, it } from 'vitest'
import type { DecisionRef } from '../../../packages/creator/src/contract'
import { expireStalePendingProposals } from '../../../packages/creator/src/domain/items'
import {
	bindDecision,
	type Harness,
	noChapterModel,
	prepareVisualResult,
	replayScenario,
	volumeId,
} from '../../fixtures/crew-decisions'
import {
	kernelRequestText,
	kernelSse,
	kernelSseTurn,
} from '../../fixtures/kernel-sse'
import { artTransport, inspect, picture, workId } from '../../fixtures/v8-k6'
import { bo, offlineOutfitTurn } from '../../fixtures/v8-w2/outfits'

function dispatch(h: Harness, index: number) {
	const messages = JSON.parse(h.requests[index]).messages
	expect(messages.at(-1).role).toBe('user')
	return kernelRequestText({ messages: messages.slice(-1) })
}
async function start(h: Harness) {
	await h.call('workflow.update', {
		workId,
		scopeKind: 'work',
		steps: [...noChapterModel],
	})
	await h.call('crew.start', { workId })
	await h.idle()
	const first = await h.item()
	expect(first.decisionRef.decisionKind).toBe('outline')
	return first.decisionRef
}
async function sendBack(h: Harness, ref: DecisionRef, reason: string) {
	return h.call('session.proposal.resolve', {
		...bindDecision(ref),
		decision: 'return',
		reason,
	})
}

it('F1：同一 gate 的其它待确认仍保留，已失效的事项不会留下假的待确认', async () => {
	await replayScenario(async (h, p) => {
		const ref = await start(h)
		await h.call('crew.overview', { workId })
		expect(p.store.getProposal(ref.proposalId)?.status).toBe('pending')
		expect(expireStalePendingProposals(p, workId)).toEqual([])

		p.database
			.prepare("UPDATE crew_item SET status='superseded' WHERE item_id=?")
			.run(ref.itemId)
		expect(expireStalePendingProposals(p, workId)).toEqual([ref.proposalId])
		expect(p.store.getProposal(ref.proposalId)?.status).toBe('expired')
	})
})

it('F1：两次退回都按各自意见改目录，重开后重读新目录，只有本轮有权确认', async () => {
	await replayScenario(
		async (h, p) => {
			let current = await start(h)
			for (const [n, title] of ['湖畔', '夏夜'].entries()) {
				const previous = current
				const reason = `请改名为${title}`
				const next = h.requests.length
				if (n) await h.call('crew.stop', { workId })
				const { receipt } = await sendBack(h, previous, reason)
				if (n) {
					expect(receipt.status).toBe('held')
					await h.restart()
					expect(h.requests).toHaveLength(next)
					await h.call('crew.resume', { workId })
				}
				const queue = await h.idle()
				expect(queue.entries[0].state).toBe('waiting_confirm')
				const prompt = dispatch(h, next)
				expect(prompt).toContain(reason)
				if (n) {
					expect(prompt).toContain('ch-1 湖畔')
					expect(prompt).not.toContain('请改名为湖畔')
				}
				const layout = await h.call('workflow.outline.get', { workId })
				expect(layout.chapters[0].title).toBe(title)
				current = (await h.item()).decisionRef
				expect(current).toMatchObject({
					decisionKind: 'outline',
					partId: previous.partId,
					target: { revision: layout.baseRevisions[0].outlineRevision },
				})
				expect(current.resultRevision).toBeGreaterThan(
					Number(previous.resultRevision),
				)
				expect(
					p.store
						.listProposals(workId, { status: 'pending' })
						.map((p) => p.proposalId),
				).toEqual([current.proposalId])
				await expect(
					h.call(
						'session.proposal.resolve',
						bindDecision(previous, { baseRevisions: layout.baseRevisions }),
					),
				).rejects.toThrow()
				expect(
					(
						await h.call('crew.decision', {
							workId,
							decisionId: receipt.decisionId,
						})
					).status,
				).toBe('returned')
				expect(p.store.listAssets(workId)).toHaveLength(0)
			}
		},
		() => ({
			offlineTurn(n) {
				if (n === 2 || n === 4)
					return kernelSse('source_edit_volumes', {
						action: 'rename_chapter',
						chapterId: 'ch-1',
						title: n === 2 ? '湖畔' : '夏夜',
					})
			},
		}),
	)
})

it('F1：仅改大纲或原样重存不是目录返修，继续同一执行才可交新版', async () => {
	await replayScenario(
		async (h, p) => {
			const ref = await start(h)
			const reason = '改第二章标题'
			await sendBack(h, ref, reason)
			const queue = await h.idle()
			expect(queue.entries[0]).toMatchObject({
				state: 'needs_attention',
				reason: expect.stringContaining('目录未发生变化'),
			})
			expect(p.store.listProposals(workId, { status: 'pending' })).toHaveLength(
				0,
			)
			expect(p.store.listAssets(workId)).toHaveLength(0)
			await h.restart()
			const next = h.requests.length
			await h.call('crew.resume', { workId })
			await h.idle()
			expect(dispatch(h, next)).toContain(reason)
			expect((await h.item()).decisionRef.decisionKind).toBe('outline')
			expect(
				(await h.call('workflow.outline.get', { workId })).chapters[1].title,
			).toBe('告别')
		},
		() => ({
			offlineTurn(n) {
				if (n === 2)
					return kernelSse('bible_write', {
						collection: 'outline',
						entry: { overview: '只修改大纲' },
					})
				if (n === 4)
					return kernelSse('source_edit_volumes', {
						action: 'rename_chapter',
						chapterId: 'ch-2',
						title: '告别',
					})
			},
		}),
	)
})

it('F1：插图退回只重筛原图，不重开目录，不直接进入画风', async () => {
	await replayScenario(
		async (h, p) => {
			const filePath = 'source/imports/illustrations/plate.png'
			await p.writeFile(filePath, await picture('#654321'))
			p.store.upsertAsset({
				workId,
				assetId: 'plate',
				kind: 'illustration',
				scopeId: workId,
				scopeLevel: 'work',
				filePath,
				status: 'pending',
			})
			const ref = await start(h)
			const { baseRevisions } = await h.call('workflow.outline.get', { workId })
			await h.call(
				'session.proposal.resolve',
				bindDecision(ref, { baseRevisions }),
			)
			await h.idle()
			const images = (await h.item()).decisionRef
			expect(images.decisionKind).toBe('screen_illustrations')
			const next = h.requests.length
			await sendBack(h, images, '装饰插图不要采用')
			await h.idle()
			expect(dispatch(h, next)).toContain('装饰插图不要采用')
			const updated = (await h.item()).decisionRef
			expect(updated).toMatchObject({
				decisionKind: 'screen_illustrations',
				partId: images.partId,
				gateId: images.gateId,
			})
			expect(updated.resultRevision).toBeGreaterThan(
				Number(images.resultRevision),
			)
			const canvas = await h.call('canvas.get', {
				workId,
				itemId: updated.itemId,
			})
			expect(canvas.illustrations).toMatchObject([
				{ illustrationId: 'plate', keep: false },
			])
			expect(canvas.requiredParts?.map((p) => [p.kind, p.status])).toEqual([
				['outline', 'accepted'],
				['illustrations', 'ready'],
			])
			expect(p.store.listAssets(workId, { kind: 'style' })).toHaveLength(0)
		},
		() => ({
			imageEngine: {
				async renderImage() {
					throw new Error('核对插图不应生成图片')
				},
			},
			offlineTurn(n) {
				if (n === 2)
					return kernelSse('source_screen_illustrations', { action: 'list' })
				if (n === 3)
					return kernelSse('source_screen_illustrations', {
						action: 'reject',
						illustrationId: 'plate',
						note: '装饰',
					})
			},
		}),
	)
})

it('F1：旧工程制片重复启动待办失效，只释放没有其他待办的会话', async () => {
	await replayScenario(async (h, p) => {
		const { session } = await h.call('session.open', {
			workId,
			role: 'producer',
			anchorKind: 'work',
			anchorId: workId,
		})
		const revision = p.store.getWork(workId)?.revision
		if (!revision) throw new Error('未建作')
		const start = p.store.createProposal({
			workId,
			sessionId: session.sessionId,
			actionKind: 'start_pipeline_step',
			targetKind: 'work',
			targetId: workId,
			targetRevision: revision,
			summary: {
				title: '启动制作',
				payload: { requestedByRole: 'producer', affectedTargets: [] },
			},
		})
		p.store.updateSessionStatus(session.sessionId, 'waiting_confirm')
		p.store.bumpWorkRevision(workId)
		await h.restart()
		expect(p.store.getProposal(start.proposalId)?.status).toBe('expired')
		expect(p.store.getSession(session.sessionId)?.status).toBe('idle')
		expect((await h.call('crew.items', { workId })).actionableCount).toBe(0)
		expect(
			(await h.call('crew.items', { workId, status: 'superseded' })).items.map(
				(i) => i.itemId,
			),
		).toContain(start.proposalId)
		expect(h.requests).toHaveLength(0)
	})
})

it('F1：已启动步骤的重复提案立即过期，同会话的目录确认仍有效', async () => {
	await replayScenario(
		async (h, p) => {
			const ref = await start(h)
			const requests = p.store
				.listProposals(workId)
				.filter((p) => p.actionKind === 'start_pipeline_step')
			expect(requests).toMatchObject([{ status: 'expired' }])
			const current = p.store.getProposal(ref.proposalId)
			expect(current?.sessionId).toBe(requests[0].sessionId)
			expect(current?.status).toBe('pending')
			expect(p.store.getSession(requests[0].sessionId)?.status).toBe(
				'waiting_confirm',
			)
			expect((await h.call('crew.items', { workId })).actionableCount).toBe(1)
		},
		() => ({
			offlineTurn(n) {
				if (n === 1)
					return kernelSse('crew_propose_downstream', {
						actionKind: 'start_pipeline_step',
						targetKind: 'work',
						targetId: workId,
						affectedTargets: ['outline'],
						reason: '请启动整理目录',
					})
			},
		}),
	)
})

it('F1：退回画风把意见交给原画师，重绘验收后再次等候确认', async () => {
	await replayScenario(
		async (h, p) => {
			await prepareVisualResult({ project: p, workId, volumeId })
			const ref = await start(h)
			const { baseRevisions } = await h.call('workflow.outline.get', { workId })
			await h.call(
				'session.proposal.resolve',
				bindDecision(ref, { baseRevisions }),
			)
			await h.idle()
			const style = (await h.item()).decisionRef
			expect(style.decisionKind).toBe('choose_style')
			const next = h.requests.length
			await sendBack(h, style, '改成蓝色水彩')
			const queue = await h.idle()
			expect(dispatch(h, next)).toContain('改成蓝色水彩')
			expect(queue.entries[0].state).toBe('waiting_confirm')
			const revised = (await h.item()).decisionRef
			const current = p.store.getAsset(workId, 'main_visual')?.currentContent
			expect(current?.contentId).toBeTruthy()
			expect(revised).toMatchObject({
				decisionKind: 'accept_style',
				partId: style.partId,
				target: { id: 'main_visual', contentRef: current },
			})
			expect(p.store.getProposal(revised.proposalId)?.status).toBe('pending')
			expect(revised.resultRevision).toBeGreaterThan(
				Number(style.resultRevision),
			)
			expect(revised.orderedCandidateIds).not.toEqual(style.orderedCandidateIds)
		},
		(p, _, mode) => ({
			offlineTurn(n, body) {
				if (n === 2)
					return kernelSse('art_paint', {
						assetId: 'main_visual',
						kind: 'main-visual',
						subject: '雨后石桥与湖面，蓝色水彩',
						pose: '提灯沿桥边缓行',
						mood: '平静清澈',
					})
				if (n === 4)
					return kernelSse('assets_read', {
						action: 'list_candidates',
						assetId: 'main_visual',
					})
				if (n === 5) {
					const version = kernelRequestText(JSON.parse(body)).match(
						/候选图 (\S+)/u,
					)?.[1]
					if (!version) throw new Error('画风未返回待核对的候选版本')
					return inspect('main_visual', version, 'pass')
				}
			},
			imageEngine: artTransport(p, mode, () => 'draw').imageEngine,
		}),
	)
})

it('F1：重绘造型只把意见派到被退回的造型，画风不受影响', async () => {
	await replayScenario(
		async (h, p) => {
			await prepareVisualResult({ project: p, workId, volumeId })
			await p.write(projectFiles.character({ level: 'series' }, 'bo'), {
				formatVersion,
				entries: [bo],
			})
			const ref = await start(h)
			const { baseRevisions } = await h.call('workflow.outline.get', { workId })
			await h.call(
				'session.proposal.resolve',
				bindDecision(ref, { baseRevisions }),
			)
			await h.idle()
			const style = (await h.item()).decisionRef
			const selected = style.orderedCandidateIds?.[0]
			if (!selected) throw new Error('缺少样张')
			await h.call(
				'session.proposal.resolve',
				bindDecision(style, {
					assetId: style.target.id,
					candidateId: selected,
				}),
			)
			await h.idle()
			const outfit = (await h.item()).decisionRef
			expect(outfit.decisionKind).toBe('choose_outfit')
			const next = h.requests.length
			await sendBack(h, outfit, '袖口收窄')
			await h.idle()
			expect(dispatch(h, next)).toContain('袖口收窄')
			const newOutfit = (await h.item()).decisionRef
			expect(newOutfit).toMatchObject({
				decisionKind: 'choose_outfit',
				partId: outfit.partId,
				target: { id: 'bo/default/neutral' },
			})
			expect(newOutfit.orderedCandidateIds).not.toEqual(
				outfit.orderedCandidateIds,
			)
			expect(p.store.getAsset(workId, 'main_visual')?.status).toBe('drawn')
		},
		(p, _, mode) => ({
			offlineTurn: offlineOutfitTurn,
			imageEngine: artTransport(p, mode, () => 'draw', undefined, true)
				.imageEngine,
		}),
	)
})

it('F26：直聊制片删章、资料员同轮筛两图只替换各自待审卡，原样重存不重发', async () => {
	const ids = ['bridge', 'garden']
	let midEditExpiry: string[] | undefined
	await replayScenario(
		async (h, p, _, mode) => {
			for (const assetId of ids) {
				const filePath = `source/imports/illustrations/${assetId}.png`
				await p.writeFile(filePath, await picture('#654321'))
				p.store.upsertAsset({
					workId,
					assetId,
					kind: 'illustration',
					scopeId: workId,
					scopeLevel: 'work',
					filePath,
					status: 'pending',
				})
			}
			const chat = async (sessionId: string, text: string) => {
				await h.call('session.send', { workId, sessionId, text })
				await h.settled()
			}
			const original = await start(h)
			await chat((await h.item()).sessionId, '从目录排除第一章')
			// 目录已落盘、回合尚未收尾时读到概览清理：提案仍由门禁 part
			// 持有，按这一刻的临时版本判死会让换卡回调无事可做。
			if (mode === 'record') expect(midEditExpiry).toEqual([])
			const outline = (await h.item()).decisionRef
			const { chapters, baseRevisions } = await h.call('workflow.outline.get', {
				workId,
			})
			expect(chapters.map((c) => c.chapterId)).toEqual(['ch-2'])
			expect(p.store.getProposal(original.proposalId)?.status).toBe('expired')
			expect(outline.target.revision).toBe(baseRevisions[0].outlineRevision)
			await h.call(
				'session.proposal.resolve',
				bindDecision(outline, { baseRevisions }),
			)
			await h.idle()
			const images = (await h.item()).decisionRef
			const { sessionId } = p.store.listSessions(workId, {
				role: 'archivist',
			})[0]
			await chat(sessionId, '两张装饰图都淘汰')
			const revised = (await h.item()).decisionRef
			expect(p.store.getProposal(images.proposalId)?.status).toBe('expired')
			expect(revised.resultRevision).toBe(Number(images.resultRevision) + 1)
			const canvas = await h.call('canvas.get', {
				workId,
				itemId: revised.itemId,
			})
			expect(canvas.requiredParts?.map((p) => [p.kind, p.status])).toEqual([
				['outline', 'accepted'],
				['illustrations', 'ready'],
			])
			expect(canvas.illustrations?.map((i) => i.keep)).toEqual([false, false])
			await chat(sessionId, '原样重存')
			expect(
				(await h.call('workflow.outline.get', { workId })).baseRevisions[0]
					.outlineRevision,
			).toBeGreaterThan(baseRevisions[0].outlineRevision)
			await h.restart()
			expect((await h.item()).decisionRef).toEqual(revised)
			await h.call('crew.stop', { workId })
			await h.call(
				'session.proposal.resolve',
				bindDecision(revised, {
					illustrations: ids.map((illustrationId) => ({
						illustrationId,
						keep: false,
					})),
				}),
			)
			expect(p.store.listProposals(workId, { status: 'pending' })).toHaveLength(
				0,
			)
		},
		(p, _, mode) => ({
			imageEngine: artTransport(p, mode, () => 'draw').imageEngine,
			offlineTurn(n) {
				if (n === 2)
					return kernelSse('source_edit_volumes', {
						action: 'exclude_chapters',
						chapters: [{ volumeId, chapterId: 'ch-1', title: '雨中庭院 1' }],
					})
				if (n === 3) midEditExpiry = expireStalePendingProposals(p, workId)
				const name = 'source_screen_illustrations'
				if (n === 4) return kernelSse(name, { action: 'list' })
				if (n === 7)
					return kernelSseTurn('原样重存。', [
						{
							name: 'source_edit_volumes',
							args: {
								action: 'rename_chapter',
								chapterId: 'ch-2',
								title: '雨中庭院 2',
							},
						},
						{ name, args: { action: 'list' } },
					])
				if (n === 5 || n === 8)
					return kernelSseTurn(
						'核对原图。',
						ids.map((illustrationId) => ({
							name,
							args: { action: 'reject', illustrationId },
						})),
					)
			},
		}),
	)
})
