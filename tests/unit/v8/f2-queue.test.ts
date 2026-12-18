import { expect, it } from 'vitest'
import {
	duringProduction,
	ExecutionStore,
	productionDemand,
	requestTask,
	startModelRequest,
	unverifiedImageRequests,
} from '../../../packages/creator/src/domain/execution'
import type { DomainProject } from '../../../packages/creator/src/domain/project'
import {
	type Harness,
	noChapterModel,
	replayScenario,
} from '../../fixtures/crew-decisions'
import { kernelSse, textSse } from '../../fixtures/kernel-sse'
import { artTransport, start, workId } from '../../fixtures/v8-k6'
import { workB } from '../../fixtures/work-packages/series'

async function visualPlan(h: Harness) {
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
}

function offlinePainter(_n: number, body: string) {
	const last = JSON.parse(body).messages.at(-1)
	if (
		last.role === 'user' &&
		JSON.stringify(last.content).includes('main_visual')
	)
		return kernelSse('art_paint', {
			assetId: 'main_visual',
			kind: 'main-visual',
			subject: '石桥雨夜',
			pose: '回首',
			mood: '平静清澈',
		})
	return textSse('已核对庭院。')
}

async function interruptedChats(h: Harness, p: DomainProject) {
	for (const role of ['writer', 'reviewer', 'director'] as const) {
		const { session } = await h.call('session.open', {
			workId,
			role,
			anchorKind: 'chapter',
			anchorId: 'ch-1',
		})
		startModelRequest(p, {
			workId,
			sessionId: session.sessionId,
			targetId: session.sessionId,
			requestKey: role,
			inputRef: { chapterId: 'ch-1', upstreamResultRefs: [] },
		}).interrupt('断网')
	}
}

it.each(['原步骤', '已交付的画师子执行', '旧工程缺少父标记', '图片执行已收尾'])(
	'F2：%s，首章主视觉无尝试、无供应方编号，同作三场对话不受影响',
	async (history) => {
		let images: string[] = []
		let verifications = 0
		const steer = '主视觉 main_visual 请保留桥边灯光。'
		let harness: Harness
		await replayScenario(
			async (h, p) => {
				harness = h
				await visualPlan(h)
				const initial = await start(h)
				const db = p.database
				const step = () =>
					db
						.prepare(
							"SELECT status,execution_id FROM workflow_step_state WHERE work_id=? AND step_id='first_chapter_visual'",
						)
						.get(workId)
				const pictures = () =>
					db
						.prepare(`SELECT r.execution_id,r.state,r.retry_approved_at,r.provider_ref,e.status,e.session_id,e.resumes_execution_id
				FROM model_request r JOIN task_execution e USING(execution_id) WHERE e.work_id=? AND r.target_id='main_visual' ORDER BY r.rowid`)
						.all(workId)
				const chats = () =>
					db
						.prepare(`SELECT request_key,state,retry_approved_at FROM model_request
				WHERE request_key IN ('writer','reviewer','director') ORDER BY rowid`)
						.all()
				expect(images).toHaveLength(1)
				expect(pictures()).toMatchObject([
					{ state: 'unknown', status: 'interrupted', provider_ref: null },
				])
				expect(
					db.prepare('SELECT count(*) n FROM asset_attempt').get()?.n,
				).toBe(0)
				expect(step()?.status).toBe('failed')
				const parent = String(step()?.execution_id)
				const store = new ExecutionStore(p)
				expect(store.get(parent)).toMatchObject({
					status: 'interrupted',
					interruptReason: 'needs_attention',
				})
				const [point] = initial.entries[0].resumeRefs
				if (!point.requestKey || !point.sessionId)
					throw new Error('缺少主视觉原请求身份')
				const exact = {
					workId,
					executionId: point.executionId,
					requestKey: point.requestKey,
				}
				expect(initial.entries[0].resumeRefs).toEqual([
					expect.objectContaining({
						requestKey: point.requestKey,
						requestLabel: expect.stringContaining('主视觉'),
						reason: 'no_receipt',
					}),
				])
				const painter = db
					.prepare(`SELECT execution_id,status,interrupt_reason FROM task_execution
					WHERE session_id=? AND json_extract(input_ref,'$.productionExecutionId')=?
					AND execution_id<>?`)
					.get(point.sessionId, parent, point.executionId)
				expect(painter).toMatchObject({
					status: 'interrupted',
					interrupt_reason: 'art_paint_terminal',
				})
				expect(
					h.requests.filter((body) =>
						JSON.parse(body).tools?.some(
							(tool: { function: { name: string } }) =>
								tool.function.name === 'art_paint',
						),
					),
				).toHaveLength(1)
				// 仅构造旧库留下的归属形态。父制作、画师回合和图像请求均来自真实调度。
				if (history === '已交付的画师子执行') {
					if (!painter) throw new Error('缺少画师回合')
					db.prepare(
						"UPDATE task_execution SET status='delivered',finished_at=? WHERE execution_id=?",
					).run(Date.now(), painter.execution_id)
					db.prepare(
						"UPDATE task_execution SET input_ref=json_set(input_ref,'$.productionExecutionId',?) WHERE execution_id=?",
					).run(painter.execution_id, point.executionId)
					db.prepare(
						`UPDATE crew_item SET actions='["review"]',owner_route=json_set(owner_route,'$.view','session'),blocking_scope='none' WHERE item_id=?`,
					).run(point.requestKey)
				} else if (history === '旧工程缺少父标记') {
					db.prepare(
						"UPDATE task_execution SET input_ref=json_remove(input_ref,'$.productionExecutionId') WHERE execution_id=?",
					).run(point.executionId)
				} else if (history === '图片执行已收尾') {
					db.prepare(
						"UPDATE task_execution SET status='delivered',finished_at=? WHERE execution_id=?",
					).run(Date.now(), point.executionId)
				}
				await interruptedChats(h, p)
				const originalChats = chats()
				expect(originalChats).toHaveLength(3)
				const restored = (await h.restart()).entries.find(
					(e) => e.workId === workId,
				)
				expect(restored).toMatchObject({
					state: 'needs_attention',
					eligible: false,
					resumeRequired: true,
					resumeRefs: [point],
				})
				expect(restored?.resumeAction).toBeUndefined()
				expect(
					await h.call('crew.item', { workId, itemId: point.requestKey }),
				).toMatchObject({
					actions: ['retry'],
					ownerRoute: { view: 'queue' },
					blockedIds: [store.get(parent).taskId],
					target: { id: point.executionId },
				})
				const sent = h.requests.length
				expect((await h.call('crew.resume', { workId })).resumed).toBe(false)
				await h.call('crew.prioritize', { workId, preemptActive: true })
				await h.idle()
				expect(store.get(parent).status).toBe('interrupted')
				expect(h.requests).toHaveLength(sent)
				expect(images).toHaveLength(1)
				await expect(
					h.call('crew.request.retry', { ...exact, executionId: parent }),
				).rejects.toThrow()
				await expect(
					h.call('crew.request.retry', { ...exact, workId: workB }),
				).rejects.toThrow()
				const results = await Promise.allSettled([
					h.call('crew.request.retry', exact),
					h.call('crew.request.retry', exact),
				])
				expect(results.map((r) => r.status).sort()).toEqual([
					'fulfilled',
					'rejected',
				])
				await h.idle()
				expect(images).toHaveLength(2)
				if (history === '原步骤') expect(h.requests[sent]).toContain(steer)
				expect(store.get(parent).status).toBe('resumed')
				expect(store.get(String(step()?.execution_id)).resumesExecutionId).toBe(
					parent,
				)
				expect(step()?.status).toBe('completed')
				expect(pictures()).toMatchObject([
					{
						state: 'unknown',
						retry_approved_at: expect.any(Number),
						status: history === '图片执行已收尾' ? 'delivered' : 'resumed',
					},
					{
						state: 'delivered',
						resumes_execution_id: point.executionId,
						session_id: point.sessionId,
					},
				])
				expect(chats()).toEqual(originalChats)
				expect(verifications).toBe(0)
				const again = await h.restart()
				expect(again.entries[0].resumeRefs).toHaveLength(0)
				expect(
					(await h.call('crew.items', { workId })).items.filter(
						(i) => i.sourceKind === 'request',
					),
				).toEqual([])
				await expect(h.call('crew.request.retry', exact)).rejects.toThrow()
				expect(images).toHaveLength(2)
			},
			(p, _, mode) => {
				const transport = artTransport(
					p,
					mode,
					() => 'draw',
					async () => {
						if (images.length !== 1) return
						if (history === '原步骤') {
							const session = p.store
								.listSessions(workId)
								.find(
									(row) => row.role === 'painter' && row.status === 'running',
								)
							if (!session) throw new Error('缺少正在作画的会话')
							const reply = await harness.call('session.send', {
								workId,
								sessionId: session.sessionId,
								mode: 'steer',
								text: steer,
							})
							expect(reply.mode).toBe('steered')
						}
						throw new Error('断网，未收到凭据。')
					},
				)
				images = transport.requests
				return {
					imageEngine: transport.imageEngine,
					offlineTurn: offlinePainter,
					verify: async () => {
						verifications++
						return undefined
					},
				}
			},
		)
	},
)

it('F2：同一制作的两个未知请求逐个核对，释放一条不能提前恢复外层', async () => {
	await replayScenario(async (h, p) => {
		const demand = productionDemand(workId)
		requestTask(p, demand)
		const store = new ExecutionStore(p)
		store.start(demand.executionId)
		const two = duringProduction(p, demand, () =>
			['ch-1', 'ch-2'].map((chapterId) => {
				const request = startModelRequest(p, {
					workId,
					targetId: chapterId,
					inputRef: { chapterId, upstreamResultRefs: [] },
				})
				request.interrupt('断网')
				return {
					workId,
					requestKey: request.requestKey,
					executionId: request.executionId,
				}
			}),
		)
		const first = await h.restart()
		expect(first.entries[0].resumeRefs.map((r) => r.requestKey)).toEqual(
			two.map((r) => r.requestKey),
		)
		await expect(
			h.call('crew.request.retry', {
				...two[0],
				executionId: two[1].executionId,
			}),
		).rejects.toThrow()
		await h.call('crew.request.retry', two[1])
		const cold = await h.restart()
		expect(cold.entries[0]).toMatchObject({
			eligible: false,
			resumeRequired: true,
			resumeRefs: [{ requestKey: two[0].requestKey }],
		})
		expect(store.get(demand.executionId).status).toBe('interrupted')
		expect(h.requests).toHaveLength(0)
		await h.call('crew.request.retry', two[0])
		await h.idle()
		expect(store.get(demand.executionId).status).toBe('resumed')
		expect(h.requests).toHaveLength(1)
	})
})

it('F2：孤图在无排队记录的重启作品也可核对，只解除原图限制，不捏造制作任务', async () => {
	await replayScenario(async (h, p) => {
		expect((await h.call('crew.queue', {})).entries).toHaveLength(0)
		const requests = ['cg-bridge', 'cg-garden'].map((targetId) => {
			const request = startModelRequest(p, {
				workId,
				targetId,
				inputRef: { assetId: targetId, upstreamResultRefs: [] },
			})
			request.interrupt('断网')
			return {
				workId,
				requestKey: request.requestKey,
				executionId: request.executionId,
			}
		})
		const live = await h.call('crew.queue', {})
		expect(live.entries[0].resumeRefs).toHaveLength(2)
		const queue = await h.restart()
		expect(queue.entries[0]).toMatchObject({
			productionRequested: false,
			eligible: false,
			resumeRefs: requests.map(({ requestKey }) => ({
				requestKey,
				reason: 'unbound_image',
			})),
		})
		expect((await h.call('crew.resume', { workId })).resumed).toBe(false)
		await h.call('crew.prioritize', { workId, preemptActive: true })
		await h.call('crew.request.retry', requests[1])
		expect(unverifiedImageRequests(p, workId)).toEqual(
			new Map([['cg-bridge', requests[0].requestKey]]),
		)
		await h.restart()
		expect(
			p.database
				.prepare(
					'SELECT task_kind FROM task_execution WHERE task_kind IS NOT NULL',
				)
				.all(),
		).toHaveLength(0)
		expect(h.requests).toHaveLength(0)
		await expect(h.call('crew.request.retry', requests[1])).rejects.toThrow()
	})
})

it('F2：批准一次后再断网，新图有新请求身份；继续、重启和旧授权都不能再派发', async () => {
	let images: string[] = []
	await replayScenario(
		async (h, p) => {
			await visualPlan(h)
			const [before] = (await start(h)).entries[0].resumeRefs
			if (!before.requestKey) throw new Error('首次派发未留下核对入口。')
			const first = {
				workId,
				requestKey: before.requestKey,
				executionId: before.executionId,
			}
			await h.call('crew.request.retry', first)
			const [again] = (await h.idle()).entries[0].resumeRefs
			expect(images).toHaveLength(2)
			expect(again.requestKey).toBeTruthy()
			expect(again.requestKey).not.toBe(before.requestKey)
			expect(
				new ExecutionStore(p).get(again.executionId).resumesExecutionId,
			).toBe(before.executionId)
			await expect(h.call('crew.request.retry', first)).rejects.toThrow()
			await h.restart()
			expect((await h.call('crew.resume', { workId })).resumed).toBe(false)
			const queue = await h.idle()
			expect(queue.entries[0].resumeRefs).toEqual([again])
			expect(images).toHaveLength(2)
		},
		(p, _, mode) => {
			const transport = artTransport(p, mode, () => 'unknown')
			images = transport.requests
			return { imageEngine: transport.imageEngine, offlineTurn: offlinePainter }
		},
	)
})

it('F2：同作其他章先中断，确认只接续请求所属制作，不放开较早的中断任务', async () => {
	await replayScenario(async (h, p) => {
		const store = new ExecutionStore(p)
		const unrelated = productionDemand(workId, 'ch-2')
		requestTask(p, { ...unrelated, kind: 'repair', targetId: 'ch-2' })
		store.start(unrelated.executionId)
		store.interrupt(unrelated.executionId, 'needs_attention')
		const owner = productionDemand(workId)
		requestTask(p, owner)
		store.start(owner.executionId)
		const request = duringProduction(p, owner, () =>
			startModelRequest(p, {
				workId,
				targetId: 'ch-1',
				inputRef: { chapterId: 'ch-1', upstreamResultRefs: [] },
			}),
		)
		request.interrupt('断网')
		const first = await h.restart()
		expect(first.entries[0].resumeAction).toBe('others')
		await h.call('crew.request.retry', {
			workId,
			requestKey: request.requestKey,
			executionId: request.executionId,
		})
		await h.idle()
		expect(store.get(owner.executionId).status).toBe('resumed')
		expect(store.get(unrelated.executionId).status).toBe('interrupted')
		expect(h.requests).toHaveLength(1)
		await h.restart()
		expect(store.get(unrelated.executionId).status).toBe('interrupted')
	})
})

it('F2：主视觉获准重试一次后，同一回合再画照常出新图', async () => {
	let images: string[] = []
	await replayScenario(
		async (h, p) => {
			await visualPlan(h)
			const [point] = (await start(h)).entries[0].resumeRefs
			if (!point.requestKey) throw new Error('缺少主视觉原请求')
			await h.call('crew.request.retry', {
				workId,
				executionId: point.executionId,
				requestKey: point.requestKey,
			})
			await h.idle()
			expect(images).toHaveLength(3)
			expect(
				p.database
					.prepare(
						"SELECT state FROM model_request WHERE target_id='main_visual' ORDER BY rowid",
					)
					.all(),
			).toEqual([
				{ state: 'unknown' },
				{ state: 'delivered' },
				{ state: 'delivered' },
			])
		},
		(p, _, mode) => {
			let paints = 0
			const transport = artTransport(
				p,
				mode,
				() => 'draw',
				async () => {
					if (images.length === 1) throw new Error('断网，未收到凭据。')
				},
			)
			images = transport.requests
			return {
				imageEngine: transport.imageEngine,
				offlineTurn: (n: number, body: string) => {
					const last = JSON.parse(body).messages.at(-1)
					// 首次绘制断网；获准重试后的回合先补发，交付后再主动画第二张。
					if (paints === 2 && last.role === 'tool') {
						paints++
						return kernelSse('art_paint', {
							assetId: 'main_visual',
							kind: 'main-visual',
							subject: '石桥夜雨',
							pose: '回首',
							mood: '平静清澈',
						})
					}
					const reply = offlinePainter(n, body)
					if (
						reply !== undefined &&
						body.includes('"art_paint"') &&
						last.role === 'user'
					)
						paints++
					return reply
				},
				verify: async () => undefined,
			}
		},
	)
})
