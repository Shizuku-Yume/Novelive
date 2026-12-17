import { expect, it } from 'vitest'
import { replayScenario } from '../../fixtures/crew-decisions'
import { workA as workId } from '../../fixtures/work-packages/series'

it('F23 · 章节修订即时撤掉旧卡待办，历史和另一章的同名确认在重开后仍在', async () => {
	await replayScenario(async (h, p) => {
		const {
			session: { sessionId },
		} = await h.call('session.open', {
			workId,
			role: 'producer',
			anchorKind: 'work',
			anchorId: workId,
		})
		for (const { chapterId, revision } of p.store.listChapters(workId)) {
			p.store.createProposal({
				workId,
				sessionId,
				proposalId: chapterId,
				actionKind: 'generic_confirm',
				targetKind: 'chapter',
				targetId: chapterId,
				targetRevision: revision,
				summary: { title: '核对本章' },
			})
		}
		expect((await h.call('crew.items', { workId })).actionableCount).toBe(2)
		p.store.bumpChapterRevision(workId, 'ch-1')
		const check = async () => {
			const page = await h.call('crew.items', { workId, sessionId, limit: 1 })
			expect(page).toMatchObject({
				items: [{ proposalId: 'ch-2' }],
				actionableCount: 1,
				nextCursor: null,
			})
			expect((await h.call('crew.overview', { workId })).actionableCount).toBe(
				1,
			)
			expect(
				(await h.call('crew.chapters', { workId })).rows.map(
					(row) => row.itemIds,
				),
			).toEqual([[], ['ch-2']])
			expect(
				(await h.call('crew.item', { workId, itemId: 'ch-1' })).actions,
			).toEqual([])
			expect(
				(await h.call('session.get', { workId, sessionId })).proposals.map(
					(p) => p.proposalId,
				),
			).toEqual(['ch-1', 'ch-2'])
		}
		await check()
		await h.restart()
		await check()
	})
})
