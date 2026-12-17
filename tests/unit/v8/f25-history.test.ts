import { expect, it } from 'vitest'
import {
	bindDecision,
	noChapterModel,
	replayScenario,
} from '../../fixtures/crew-decisions'
import { kernelSse } from '../../fixtures/kernel-sse'
import { workB, workA as workId } from '../../fixtures/work-packages/series'

it('F25：同一目录两次退回再拒绝，重开翻页仍逐份显示原意见', async () => {
	await replayScenario(
		async (h) => {
			await h.call('workflow.update', {
				workId,
				scopeKind: 'work',
				steps: [...noChapterModel],
			})
			await h.call('crew.start', { workId })
			await h.idle()
			const { sessionId, partId } = await h.item()
			const reasons = [
				'请改为湖畔\n不要改正文',
				'第二次改为夏夜',
				'不采用这一版',
			]
			const ids: string[] = []
			for (const [index, reason] of reasons.entries()) {
				const { decisionRef } = await h.item()
				expect(decisionRef.partId).toBe(partId)
				ids.push(decisionRef.proposalId)
				await h.call('session.proposal.resolve', {
					...bindDecision(decisionRef),
					decision: index === 2 ? 'reject' : 'return',
					reason,
				})
				await h.idle()
			}
			await h.restart()
			let beforeSeq: number | undefined
			const seen: string[] = []
			do {
				const page = await h.call('session.get', {
					workId,
					sessionId,
					beforeSeq,
					limit: 1,
				})
				const proposalIds = page.proposals.map((p) => p.proposalId)
				for (const row of await h.call('crew.decisions', {
					workId,
					proposalIds,
				})) {
					const index = ids.indexOf(row.proposalId)
					expect(proposalIds).toEqual([row.proposalId])
					expect(row.history?.reason).toBe(reasons[index])
					expect(row.decision).toBe(index === 2 ? 'reject' : 'return')
					expect(page.proposals[0].resolvedAt).toBeGreaterThan(0)
					seen.push(row.proposalId)
				}
				beforeSeq = page.nextBeforeSeq ?? undefined
			} while (beforeSeq)
			expect(seen).toEqual([...ids].reverse())
			expect(
				await h.call('crew.decisions', { workId: workB, proposalIds: ids }),
			).toEqual([])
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
