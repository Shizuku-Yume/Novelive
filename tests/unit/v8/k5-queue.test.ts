import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { persistAgentMessage } from '../../../packages/creator/src/agent-runtime'
import { getAttempt } from '../../../packages/creator/src/domain'
import {
	ExecutionStore,
	productionDemand,
	readModelRequest,
	requestTask,
	startModelRequest,
	unverifiedImageRequests,
} from '../../../packages/creator/src/domain/execution'
import type { DomainProject } from '../../../packages/creator/src/domain/project'
import {
	bindDecision,
	type Harness,
	noChapterModel,
	prepareVisualResult,
	replayScenario,
	volumeId,
} from '../../fixtures/crew-decisions'
import { kernelRequest, kernelSse, textSse } from '../../fixtures/kernel-sse'
import {
	artTransport,
	assistant,
	failure,
	pending,
	plan,
	scene,
	start,
} from '../../fixtures/v8-k6'
import { workB, workA as workId } from '../../fixtures/work-packages/series'

function productionRows(project: DomainProject) {
	return project.database
		.prepare(`SELECT execution_id AS id,task_id AS taskId,task_kind AS kind,status,started_at AS started,interrupted_at AS interrupted,
 resumes_execution_id AS resumes,result_ref AS result FROM task_execution WHERE task_kind IS NOT NULL ORDER BY rowid`)
		.all()
}
async function startAtOutline(h: Harness, id = workId) {
	await h.call('crew.start', { workId: id })
	const queue = await h.idle()
	const item = await h.item(id)
	expect(item.decisionRef.decisionKind).toBe('outline')
	expect(queue.entries.find((e) => e.workId === id)).toMatchObject({
		state: 'waiting_confirm',
		eligible: false,
		blockingItemIds: [item.itemId],
		reason: item.reason,
	})
	return item
}
function interrupted(project: DomainProject, chapterId = 'ch-1') {
	const demand = productionDemand(workId, chapterId)
	requestTask(project, demand)
	new ExecutionStore(project).start(demand.executionId)
	project.store.updateWorkStatus(workId, 'running')
	return demand
}
it('S31 / B06 / S32 / C02 / R:609：排队中停止只留下 held，未开工无中断；停止中审批不自动回队，继续后只执行一次', async () => {
	await replayScenario(async (h, p, b) => {
		const a = await startAtOutline(h)
		const initial = await h.call('crew.start', {
			workId: workB,
			autoStart: false,
		})
		expect(
			initial.queue.entries.find((e) => e.workId === workB)?.eligible,
		).toBe(true)
		const stopped = await h.call('crew.stop', { workId: workB })
		expect(stopped.stopped).toBe(true)
		expect(stopped.queue.entries.find((e) => e.workId === workB)).toMatchObject(
			{
				manualStop: true,
				state: 'paused',
				eligible: false,
				resumeRefs: [],
				reason: '已停止',
			},
		)
		expect(productionRows(b)).toMatchObject([
			{ status: 'held', started: null, interrupted: null },
		])
		await h.call('crew.stop', { workId })
		await prepareVisualResult({ project: p, workId, volumeId })
		const command = bindDecision(a.decisionRef, {
			baseRevisions: [{ workId, outlineRevision: 1 }],
			renames: [{ kind: 'chapter', id: 'ch-1', workId, title: '石桥旁' }],
		})
		const { receipt } = await h.call('session.proposal.resolve', command)
		expect(receipt).toMatchObject({
			status: 'held',
			summary: '继续制作后执行',
			remainingItemIds: [],
			queue: { activeWorkId: null },
		})
		expect(receipt.executionIds).toHaveLength(1)
		expect(p.store.getChapter(workId, 'ch-1')?.title).toBe('石桥旁')
		const restored = await h.restart()
		expect(
			restored.entries.every(
				(e) => e.manualStop && !e.eligible && e.resumeRefs.length === 0,
			),
		).toBe(true)
		expect(
			(
				await h.call('crew.decision', {
					workId,
					decisionId: receipt.decisionId,
				})
			).status,
		).toBe('held')
		expect(h.requests).toHaveLength(1)
		await h.call('crew.resume', { workId })
		const queue = await h.idle()
		expect((await h.item()).decisionRef.decisionKind).toBe('choose_style')
		expect(
			productionRows(p).filter((r) => r.id === receipt.executionIds[0]),
		).toMatchObject([{ status: 'delivered' }])
		expect(
			(
				await h.call('crew.decision', {
					workId,
					decisionId: receipt.decisionId,
				})
			).status,
		).toBe('executed')
		expect(
			(await h.call('session.proposal.resolve', command)).receipt.executionIds,
		).toEqual(receipt.executionIds)
		expect(queue.entries.find((e) => e.workId === workB)?.manualStop).toBe(true)
		const last = h.events.filter((e) => e.type === 'crew.queueChanged').at(-1)
		expect(last?.payload).toEqual(queue)
	})
})

it('B01 / S30 / R:608：拖到展示首位不抢槽；同作修复只看其依赖和范围，等待的主线不挡其他可执行任务', async () => {
	await replayScenario(async (h, p) => {
		await h.call('workflow.update', {
			workId,
			scopeKind: 'work',
			steps: [
				...noChapterModel,
				{
					stepId: 'ch1_playtest',
					role: 'producer',
					enabled: true,
					gate: 'auto',
				},
			],
		})
		const gate = await startAtOutline(h)
		const b = await startAtOutline(h, workB)
		const initial = await h.call('crew.queue', {})
		const bEntry = initial.entries.find((e) => e.workId === workB)
		if (!bEntry) throw new Error('作品未进入队列。')
		const command = {
			workId: workB,
			afterWorkId: null,
			expectedRevision: bEntry.revision,
		}
		const moved = await h.call('crew.queue.reorder', command)
		expect(moved.entries.map((e) => e.workId)).toEqual([workB, workId])
		expect(moved.entries[0]).toMatchObject({
			eligible: false,
			blockingItemIds: [b.itemId],
		})
		expect(moved.activeWorkId).toBeNull()
		await expect(h.call('crew.queue.reorder', command)).rejects.toThrow()
		expect(await h.restart()).toEqual(moved)
		const dependency = productionDemand(workId, 'ch-1')
		requestTask(p, {
			...dependency,
			kind: 'repair',
			targetId: 'ch-1',
			dependencyIds: ['pending-source'],
		})
		const priority = await h.call('workflow.chapter.setPriority', {
			workId,
			chapterId: 'ch-2',
			priority: true,
			expectedRevision: 1,
		})
		expect(priority.priorityOrder).toBe(1)
		expect(
			priority.queue.entries.find((e) => e.workId === workId)?.eligible,
		).toBe(false)
		expect(
			(
				await h.call('workflow.chapter.setPriority', {
					workId,
					chapterId: 'ch-2',
					priority: false,
					expectedRevision: 1,
				})
			).priorityOrder,
		).toBeNull()
		await expect(
			h.call('workflow.chapter.setPriority', {
				workId,
				chapterId: 'ch-1',
				priority: true,
				expectedRevision: 55,
			}),
		).rejects.toThrow()
		const repair = await h.call('workflow.chapter.retry', {
			workId,
			chapterId: 'ch-2',
		})
		expect(repair.queued).toBe(true)
		const next = await h.idle()
		expect(p.store.getChapter(workId, 'ch-2')?.published).toBe(true)
		expect(p.store.getChapter(workId, 'ch-1')?.published).toBe(false)
		expect(
			productionRows(p).find((r) => r.taskId === dependency.taskId)?.status,
		).toBe('queued')
		expect(next.entries.find((e) => e.workId === workId)).toMatchObject({
			eligible: false,
			blockingItemIds: [gate.itemId],
		})
		expect(h.requests).toHaveLength(2)
		expect(
			h.events.some(
				(e) =>
					e.type === 'crew.queueChanged' &&
					e.payload.activeWorkId === workId &&
					e.payload.entries.some(
						(entry) =>
							entry.workId === workId &&
							entry.blockingItemIds.includes(gate.itemId) &&
							entry.eligible,
					),
			),
		).toBe(true)
	})
})

it('S30：排到下一位不中止，立即切换等旧执行退出且保留原任务接续关系', async () => {
	let enter = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>()
	await replayScenario(
		async (h, p) => {
			try {
				await h.call('crew.start', { workId })
				await enter.promise
				const queued = await h.call('crew.start', { workId: workB })
				expect(queued.queue.activeWorkId).toBe(workId)
				const next = await h.call('crew.prioritize', {
					workId: workB,
					preemptActive: false,
				})
				expect(next.activeWorkId).toBe(workId)
				expect(next.entries.find((e) => e.workId === workB)?.eligible).toBe(
					true,
				)
				const switchWork = h.call('crew.prioritize', {
					workId: workB,
					preemptActive: true,
				})
				// 顶部再次插队不应无限累加优先级；只有旧执行收到取消并退出才可真正切换。
				await new Promise<void>((resolve) => setImmediate(resolve))
				const pending = await h.call('crew.queue', {})
				expect(pending.activeWorkId).toBe(workId)
				expect(pending.entries.find((e) => e.workId === workB)?.priority).toBe(
					next.entries.find((e) => e.workId === workB)?.priority,
				)
				release.resolve()
				expect((await switchWork).activeWorkId).toBe(workB)
				const end = await h.idle()
				expect(
					end.entries.filter((e) => e.state === 'waiting_confirm'),
				).toHaveLength(2)
				const rows = productionRows(p)
				expect(rows[0]).toMatchObject({ status: 'resumed' })
				expect(typeof rows[0].interrupted).toBe('number')
				expect(
					p.database
						.prepare(
							'SELECT interrupt_reason FROM task_execution WHERE execution_id=?',
						)
						.get(rows[0].id)?.interrupt_reason,
				).toBe('preempted')
				expect(h.requests[0]).toContain(workB)
				expect(h.requests[1]).toContain(workId)
				expect(rows.filter((r) => r.resumes === rows[0].id)).toMatchObject([
					{ status: 'delivered' },
				])
				for (const e of h.events)
					if (e.type === 'crew.queueChanged')
						expect(
							e.payload.entries.filter((x) => x.state === 'running').length,
						).toBeLessThanOrEqual(1)
				expect(h.requests).toHaveLength(2)
			} finally {
				release.resolve()
			}
		},
		() => {
			enter = Promise.withResolvers<void>()
			release = Promise.withResolvers<void>()
			let first = true
			return {
				beforeModel: async () => {
					if (first) {
						first = false
						enter.resolve()
						await release.promise
					}
				},
			}
		},
	)
})

it('S20：按实际章优先顺序完成发布再暂停，首章判定仍来自目录而非任务顺序', async () => {
	await replayScenario(async (h, p) => {
		await prepareVisualResult({ workId, volumeId, project: p })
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
					stepId: 'ch1_playtest',
					role: 'producer',
					enabled: true,
					gate: 'auto',
				},
				{
					stepId: 'chapter_publish',
					role: 'producer',
					enabled: true,
					gate: 'auto',
					pauseAfter: true,
					pauseNote: '核对章末灯光',
				},
			],
		})
		await h.call('workflow.chapter.setPriority', {
			workId,
			chapterId: 'ch-2',
			priority: true,
			expectedRevision: 1,
		})
		await h.call('crew.start', { workId })
		await h.idle()
		const pause = await h.item()
		expect(pause.decisionRef).toMatchObject({
			decisionKind: 'checkpoint',
			target: { chapterId: 'ch-2' },
		})
		expect(p.store.getChapter(workId, 'ch-2')?.published).toBe(true)
		expect(p.store.getChapter(workId, 'ch-1')?.published).toBe(false)
		expect(
			(await h.call('workflow.stage.get', { workId })).stages[5].results,
		).toEqual([])
		expect(
			(await h.call('workflow.get', { workId })).steps.find(
				(s) => s.stepId === 'chapter_publish',
			),
		).toMatchObject({ pauseAfter: true, pauseNote: '核对章末灯光' })
		await h.call('session.proposal.resolve', bindDecision(pause.decisionRef))
		await h.idle()
		expect((await h.item()).decisionRef.target.chapterId).toBe('ch-1')
		expect(
			(await h.call('workflow.stage.get', { workId })).stages[5].results,
		).toMatchObject([{ chapterId: 'ch-1' }])
		expect(h.requests).toHaveLength(1)
	})
})

it('S34：崩溃只标记需要恢复，指定章节接续才生成唯一后继，再次重启不重发', async () => {
	await replayScenario(async (h, p) => {
		const original = interrupted(p)
		const cold = await h.call('crew.queue', {})
		expect(cold.entries).toMatchObject([
			{
				workId,
				resumeRequired: true,
				manualStop: false,
				eligible: false,
				resumeRefs: [
					{
						executionId: original.executionId,
						chapterId: 'ch-1',
						reason: 'process_exit',
					},
				],
			},
		])
		expect(h.requests).toHaveLength(0)
		await expect(
			h.call('crew.resume', { workId, chapterId: 'ch-2' }),
		).rejects.toThrow()
		expect(productionRows(p)).toHaveLength(1)
		await h.call('crew.resume', { workId, chapterId: 'ch-1' })
		await h.idle()
		const second = await h.restart()
		expect(second.entries[0]).toMatchObject({
			manualStop: false,
			resumeRequired: false,
			resumeRefs: [],
			state: 'waiting_confirm',
		})
		expect(h.requests).toHaveLength(1)
		expect(
			productionRows(p).filter((r) => r.resumes === original.executionId),
		).toMatchObject([{ status: 'delivered', taskId: original.taskId }])
		expect(
			(await h.call('crew.item', { workId, itemId: original.executionId }))
				.status,
		).toBe('resolved')
	})
})

it('请求凭据：供应方已交付或持久化已交付都直接复用，绝不二次派发', async () => {
	const lookups: string[] = []
	await replayScenario(
		async (h, p, b) => {
			const a = interrupted(p)
			const accepted = startModelRequest(p, {
				executionId: a.executionId,
				targetId: 'chapter-a',
				requestKey: 'lookup-a',
			})
			accepted.accept('receipt-a')
			const demand = productionDemand(workB)
			requestTask(b, demand)
			new ExecutionStore(b).start(demand.executionId)
			const saved = startModelRequest(b, {
				executionId: demand.executionId,
				targetId: 'chapter-b',
				requestKey: 'stored-b',
			})
			saved.accept('receipt-b')
			saved.deliver('result-b')
			await h.call('crew.queue', {})
			await h.restart()
			expect(lookups).toEqual(['receipt-a'])
			expect(readModelRequest(p, 'lookup-a')).toMatchObject({
				state: 'delivered',
				resultRef: 'result-a',
				providerRef: 'receipt-a',
			})
			expect(productionRows(p)).toMatchObject([
				{ status: 'delivered', result: 'result-a' },
			])
			expect(productionRows(b)).toMatchObject([
				{ status: 'delivered', result: 'result-b' },
			])
			expect(h.requests).toHaveLength(0)
		},
		() => {
			lookups.length = 0
			return {
				verify: async (input) => {
					lookups.push(input.providerRef)
					return input.providerRef === 'receipt-a' ? 'result-a' : undefined
				},
			}
		},
	)
})

it('状态不明：重启、插队均不能重发；仅显式按原请求键＋执行身份重新核实后重试一次', async () => {
	const lookups: string[] = []
	await replayScenario(
		async (h, p) => {
			const original = interrupted(p)
			const request = startModelRequest(p, {
				executionId: original.executionId,
				targetId: 'chapter-a',
				requestKey: 'unknown-a',
			})
			request.accept('unsettled')
			await h.call('crew.queue', {})
			const after = await h.restart()
			expect(after.entries[0]).toMatchObject({
				eligible: false,
				manualStop: false,
				state: 'needs_attention',
				resumeRefs: [{ requestKey: 'unknown-a', resultUnknown: true }],
			})
			const exact = {
				workId,
				executionId: original.executionId,
				requestKey: 'unknown-a',
			}
			const prioritized = await h.call('crew.prioritize', {
				workId,
				preemptActive: true,
			})
			expect(prioritized.activeWorkId).toBeNull()
			expect(prioritized.entries[0].eligible).toBe(false)
			expect(
				(await h.call('crew.item', { workId, itemId: 'unknown-a' })).actions,
			).toEqual(['retry'])
			await expect(
				h.call('crew.request.retry', { ...exact, executionId: 'other' }),
			).rejects.toThrow()
			await expect(
				h.call('crew.request.retry', { ...exact, requestKey: 'other' }),
			).rejects.toThrow()
			await h.restart()
			expect(h.requests).toHaveLength(0)
			expect(lookups).toHaveLength(3)
			await h.call('crew.request.retry', exact)
			await h.idle()
			expect(h.requests).toHaveLength(1)
			expect(lookups).toHaveLength(4)
			expect(readModelRequest(p, 'unknown-a')).toMatchObject({
				state: 'unknown',
				providerRef: 'unsettled',
				executionId: original.executionId,
			})
			await expect(h.call('crew.request.retry', exact)).rejects.toThrow()
			await h.restart()
			expect(h.requests).toHaveLength(1)
			expect(
				productionRows(p).filter((r) => r.resumes === original.executionId),
			).toHaveLength(1)
		},
		() => {
			lookups.length = 0
			return {
				verify: async ({ providerRef }) => {
					lookups.push(providerRef)
					return undefined
				},
			}
		},
	)
})

it('点击重试前凭据刚好可核实：核对结果而不是再派发', async () => {
	let available = false
	await replayScenario(
		async (h, p) => {
			const original = interrupted(p)
			const req = startModelRequest(p, {
				executionId: original.executionId,
				targetId: 'chapter-a',
				requestKey: 'late',
			})
			req.accept('late-receipt')
			await h.call('crew.queue', {})
			available = true
			await h.call('crew.request.retry', {
				workId,
				executionId: original.executionId,
				requestKey: req.requestKey,
			})
			expect(productionRows(p)).toMatchObject([
				{ status: 'delivered', result: 'verified' },
			])
			expect(
				(await h.call('crew.item', { workId, itemId: 'late' })).status,
			).toBe('resolved')
			await h.restart()
			expect(h.requests).toHaveLength(0)
		},
		() => {
			available = false
			return { verify: async () => (available ? 'verified' : undefined) }
		},
	)
})

it('S33 / R:620：只恢复指定会话尾轮，不改变暂停作品，不重发未知会话', async () => {
	await replayScenario(
		async (h, p) => {
			await h.call('crew.start', { workId, autoStart: false })
			await h.call('crew.stop', { workId })
			const fail = async (role: 'writer' | 'reviewer') => {
				const { session } = await h.call('session.open', {
					workId,
					role,
					anchorKind: 'chapter',
					anchorId: 'ch-1',
				})
				const sent = await h.call('session.send', {
					workId,
					sessionId: session.sessionId,
					text: `只接续${role}的意见`,
				})
				await h.settled()
				return {
					workId,
					sessionId: session.sessionId,
					tailEntryId: sent.entry.entryId,
					interruptedExecutionId: sent.entry.executionId,
				}
			}
			const one = await fail('writer'),
				unknown = await fail('reviewer')
			p.database
				.prepare(
					"UPDATE model_request SET state='unknown',retry_approved_at=NULL WHERE execution_id=?",
				)
				.run(unknown.interruptedExecutionId ?? '')
			await expect(
				h.call('session.retry', {
					...unknown,
					interruptedExecutionId: undefined,
				}),
			).rejects.toThrow()
			await expect(
				h.call('session.retry', { ...one, tailEntryId: unknown.tailEntryId }),
			).rejects.toThrow()
			const resumed = await h.call('session.retry', one)
			await h.settled()
			expect(resumed.resumesExecutionId).toBe(one.interruptedExecutionId)
			expect(new ExecutionStore(p).get(resumed.executionId).status).toBe(
				'delivered',
			)
			expect(h.requests).toHaveLength(3)
			expect(h.requests[2]).toContain('只接续writer的意见')
			expect(h.requests[2]).not.toContain('只接续reviewer的意见')
			expect((await h.call('crew.queue', {})).entries[0]).toMatchObject({
				manualStop: true,
				state: 'paused',
				eligible: false,
			})
			expect(productionRows(p)).toMatchObject([
				{ status: 'held', started: null },
			])
		},
		() => ({ statuses: [401, 401, 200] }),
	)
})

it('S29：排队已落盘而回执未写入时断电，重启复用原执行，不重复提序和调度', async () => {
	await replayScenario(async (h, p) => {
		const item = await startAtOutline(h)
		await h.call('crew.stop', { workId })
		const command = bindDecision(item.decisionRef, {
			baseRevisions: [{ workId, outlineRevision: 1 }],
			renames: [{ workId, kind: 'chapter', id: 'ch-2', title: '雨后' }],
		})
		p.database.exec(
			"CREATE TRIGGER power_loss BEFORE UPDATE OF state ON decision WHEN NEW.state='complete' BEGIN SELECT RAISE(ABORT,'排队之后断电'); END",
		)
		await expect(h.call('session.proposal.resolve', command)).rejects.toThrow()
		p.database.exec('DROP TRIGGER power_loss')
		const saved = p.database
			.prepare('SELECT state,execution_ids FROM decision WHERE decision_id=?')
			.get(command.decisionId)
		expect(saved?.state).toBe('scheduled')
		const rows = productionRows(p)
		const rank = p.database
			.prepare('SELECT queue_order,queue_revision FROM work WHERE work_id=?')
			.get(workId)
		await h.restart()
		const receipt = await h.call('crew.decision', {
			workId,
			decisionId: command.decisionId,
		})
		expect(receipt.status).toBe('held')
		expect(JSON.stringify(receipt.executionIds)).toBe(saved?.execution_ids)
		expect(productionRows(p)).toEqual(rows)
		expect(
			p.database
				.prepare('SELECT queue_order,queue_revision FROM work WHERE work_id=?')
				.get(workId),
		).toEqual(rank)
		expect(
			(await h.call('workflow.outline.get', { workId })).baseRevisions,
		).toEqual([{ workId, outlineRevision: 2 }])
		expect(h.requests).toHaveLength(1)
	})
})

it('S30：门禁真正解除才提到队首；当前制作不停，释放槽后按新次序继续', async () => {
	let enter = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>()
	await replayScenario(
		async (h, p) => {
			const a = await startAtOutline(h)
			await prepareVisualResult({ project: p, workId, volumeId })
			try {
				await h.call('crew.start', { workId: workB, priority: 5 })
				await enter.promise
				const command = bindDecision(a.decisionRef, {
					baseRevisions: [{ workId, outlineRevision: 1 }],
				})
				const { receipt } = await h.call('session.proposal.resolve', command)
				expect(receipt.queue.activeWorkId).toBe(workB)
				expect(receipt.queue.entries[0]).toMatchObject({
					workId,
					eligible: true,
					state: 'queued',
					priority: 6,
				})
				expect(receipt.status).toBe('queued')
				expect(h.requests).toHaveLength(1)
			} finally {
				release.resolve()
			}
			const released = await h.idle()
			expect(released.activeWorkId).toBeNull()
			expect((await h.item()).decisionRef.decisionKind).toBe('choose_style')
			expect((await h.item(workB)).decisionRef.decisionKind).toBe('outline')
			expect(h.requests).toHaveLength(2)
		},
		() => {
			enter = Promise.withResolvers<void>()
			release = Promise.withResolvers<void>()
			return {
				beforeModel: async (id) => {
					if (id === workB) {
						enter.resolve()
						await release.promise
					}
				},
			}
		},
	)
})

it('S31：停止先落盘再等待不能取消的模型解析，迟到不得派发、颁发提案或交付执行', async () => {
	let enter = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>()
	await replayScenario(
		async (h, p) => {
			await h.call('crew.start', { workId })
			await enter.promise
			const stop = h.call('crew.stop', { workId })
			try {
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
			const result = await stop
			const row = productionRows(p)[0]
			expect(row).toMatchObject({ status: 'interrupted', result: null })
			expect(typeof row.started).toBe('number')
			expect(typeof row.interrupted).toBe('number')
			expect(result.queue.entries[0]).toMatchObject({
				manualStop: true,
				state: 'paused',
				eligible: false,
				resumeRefs: [{ executionId: row.id }],
			})
			expect(
				(await h.call('crew.item', { workId, itemId: String(row.id) })).actions,
			).toEqual(['resume'])
			expect(p.store.listProposals(workId)).toHaveLength(0)
			expect((await h.restart()).entries[0]).toMatchObject({
				manualStop: true,
				state: 'paused',
				eligible: false,
			})
			expect(h.requests).toHaveLength(0)
		},
		() => {
			enter = Promise.withResolvers<void>()
			release = Promise.withResolvers<void>()
			return {
				beforeModel: async () => {
					enter.resolve()
					await release.promise
				},
			}
		},
	)
})

it('同一执行前一工具轮已交付，后一轮查凭据出错：仍标不明，供应方恢复后才核销', async () => {
	let available = false
	await replayScenario(
		async (h, p) => {
			const original = interrupted(p)
			const make = (key: string) =>
				startModelRequest(p, {
					executionId: original.executionId,
					targetId: 'chapter-a',
					requestKey: key,
				})
			make('turn-1').deliver('first-result')
			make('turn-2').accept('second-receipt')
			const cold = await h.call('crew.queue', {})
			expect(cold.entries[0]).toMatchObject({
				eligible: false,
				resumeRequired: true,
				resumeRefs: [{ requestKey: 'turn-2', resultUnknown: true }],
			})
			expect(
				(await h.call('crew.item', { workId, itemId: 'turn-2' })).reason,
			).toContain('没有拿到结果')
			expect(productionRows(p)[0]).toMatchObject({
				status: 'interrupted',
				result: 'first-result',
			})
			expect((await h.restart()).entries[0].eligible).toBe(false)
			available = true
			const settled = await h.restart()
			expect(settled.entries[0]).toMatchObject({
				state: 'done',
				eligible: false,
				resumeRequired: false,
				productionRequested: false,
				resumeRefs: [],
			})
			expect(productionRows(p)[0]).toMatchObject({
				status: 'delivered',
				result: 'second-result',
			})
			expect(
				(await h.call('crew.item', { workId, itemId: 'turn-2' })).status,
			).toBe('resolved')
			expect(h.requests).toHaveLength(0)
		},
		() => {
			available = false
			return {
				verify: async () => {
					if (!available) throw new Error('供应方不可达')
					return 'second-result'
				},
			}
		},
	)
})

it('S31：收到完成快照就关闭运行时，也必须等本轮真实图片缓存落盘且关闭后不再发事件', async () => {
	await replayScenario(async (h, p) => {
		await prepareVisualResult({ project: p, workId, volumeId })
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
					stepId: 'ch1_playtest',
					role: 'producer',
					enabled: true,
					gate: 'auto',
				},
			],
		})
		await h.call('crew.start', { workId })
		await h.completed
		await h.shutdown()
		const eventCount = h.events.length
		const asset = p.store.getAsset(workId, 'main_visual')
		if (!asset?.currentContent) throw new Error('正式画风尚未保存。')
		const cached = await readFile(
			join(h.cacheDir, 'crew', `${asset.currentContent.contentId}.webp`),
		)
		expect(cached).toEqual(await p.readFile(asset.filePath))
		expect(h.events).toHaveLength(eventCount)
		expect(h.requests).toHaveLength(1)
	})
})

it('G2 B1：制作复用先打开的资料员会话；重启不自动重发，点继续只补发一次断掉的文字回复', async () => {
	await replayScenario(
		async (h, p) => {
			const { items } = await h.call('bibleAssets.sourcePage', { workId })
			const { session } = await h.call('session.open', {
				workId,
				role: 'archivist',
				anchorKind: 'import',
				anchorId: items[0].anchor.importId,
			})
			await h.call('crew.start', { workId })
			await h.idle()
			expect(h.requests).toHaveLength(1)
			p.database
				.prepare(`UPDATE model_request SET state='unknown',retry_approved_at=NULL
				WHERE target_id=? AND execution_id IN (SELECT execution_id FROM task_execution WHERE work_id=?)`)
				.run(session.sessionId, workId)
			const requests = () =>
				p.database
					.prepare(
						`SELECT r.state,e.session_id FROM model_request r JOIN task_execution e USING(execution_id) WHERE e.work_id=? ORDER BY r.rowid`,
					)
					.all(workId)
			expect(requests()).toEqual([
				{ state: 'unknown', session_id: session.sessionId },
			])
			await h.restart()
			expect(h.requests).toHaveLength(1)
			expect((await h.call('crew.resume', { workId })).resumed).toBe(true)
			await h.idle()
			expect(h.requests).toHaveLength(2)
			expect(requests()).toEqual([
				{ state: 'unknown', session_id: session.sessionId },
				{ state: 'delivered', session_id: session.sessionId },
			])
		},
		() => ({ statuses: [401, 200] }),
	)
})

it('G2R2 N1：停止中的改画面请求没有结果，重启与继续不重发，单独重试后重画并采用', async () => {
	let entered = Promise.withResolvers<void>()
	let release = Promise.withResolvers<void>()
	let images: string[] = []
	await replayScenario(
		async (h, p) => {
			const assetId = 'cg-garden'
			pending(p, assetId)
			await scene(p, '@cg cg-garden\n: 石桥笼在雨里。 #bbbb')
			await plan(h, p)
			await start(h)
			const { item, binding } = await failure(h, assetId)
			if (!item.decisionRef) throw new Error('未产出改画面提案。')
			const old = getAttempt(p, workId, binding.failedAttemptId)
			await h.call('crew.stop', { workId })
			await h.call(
				'session.proposal.resolve',
				bindDecision(item.decisionRef, {
					assetId,
					failedAttemptId: binding.failedAttemptId,
					planRevision: old.input.planRevision,
				}),
			)
			await h.call('crew.start', { workId })
			await entered.promise
			const stopping = h.call('crew.stop', { workId })
			try {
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
			await stopping
			expect(productionRows(p)).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ kind: 'asset', status: 'interrupted' }),
					expect.objectContaining({ kind: 'production', status: 'held' }),
				]),
			)
			expect(images).toHaveLength(2)
			await h.restart()
			expect(images).toHaveLength(2)
			await h.call('crew.resume', { workId })
			const queue = await h.idle()
			expect(images).toHaveLength(2)
			const ref = queue.entries[0].resumeRefs.find(
				(r) => r.requestKind === 'image',
			)
			if (!ref?.requestKey) throw new Error('没有原图请求')
			await h.call('crew.request.retry', {
				workId,
				requestKey: ref.requestKey,
				executionId: ref.executionId,
			})
			await h.idle()
			expect(images).toHaveLength(3)
			expect(
				p.database
					.prepare(
						'SELECT state,retry_approved_at FROM model_request WHERE target_id=? ORDER BY rowid',
					)
					.all(assetId),
			).toEqual([
				{ state: 'delivered', retry_approved_at: null },
				{ state: 'unknown', retry_approved_at: expect.any(Number) },
				{ state: 'delivered', retry_approved_at: null },
			])
			expect(p.store.getAsset(workId, assetId)?.status).toBe('drawn')
		},
		(p, _b, mode) => {
			entered = Promise.withResolvers<void>()
			release = Promise.withResolvers<void>()
			const transport = artTransport(
				p,
				mode,
				() => (images.length === 1 ? 'refuse' : 'draw'),
				async () => {
					if (images.length === 2) {
						entered.resolve()
						await release.promise
					}
				},
			)
			images = transport.requests
			return { ...transport, offlineTurn: assistant }
		},
	)
})

it('G2R2 N1：手动画师会话中的原图请求未知，只有精确授权才接续这次尝试一次', async () => {
	let images: string[] = []
	await replayScenario(
		async (h, p) => {
			const assetId = 'cg-storm'
			pending(p, assetId)
			await scene(p, '@cg cg-storm\n: 从远处传来雷声。 #aaaa')
			const { session } = await h.call('session.open', {
				workId,
				role: 'painter',
				anchorKind: 'chapter',
				anchorId: 'ch-1',
			})
			await plan(h, p)
			await start(h)
			const { binding } = await failure(h, assetId)
			const retry = await h.call('workflow.asset.retry', {
				...binding,
				mode: 'same',
			})
			await h.idle()
			await h.restart()
			const a = getAttempt(p, workId, retry.attemptId)
			expect(a).toMatchObject({
				status: 'unknown',
				providerRef: 'pending-remote',
			})
			if (!a.requestKey) throw new Error('未记录未知图片的请求键。')
			const row = p.database
				.prepare(
					"SELECT r.execution_id, e.session_id FROM model_request r JOIN task_execution e USING(execution_id) WHERE r.request_key=? AND r.target_id=? AND r.state='unknown'",
				)
				.get(a.requestKey, assetId)
			expect(row?.session_id).toBe(session.sessionId)
			const exact = {
				workId,
				executionId: String(row?.execution_id),
				requestKey: a.requestKey,
			}
			await expect(
				h.call('crew.request.retry', { ...exact, executionId: 'other' }),
			).rejects.toThrow()
			expect(images).toHaveLength(2)
			await h.call('crew.request.retry', exact)
			await h.idle()
			expect(
				p.database
					.prepare(
						'SELECT state,retry_approved_at FROM model_request WHERE request_key=?',
					)
					.get(exact.requestKey),
			).toMatchObject({
				state: 'unknown',
				retry_approved_at: expect.any(Number),
			})
			expect(images).toHaveLength(3)
			expect(getAttempt(p, workId, retry.attemptId)).toMatchObject({
				status: 'adopted',
				taskId: a.taskId,
			})
			expect(p.store.getAsset(workId, assetId)?.status).toBe('drawn')
			expect(
				(await h.call('crew.item', { workId, itemId: binding.itemId })).status,
			).toBe('resolved')
			await expect(h.call('crew.request.retry', exact)).rejects.toThrow()
			await h.restart()
			await h.call('crew.resume', { workId })
			await h.idle()
			expect(images).toHaveLength(3)
		},
		(p, _b, mode) => {
			const transport = artTransport(p, mode, () =>
				images.length === 1
					? 'refuse'
					: images.length === 2
						? 'unknown'
						: 'draw',
			)
			images = transport.requests
			return { ...transport, offlineTurn: assistant }
		},
	)
})

it('单图核对后再断线，已入队的正常制作仍能画下一章，不再重发原图', async () => {
	let images: string[]
	await replayScenario(
		async (h, p) => {
			pending(p, 'cg-storm')
			await scene(p, '@cg cg-storm\n: 雷。 #aaaa')
			const participate = p.database.prepare(
				"UPDATE chapter SET participates_in_adaptation=? WHERE work_id=? AND chapter_id='ch-2'",
			)
			participate.run(0, workId)
			await plan(h, p)
			await start(h)
			participate.run(1, workId)
			const { item, binding } = await failure(h, 'cg-storm')
			if (!item.imageDeliveryUnknown) throw new Error('没有原图核对入口')
			const exact = { workId, ...item.imageDeliveryUnknown }
			pending(p, 'cg-tree', 'ch-2')
			await scene(p, '@cg cg-tree\n: 树。 #bbbb', 'ch-2')
			await h.call('crew.start', { workId, autoStart: false })
			await h.call('crew.request.retry', exact)
			const queue = await h.idle()
			expect(images).toHaveLength(3)
			expect(images[2]).toContain('cg-tree')
			expect(p.store.getAsset(workId, 'cg-tree')?.status).toBe('drawn')
			const next = await failure(h, 'cg-storm')
			expect(next.item.imageDeliveryUnknown?.requestKey).not.toBe(
				exact.requestKey,
			)
			expect(queue.entries[0].resumeRefs).toMatchObject([
				next.item.imageDeliveryUnknown,
			])
			await expect(h.call('crew.request.retry', exact)).rejects.toThrow()
			await expect(
				h.call('workflow.asset.retry', { ...binding, mode: 'same' }),
			).rejects.toThrow()
			await h.restart()
			expect(images).toHaveLength(3)
		},
		(p, _, mode) => {
			const t = artTransport(p, mode, (prompt) =>
				prompt.includes('cg-storm') ? 'unknown' : 'draw',
			)
			images = t.requests
			return { ...t, offlineTurn: assistant }
		},
	)
})

it('G2R2 N1：批次中两张图都没有结果，重启与继续不重发，逐张批准各重画一次', async () => {
	let images: string[] = []
	await replayScenario(
		async (h, p) => {
			for (const id of ['cg-left', 'cg-right']) pending(p, id)
			await scene(p, '@cg cg-left\n: 雪。 #aaaa\n@cg cg-right\n: 雨。 #bbbb')
			await plan(h, p)
			await start(h)
			const left = await failure(h, 'cg-left')
			const right = await failure(h, 'cg-right')
			const a = getAttempt(p, workId, left.binding.failedAttemptId)
			const b = getAttempt(p, workId, right.binding.failedAttemptId)
			expect([a.status, b.status]).toEqual(['unknown', 'unknown'])
			if (!a.requestKey) throw new Error('未记录首张图的请求键。')
			const request = readModelRequest(p, a.requestKey)
			if (!request) throw new Error('未找到首张图的原始请求。')
			await h.call('crew.stop', { workId })
			await h.restart()
			expect(images).toHaveLength(2)
			await h.call('crew.resume', { workId, retryFailed: true })
			await h.idle()
			expect(images).toHaveLength(2)
			await h.call('crew.request.retry', {
				workId,
				requestKey: a.requestKey,
				executionId: request.executionId,
			})
			await h.idle()
			expect(images).toHaveLength(3)
			expect(getAttempt(p, workId, b.attemptId).status).toBe('unknown')
			if (!b.requestKey) throw new Error('没有第二张图请求')
			const second = readModelRequest(p, b.requestKey)
			if (!second) throw new Error('没有第二张图原始请求')
			await h.call('crew.request.retry', {
				workId,
				requestKey: b.requestKey,
				executionId: second.executionId,
			})
			const after = await h.idle()
			expect(images).toHaveLength(4)
			const current = getAttempt(p, workId, a.attemptId)
			expect(current.status).toBe('adopted')
			expect(
				p.database
					.prepare(
						'SELECT e.resumes_execution_id FROM task_execution e JOIN model_request r USING(execution_id) WHERE r.request_key=?',
					)
					.get(current.requestKey),
			).toEqual({ resumes_execution_id: request.executionId })
			expect(getAttempt(p, workId, b.attemptId).status).toBe('adopted')
			expect(
				after.entries.find((e) => e.workId === workId)?.resumeRefs,
			).toEqual([])
			expect(
				(await h.call('crew.items', { workId })).items.filter(
					(i) =>
						i.sourceKind === 'interruption' &&
						i.target.id === request.executionId,
				),
			).toEqual([])
		},
		(p, _b, mode) => {
			const transport = artTransport(p, mode, () =>
				images.length <= 2 ? 'unknown' : 'draw',
			)
			images = transport.requests
			return { ...transport, offlineTurn: assistant }
		},
	)
})

it('R02：明确授权旧文本后续跑制作原角色回合，不重派已有工具', async () => {
	await replayScenario(
		async (h, p) => {
			await h.call('crew.start', { workId })
			await h.idle()
			expect(h.requests).toHaveLength(2)
			p.database
				.prepare(`UPDATE model_request SET state='unknown',retry_approved_at=NULL
				WHERE state='rejected' AND execution_id IN (SELECT execution_id FROM task_execution WHERE work_id=?)`)
				.run(workId)
			const before = (await h.call('crew.queue', {})).entries.find(
				(e) => e.workId === workId,
			)
			const ref = before?.resumeRefs.find(
				(entry) => entry.requestKind === 'text' && entry.resultUnknown,
			)
			if (!ref?.requestKey || !ref.sessionId)
				throw new Error('缺少原文本核对入口')
			const old = new ExecutionStore(p).get(ref.executionId)
			await h.restart()
			await h.call('crew.request.retry', {
				workId,
				executionId: ref.executionId,
				requestKey: ref.requestKey,
			})
			await h.idle()
			expect(h.requests.length).toBeGreaterThanOrEqual(3)
			expect(kernelRequest(JSON.parse(h.requests[2])).toolResults).toBe(1)
			const resumed = p.database
				.prepare(`SELECT task_id, resumes_execution_id FROM task_execution
			WHERE resumes_execution_id=? AND session_id=?`)
				.get(old.executionId, ref.sessionId)
			expect(resumed).toMatchObject({
				task_id: old.taskId,
				resumes_execution_id: old.executionId,
			})
			const logs = p.store
				.listSessionEntries(ref.sessionId)
				.filter((entry) => entry.taskId === old.taskId)
			expect(
				logs.filter(
					(entry) => entry.actor === 'user' && entry.kind === 'message',
				),
			).toHaveLength(1)
			expect(logs.filter((entry) => entry.kind === 'tool')).toHaveLength(1)
		},
		() => ({
			statuses: [200, 401, 200],
			offlineTurn: (n) => {
				if (n === 1) return kernelSse('source_read', {})
				return textSse('从真正的断点接续。')
			},
		}),
	)
})

it('R02：只拦结果不明的画面，已取回的本地文件不列为未知请求', async () => {
	await replayScenario(async (h, p) => {
		for (const [assetId, marker] of [
			['main_visual', 'local-image-delivery'],
			['cg-garden', null],
		] as const) {
			const request = startModelRequest(p, {
				workId,
				targetId: assetId,
				requestKey: assetId,
				inputRef: { assetId, upstreamResultRefs: [] },
			})
			new ExecutionStore(p).interrupt(request.executionId, 'process_exit')
			p.database
				.prepare('UPDATE model_request SET result_ref=? WHERE request_key=?')
				.run(marker, request.requestKey)
		}
		expect((await h.restart()).entries[0].resumeRefs).toMatchObject([
			{ requestKey: 'cg-garden' },
		])
		expect([...unverifiedImageRequests(p, workId).keys()]).toEqual([
			'cg-garden',
		])
		expect(
			p.database
				.prepare(
					'SELECT state,result_ref FROM model_request WHERE request_key=?',
				)
				.get('main_visual'),
		).toMatchObject({
			state: 'unknown',
			result_ref: 'local-image-delivery',
		})
		expect(h.requests).toHaveLength(0)
	})
})

it('R02b：旧外层续跑链中的无回链角色重派合并七份已交付结果', async () => {
	const markers = Array.from({ length: 7 }, (_, n) => `核读凭据-${n + 1}`)
	await replayScenario(
		async (h, p) => {
			await h.call('crew.start', { workId })
			await h.idle()
			expect(h.requests).toHaveLength(2)
			const db = p.database
			const executions = new ExecutionStore(p)
			const t1 = db
				.prepare(`SELECT execution_id, task_id, session_id, json_extract(input_ref,'$.productionExecutionId') production
			FROM task_execution WHERE work_id=? AND session_id IS NOT NULL AND status='interrupted'`)
				.get(workId)
			if (!t1?.production || !t1.session_id)
				throw new Error('未记录原制作与角色执行')
			const sessionId = String(t1.session_id)
			const t1Id = String(t1.execution_id)
			const initial = p.store
				.listSessionEntries(sessionId)
				.find((entry) => entry.executionId === t1Id && entry.actor === 'user')
			const result = p.store
				.listSessionEntries(sessionId)
				.find((entry) => entry.executionId === t1Id && entry.kind === 'tool')
			const tail = p.store
				.listSessionEntries(sessionId)
				.findLast(
					(entry) => entry.executionId === t1Id && entry.actor === 'assistant',
				)
			if (!initial || !result || !tail)
				throw new Error('缺少原指令、工具和失败尾句三段记录')

			// Replay the old database shape, not old transport behavior: keep 01's recovery active.
			db.prepare(
				`UPDATE task_execution SET input_ref=json_remove(input_ref,'$.workflowRecoveryKey') WHERE execution_id=?`,
			).run(t1Id)
			db.prepare(
				`UPDATE model_request SET state='unknown', retry_approved_at=1 WHERE execution_id=? AND state='rejected'`,
			).run(t1Id)
			db.prepare(`UPDATE session_entry SET content_json=json_set(content_json,'$.message.content',json(?))
			WHERE entry_id=?`).run(
				JSON.stringify([{ type: 'text', text: markers.join('\n') }]),
				result.entryId,
			)
			const p2 = executions.resume(String(t1.production))
			executions.interrupt(p2.executionId, 'needs_attention')
			const old = executions.get(t1Id)
			const t2Id = 'legacy-role-redispatch'
			executions.create({
				workId,
				executionId: t2Id,
				sessionId,
				taskId: 'legacy-redispatch-task',
				inputRef: old.inputRef,
			})
			executions.start(t2Id)
			db.prepare(
				`UPDATE task_execution SET input_ref=json_set(input_ref,'$.productionExecutionId',?) WHERE execution_id=?`,
			).run(p2.executionId, t2Id)
			const correction = '补充校正：保留已核读段落，不重复委派。'
			p.store.appendSessionEntry({
				sessionId,
				actor: 'user',
				kind: 'message',
				content: initial.content,
				executionId: t2Id,
				taskId: 'legacy-redispatch-task',
			})
			p.store.appendSessionEntry({
				sessionId,
				actor: 'user',
				kind: 'message',
				content: {
					...initial.content,
					message: {
						role: 'user',
						content: [{ type: 'text', text: correction }],
						timestamp: Date.now(),
					},
				},
				executionId: t2Id,
				taskId: 'legacy-redispatch-task',
			})
			p.store.appendSessionEntry({
				sessionId,
				actor: tail.actor,
				kind: tail.kind,
				content: tail.content,
				executionId: t2Id,
				taskId: 'legacy-redispatch-task',
			})
			executions.interrupt(t2Id, 'needs_attention')
			p.store.setSessionInputHash(sessionId, 'legacy-hash-before-model-change')

			await h.restart()
			const resumed = await h.call('crew.resume', { workId })
			expect(resumed.resumed).toBe(true)
			await h.idle()
			expect(h.requests).toHaveLength(3)
			const request = kernelRequest(JSON.parse(h.requests[2]))
			expect(request.toolResults).toBe(1)
			for (const text of markers)
				expect(request.text.split(text)).toHaveLength(2)
			expect(
				request.body.messages?.filter((message) => message.role === 'user'),
			).toHaveLength(2)
			expect(request.text.split(correction)).toHaveLength(2)
			expect(executions.get(t1Id).status).toBe('superseded')
			expect(executions.get(t2Id).status).toBe('resumed')
			const stale = (await h.call('crew.items', { workId, status: 'open' }))
				.items
			expect(stale.some((item) => [t1Id, t2Id].includes(item.target.id))).toBe(
				false,
			)
			expect(
				p.store
					.listSessionEntries(sessionId)
					.filter(
						(entry) => entry.actor === 'user' && entry.kind === 'message',
					),
			).toHaveLength(3)
		},
		() => ({
			statuses: [200, 401, 200],
			offlineTurn: (n) => {
				if (n === 1) return kernelSse('source_read', {})
				return textSse('已接续旧核读结果。')
			},
		}),
	)
})

it.each([false, true])(
	'R02c：末次模型回执是工具调用；进程退出时工具结果已落盘=%s',
	async (landed) => {
		await replayScenario(
			async (h, p) => {
				await h.call('crew.start', { workId })
				await h.idle()
				expect(h.requests).toHaveLength(2)
				// 从真实工具轮还原进程退出瞬间：后续请求还未开始。
				const turn = p.database
					.prepare(`SELECT e.execution_id,e.session_id,r.result_ref
				FROM task_execution e JOIN model_request r USING(execution_id)
				WHERE e.work_id=? AND e.session_id=r.target_id AND r.state='delivered'`)
					.get(workId)
				if (!turn) throw new Error('缺少原工具轮回执')
				const id = String(turn.execution_id)
				const sessionId = String(turn.session_id)
				const result = String(turn.result_ref)
				const entries = p.store.listSessionEntries(sessionId)
				const user = entries.find((e) => e.actor === 'user')
				const assistant = entries.find((e) => e.entryId === result)
				const tool = entries.find((e) => e.kind === 'tool')
				if (!user || !assistant || !tool)
					throw new Error('缺少已运行工具的历史')
				p.database
					.prepare(
						"DELETE FROM model_request WHERE execution_id=? AND state='rejected'",
					)
					.run(id)
				p.database
					.prepare('DELETE FROM session_entry WHERE session_id=? AND seq>?')
					.run(sessionId, landed ? tool.seq : assistant.seq)
				p.database
					.prepare(
						"UPDATE task_execution SET status='running',tail_entry_id=? WHERE execution_id=?",
					)
					.run(landed ? tool.entryId : result, id)
				// 记录一次退出前的插话，让严格回放区分这次请求和夹具的原 401。
				const steer = '接着核对，不用重复开头。'
				if (landed)
					await persistAgentMessage(p, sessionId, {
						role: 'user',
						content: steer,
						timestamp: Date.now(),
					})
				p.store.updateSessionStatus(sessionId, 'running')
				const queue = await h.restart()
				expect(
					queue.entries.find((e) => e.workId === workId)?.resumeRefs,
				).toEqual(
					expect.arrayContaining([
						expect.objectContaining({ executionId: id, requestKind: 'text' }),
					]),
				)
				expect(new ExecutionStore(p).get(id).status).toBe('interrupted')
				await h.call('crew.resume', { workId })
				await h.idle()
				const next = kernelRequest(JSON.parse(h.requests[2]))
				expect(next.toolResults).toBe(1)
				expect(next.text.includes(steer)).toBe(landed)
				expect(next.text.includes('该工具调用因应用意外中断而未完成')).toBe(
					!landed,
				)
				const final = p.store.listSessionEntries(sessionId)
				expect(
					final.filter((e) => e.kind === 'message' && e.actor === 'user'),
				).toHaveLength(landed ? 2 : 1)
				expect(final.filter((e) => e.kind === 'tool')).toHaveLength(1)
				expect(
					final.find((e) => e.kind === 'tool')?.entryId === tool.entryId,
				).toBe(landed)
				expect(new ExecutionStore(p).get(id).status).toBe('resumed')
				// 最终回复本身落盘再退出，应核销，而不是暴露另一个继续入口。
				const complete = p.database
					.prepare(`SELECT e.execution_id FROM task_execution e
					JOIN model_request r USING(execution_id) WHERE e.resumes_execution_id=?
					AND r.state='delivered'`)
					.get(id)
				if (!complete) throw new Error('缺少接续后的最终回复回执')
				const completedId = String(complete.execution_id)
				p.database
					.prepare(
						"UPDATE task_execution SET status='running' WHERE execution_id=?",
					)
					.run(completedId)
				p.store.updateSessionStatus(sessionId, 'running')
				const count = h.requests.length
				await h.restart()
				expect(new ExecutionStore(p).get(completedId).status).toBe('delivered')
				expect(h.requests).toHaveLength(count)
			},
			() => ({
				statuses: [200, 401, 200],
				offlineTurn: (n) =>
					n === 1
						? kernelSse('source_read', {})
						: textSse('已从工具断点接续。'),
			}),
		)
	},
)
