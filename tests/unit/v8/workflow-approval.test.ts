import { assert, expect, it } from 'vitest'
import {
	ExecutionStore,
	intent,
	stopIntent,
} from '../../../packages/creator/src/domain/execution'
import { replayScenario } from '../../fixtures/crew-decisions'
import { kernelSse } from '../../fixtures/kernel-sse'
import { scope } from '../../fixtures/work-packages/series'

const { workId } = scope

it.each(['asked', 'approve', 'resume'] as const)(
	'暂停后重写章节：%s 在会话、卡片和活动中显示实际进度',
	async (action) => {
		await replayScenario(
			async (h, project) => {
				const { session } = await h.call('session.open', {
					workId,
					role: 'producer',
					anchorKind: 'work',
					anchorId: workId,
				})
				const address = { workId, sessionId: session.sessionId }
				stopIntent(project, workId)
				await h.call('session.send', { ...address, text: '请重写第一章。' })
				await h.settled()
				if (action !== 'asked') {
					const pending = await h.item()
					expect(pending.decisionRef.decisionKind).toBe('execute_batch')
					await h.call('session.send', {
						...address,
						text:
							action === 'approve' ? '第一章就按这个方案重写。' : '恢复制作。',
					})
					await h.settled()
				}
				const { entries, proposals } = await h.call('session.get', address)
				const activity = entries.findLast((e) => e.activity)?.activity
				const card = entries.findLast((e) => e.card)?.card
				const result = project.store
					.listSessionEntries(session.sessionId)
					.findLast((e) => e.kind === 'tool')?.content.message
				const proposal = proposals.find((p) => p.actionKind === 'redo_chapter')
				assert(proposal)
				if (action === 'resume') {
					expect(proposal.status).toBe('pending')
					expect(result).toMatchObject({
						details: { progress: { status: 'waiting' } },
					})
					expect(card?.title).toMatch(/等待.*确认/)
					expect(activity?.title).toBe(card?.title)
					expect(JSON.stringify([activity, card])).not.toMatch(
						/已恢复制作|正在制作/,
					)
					return
				}
				expect(intent(project, workId).manualStop).toBeTruthy()
				const [receipt] = await h.call('crew.decisions', {
					workId,
					proposalIds: [proposal.proposalId],
				})
				expect(receipt.status).toBe('held')
				const executions = new ExecutionStore(project)
				expect(
					receipt.executionIds.map((id) => executions.get(id).status),
				).toEqual(['held'])
				expect(result).toMatchObject({
					details:
						action === 'asked'
							? { mode: receipt.status }
							: { progress: { status: receipt.status } },
					content: [
						{ type: 'text', text: expect.stringContaining(receipt.summary) },
					],
				})
				expect(JSON.stringify(activity)).toContain(receipt.summary)
				if (action === 'approve')
					expect(card?.fields).toContainEqual(
						expect.objectContaining({ value: receipt.summary }),
					)
				expect(JSON.stringify([result, activity, card])).not.toMatch(
					/已开工|制作接着往下走|正在制作/,
				)
			},
			(project) => ({
				offlineTurn(n) {
					if (n === 1)
						return kernelSse('workflow_dispatch', {
							actionKind: 'redo_chapter',
							targetId: 'ch-1',
							reason: '重写庭院相遇',
							...(action === 'asked' ? { asked: true } : {}),
						})
					if (n === 2 && action !== 'asked')
						return kernelSse('workflow_control', {
							action,
							...(action === 'approve'
								? {
										proposalId: project.store.listProposals(workId, {
											status: 'pending',
										})[0].proposalId,
									}
								: {}),
						})
				},
			}),
		)
	},
)
