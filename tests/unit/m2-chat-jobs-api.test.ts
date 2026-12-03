import { randomUUID } from 'node:crypto'
import { afterEach, expect, test } from 'vitest'
import type { Proposal } from '../../packages/creator/src/contract'
import {
	createChatFixture,
	workId,
} from '../fixtures/cassettes/m2-chat/fixture'

/*
 * chat.jobs / chat.abortJob（AG-2/AG-4 后端）：确认通过的工作流任务在
 * 会话里可列出（进行中 → 完成/失败/停止），abort 之后追踪停止、
 * 结果不再注入会话，删除会话也会一并停止未完成的任务。
 */

let fixture: Awaited<ReturnType<typeof createChatFixture>> | undefined
afterEach(async () => {
	await fixture?.close()
	fixture = undefined
})

async function setup() {
	fixture = await createChatFixture({
		replay: {
			mode: 'replay',
			fetch: async () => {
				const chunk = JSON.stringify({
					choices: [
						{
							index: 0,
							delta: { role: 'assistant', content: 'Acknowledged.' },
							finish_reason: 'stop',
						},
					],
				})
				return new Response(`data: ${chunk}\n\ndata: [DONE]\n\n`, {
					headers: { 'content-type': 'text/event-stream' },
				})
			},
		},
		proposals: {
			async prepare() {
				throw new Error('Unexpected preparation')
			},
			async applyIfCurrent() {
				return {
					status: 'applied',
					job: {
						jobId: 'redoChapter',
						summary: 'Started',
						watch: async (signal: AbortSignal) => {
							await new Promise<void>((resolve) => {
								signal.addEventListener('abort', () => resolve(), {
									once: true,
								})
								setTimeout(resolve, 30_000)
							})
							signal.throwIfAborted()
							return { status: 'done' as const, summary: 'Finished' }
						},
					},
				}
			},
		},
	})
	const chat = fixture
	const {
		session: { sessionId },
	} = await chat.call('chat.create', { workId })
	const approve = (payload: Proposal['payload']) => {
		const proposalId = randomUUID()
		chat.database
			.prepare(`INSERT INTO proposal (proposal_id, work_id, session_id, kind, prompt, payload, created_at)
				VALUES (?, ?, ?, ?, 'test', ?, ?)`)
			.run(
				proposalId,
				workId,
				sessionId,
				payload.kind,
				JSON.stringify({ payload, chapterIds: [] }),
				Date.now(),
			)
		return {
			proposalId,
			resolution: chat.call('proposal.resolve', {
				workId,
				proposalId,
				decision: { kind: 'approve' },
			}),
		}
	}
	const jobs = () => chat.call('chat.jobs', { workId, sessionId })
	return { chat, sessionId, approve, jobs }
}

const redo = {
	kind: 'redoChapter',
	chapterId: 'ch0001',
	expectedRevision: 'r1',
} as const

test('chat.jobs lists an approved workflow job as pending', async () => {
	const { approve, jobs } = await setup()
	const { proposalId, resolution } = approve(redo)
	await resolution
	const listed = await jobs()
	expect(listed.jobs).toHaveLength(1)
	expect(listed.jobs[0].proposalId).toBe(proposalId)
	expect(listed.jobs[0].status).toBe('pending')
	expect(listed.jobs[0].jobId).toBe('redoChapter')
})

test('chat.abortJob stops tracking: job becomes stopped and no result is injected', async () => {
	const { chat, sessionId, approve, jobs } = await setup()
	const { proposalId, resolution } = approve(redo)
	await resolution

	const stopped = await chat.call('chat.abortJob', {
		workId,
		sessionId,
		proposalId,
	})
	expect(stopped.stopped).toBe(true)

	const listed = await jobs()
	expect(listed.jobs[0].status).toBe('stopped')

	// 等待远超 watcher 注入时间：结果消息绝不出现。
	await new Promise((resolve) => setTimeout(resolve, 150))
	const snapshot = await chat.call('chat.get', { workId, sessionId })
	const injected = snapshot.entries.filter(
		(entry) =>
			entry.kind === 'message' &&
			entry.role === 'user' &&
			entry.parts.some(
				(part) => part.type === 'text' && part.text.startsWith('<job-result '),
			),
	)
	expect(injected).toHaveLength(0)

	// 重复 abort 幂等返回未停止（已经不是 pending）。
	const again = await chat.call('chat.abortJob', {
		workId,
		sessionId,
		proposalId,
	})
	expect(again.stopped).toBe(false)
})

test('deleting the session stops its pending jobs', async () => {
	const { chat, sessionId, approve, jobs } = await setup()
	const { resolution } = approve(redo)
	await resolution
	expect((await jobs()).jobs[0].status).toBe('pending')

	await chat.call('chat.delete', { workId, sessionId })
	// 删除会话把 proposal 行从会话上摘下（session_id 置空）但保留审计——
	// 直接查库确认 stopSessionJobs 已在摘下之前写入 stopped 标记：
	// 重启后这条任务绝不复活（§7.4）。
	const row = chat.database
		.prepare(`SELECT payload FROM proposal WHERE work_id = ?`)
		.get(workId) as { payload: string } | undefined
	expect(row).toBeTruthy()
	const job = JSON.parse(row?.payload ?? '{}').job
	expect(job?.stopped).toBe(1)
	const list = await chat.call('chat.list', { workId })
	expect(
		list.sessions.every((session) => session.sessionId !== sessionId),
	).toBe(true)
})

test('chat.abortJob broadcasts a chat.job event so open panels update live', async () => {
	// AG-2：面板的任务卡只靠 chat.job 事件或整会话重开刷新——
	// 停止成功却不广播时，卡片在重开前一直渲染「进行中」，停止键如同虚设。
	const { chat, sessionId, approve } = await setup()
	const { proposalId, resolution } = approve(redo)
	await resolution
	expect(
		chat.jobEvents.some(
			(event) =>
				event.job.proposalId === proposalId && event.job.status === 'pending',
		),
	).toBe(true)

	await chat.call('chat.abortJob', { workId, sessionId, proposalId })
	const stopped = chat.jobEvents.find(
		(event) =>
			event.job.proposalId === proposalId && event.job.status === 'stopped',
	)
	expect(stopped).toBeTruthy()
	expect(stopped?.job.sessionId).toBe(sessionId)
})

test('chat.list projects the pending workflow count per session', async () => {
	// AG-4：删除非当前会话时的警示只能靠 chat.list 的横向投影——
	// chat.jobs 永远只查打开的会话。
	const { approve } = await setup()
	const { resolution } = approve(redo)
	await resolution
	const fixture2 = fixture
	const list = await fixture2?.call('chat.list', { workId })
	expect(list?.sessions[0]?.pendingJobs).toBe(1)
})
