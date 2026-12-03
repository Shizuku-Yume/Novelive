import { randomUUID } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { afterEach, expect, test, vi } from 'vitest'
import type { ProposalActions } from '../../packages/creator/src/chat'
import type { Proposal } from '../../packages/creator/src/contract'
import {
	createChatFixture,
	workId,
} from '../fixtures/cassettes/m2-chat/fixture'

let fixture: Awaited<ReturnType<typeof createChatFixture>> | undefined
afterEach(async () => {
	await fixture?.close()
	fixture = undefined
})

async function setup(workflows: Partial<ProposalActions> = {}) {
	const applying = Promise.withResolvers<void>()
	const release = Promise.withResolvers<void>()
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
			async applyIfCurrent(proposal) {
				if (proposal.payload.kind === 'requirements') {
					applying.resolve()
					await release.promise
					return { status: 'applied' }
				}
				return {
					status: 'applied',
					job: {
						jobId: proposal.payload.kind,
						summary: 'Started',
						watch: async () => ({ status: 'done', summary: 'Finished' }),
					},
				}
			},
			...workflows,
		},
	})
	const chat = fixture
	const {
		session: { sessionId },
	} = await chat.call('chat.create', { workId })
	const snapshot = () => chat.call('chat.get', { workId, sessionId })
	const results = async () =>
		(await snapshot()).entries.filter(
			(entry) =>
				entry.kind === 'message' &&
				entry.role === 'user' &&
				entry.parts.some(
					(part) =>
						part.type === 'text' && part.text.startsWith('<job-result '),
				),
		)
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
		return chat.call('proposal.resolve', {
			workId,
			proposalId,
			decision: { kind: 'approve' },
		})
	}
	return { chat, sessionId, snapshot, results, approve, applying, release }
}

const redo = {
	kind: 'redoChapter',
	chapterId: 'ch0001',
	expectedRevision: 'r1',
} as const
const resynthesize = {
	kind: 'resynthesizeVolume',
	volumeId: 'vol0001',
	expectedRevision: 'r1',
} as const

test('completion waits for a resolving approval in the same session', async () => {
	const { chat, approve, applying, release, results } = await setup()
	const approval = approve({
		kind: 'requirements',
		expectedRevision: 'r1',
		previous: 'Previous',
		next: 'Next',
	})
	try {
		await applying.promise
		await Promise.all([approve(redo), approve(redo)])
		await setImmediate()
		expect(await results()).toHaveLength(0)
	} finally {
		release.resolve()
		await approval
	}
	const first = await chat.waitFor((event) => event.status === 'done')
	await chat.waitFor(
		(event) => event.status === 'done' && event.headId !== first.headId,
	)
	expect(await results()).toHaveLength(2)
})

test('reopens the watcher for an approved chapter redo that has not finished', async () => {
	const recoverJob = vi.fn(async () => ({
		status: 'done' as const,
		summary: 'Recovered redo',
	}))
	const { chat, approve, results } = await setup({
		async applyIfCurrent() {
			return {
				status: 'applied',
				job: {
					jobId: 'redoChapter',
					summary: 'Started',
					async watch(signal) {
						await new Promise<void>((resolve) => {
							signal.addEventListener('abort', () => resolve(), { once: true })
						})
						signal.throwIfAborted()
						throw new Error('Expected the watcher to close')
					},
				},
			}
		},
		recoverJob,
	})
	await approve(redo)
	expect(await results()).toHaveLength(0)

	await chat.reopen()
	await vi.waitFor(async () => expect(await results()).toHaveLength(1))
	expect(recoverJob).toHaveBeenCalledWith(
		expect.objectContaining({ payload: redo, status: 'approved' }),
		expect.any(Number),
		expect.any(AbortSignal),
	)
	await chat.reopen()
	expect(recoverJob).toHaveBeenCalledTimes(1)
	expect(await results()).toHaveLength(1)
})

test.each([redo, resynthesize])(
	'$kind completion survives reopening while a user message is the head',
	async (payload) => {
		const { chat, sessionId, snapshot, approve, results } = await setup()
		const userId = randomUUID()
		chat.database
			.prepare(`INSERT INTO session_entry (session_id, entry_id, kind, at, content)
				VALUES (?, ?, 'message', ?, '{"role":"user","parts":[{"type":"text","text":"Unanswered"}]}')`)
			.run(sessionId, userId, Date.now())
		await approve(payload)
		await setImmediate()
		expect((await snapshot()).headId).toBe(userId)

		await chat.reopen()
		expect(await results()).toHaveLength(0)
		await chat.done(await chat.send(sessionId, 'Start another branch'))
		await vi.waitFor(async () => {
			expect(await results()).toMatchObject([
				{
					parts: [
						{
							type: 'text',
							text: `<job-result job="${payload.kind}" status="done">Finished</job-result>`,
						},
					],
				},
			])
		})
		await chat.reopen()
		expect(await results()).toHaveLength(1)
	},
)

test('chat.message events for an injected job-result turn carry the parent user row', async () => {
	// AG-2 活面板可见性：合成用户行（<job-result …>）只在后端存在，
	// 打开中的面板除了事件里的 user 投影没有任何途径拿到它；
	// 缺了这份投影，分支链断在缺口处，汇报整轮不可见。
	const { chat, approve } = await setup()
	await approve(redo)
	await vi.waitFor(() => {
		const injected = chat.events.find((candidate) =>
			candidate.user?.parts.some(
				(part) => part.type === 'text' && part.text.startsWith('<job-result '),
			),
		)
		expect(injected).toBeTruthy()
	})
	const injected = chat.events.find((candidate) =>
		candidate.user?.parts.some(
			(part) => part.type === 'text' && part.text.startsWith('<job-result '),
		),
	)
	expect(injected?.user?.id).toBe(injected?.message.parentId)
	expect(injected?.user?.role).toBe('user')
	expect(injected?.user?.parentId).toBeNull()
})

test('a stopped job does not resurrect after a restart', async () => {
	// §7.4：stopped 是持久标记——重启后不为它重建 watcher、不写结局、
	// 不注入会话；状态保持 stopped。
	const recoverJob = vi.fn(async () => ({
		status: 'done' as const,
		summary: 'Recovered redo',
	}))
	const { chat, sessionId, approve, results } = await setup({
		async applyIfCurrent() {
			return {
				status: 'applied',
				job: {
					jobId: 'redoChapter',
					summary: 'Started',
					async watch(signal) {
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
		recoverJob,
	})
	const approval = approve(redo)
	await approval
	const listed = await chat.call('chat.jobs', { workId, sessionId })
	expect(listed.jobs[0].status).toBe('pending')
	const proposalId = listed.jobs[0].proposalId

	const stopped = await chat.call('chat.abortJob', {
		workId,
		sessionId,
		proposalId,
	})
	expect(stopped.stopped).toBe(true)

	await chat.reopen()
	// 重启后等远超 watcher 注入时间：不重新武装、不注入、不覆盖 stopped。
	await new Promise((resolve) => setTimeout(resolve, 200))
	expect(recoverJob).not.toHaveBeenCalled()
	expect(await results()).toHaveLength(0)
	const row = chat.database
		.prepare(`SELECT payload FROM proposal WHERE proposal_id = ?`)
		.get(proposalId) as { payload: string }
	const job = JSON.parse(row.payload).job
	expect(job.stopped).toBe(1)
	expect(job.outcome).toBeUndefined()
	const after = await chat.call('chat.jobs', { workId, sessionId })
	expect(after.jobs[0].status).toBe('stopped')
})
