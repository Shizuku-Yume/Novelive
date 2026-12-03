import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { contentText } from '@earendil-works/pi-ai'
import {
	defaultWorkSettings,
	formatVersion,
	projectFiles,
} from '@novelive/format/model'
import { afterEach, expect, test, vi } from 'vitest'
import { ChatService, registerChat } from '../../packages/creator/src/chat'
import { readTraceTool } from '../../packages/creator/src/chat/read-tools'
import { createReadBible } from '../../packages/creator/src/chat/read-tools-bible'
import { ChatStore } from '../../packages/creator/src/chat/store'
import type { CommandOutput } from '../../packages/creator/src/contract'
import { Project } from '../../packages/creator/src/project'
import {
	openProjectDatabase,
	ProjectTasks,
} from '../../packages/creator/src/project/database'
import { createRegistry } from '../../packages/creator/src/registry'
import { SourceIndex } from '../../packages/creator/src/source-index'
import {
	bridgeEvidence,
	bridgeRead,
	createChatFixture,
	image,
	model,
	prompts,
	rejectedReason,
	workId,
} from '../fixtures/cassettes/m2-chat/fixture'

let fixture: Awaited<ReturnType<typeof createChatFixture>> | undefined
afterEach(async () => {
	await fixture?.close()
	fixture = undefined
})

async function openFixture(...options: Parameters<typeof createChatFixture>) {
	fixture = await createChatFixture(...options)
	return fixture
}

test('preserves an interrupted reply in reopened history and follow-up context', async () => {
	let body!: ReadableStreamDefaultController<Uint8Array>
	const incoming = new ReadableStream<Uint8Array>({
		start(controller) {
			body = controller
			const chunk = {
				choices: [{ index: 0, delta: { content: 'Visible text' } }],
			}
			controller.enqueue(
				new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`),
			)
		},
	})
	const requests: unknown[] = []
	const chat = await openFixture({
		replay: {
			mode: 'replay',
			fetch: async (input, init) => {
				const request = await new Request(input, init).json()
				requests.push(request.messages)
				if (requests.length > 1) {
					const chunk = {
						choices: [
							{
								index: 0,
								delta: { content: 'Continued' },
								finish_reason: 'stop',
							},
						],
					}
					return new Response(
						`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`,
						{
							headers: { 'content-type': 'text/event-stream' },
						},
					)
				}
				return new Response(incoming, {
					headers: { 'content-type': 'text/event-stream' },
				})
			},
		},
	})
	const { session } = await chat.call('chat.create', { workId })
	const headId = await chat.send(session.sessionId, 'Test an interrupted reply')
	const parts = [{ type: 'text', text: 'Visible text' }]
	await chat.waitFor(
		(event) =>
			event.headId === headId &&
			event.status === 'streaming' &&
			event.message.parts.some((part) => part.type === 'text'),
	)
	body.error(new Error('Connection interrupted'))
	expect(
		await chat.waitFor(
			(event) => event.headId === headId && event.status !== 'streaming',
		),
	).toMatchObject({
		status: 'failed',
		message: { status: 'failed', parts },
	})
	await chat.reopen()
	const snapshot = await chat.call('chat.get', {
		workId,
		sessionId: session.sessionId,
	})
	const failedEntry = snapshot.entries.at(-1)
	expect(failedEntry).toMatchObject({
		id: headId,
		status: 'failed',
		parts,
	})
	// 失败原因随消息持久化：分类码 + 面向创作者的 message + 原始 detail，
	// 重开（读回）后仍在，面板据此处出原因行而不是干巴巴的「失败」。
	expect(failedEntry).toMatchObject({
		error: {
			code: expect.any(String),
			message: expect.any(String),
		},
	})
	const failedError = (failedEntry as { error?: { detail?: string } }).error
	expect(failedError?.detail).toContain('Connection interrupted')
	await chat.done(
		await chat.send(session.sessionId, 'Continue the reply', headId),
	)
	expect(requests).toHaveLength(2)
	expect(requests[1]).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				role: 'assistant',
				content: '[Interrupted response]\nVisible text',
			}),
		]),
	)
	const failedRuns = chat.database
		.prepare(
			`SELECT run_id, status FROM agent_run WHERE work_id = ? AND prompt_id = 'chat.main' ORDER BY started_at`,
		)
		.all(workId) as { run_id: string; status: string }[]
	expect(failedRuns.map((row) => row.status)).toEqual(['interrupted', 'ok'])
	const failedEvents = chat.database
		.prepare(`SELECT kind FROM agent_event WHERE run_id = ?`)
		.all(failedRuns[0].run_id) as { kind: string }[]
	expect(failedEvents.some((event) => event.kind === 'error')).toBe(true)
})

test('streams an attached image reply, cancels a retry, and reopens both branches', async () => {
	const chat = await openFixture()
	const {
		session: { sessionId },
	} = await chat.call('chat.create', { workId })
	const session = { workId, sessionId }
	await expect(
		chat.call('chat.attach', {
			...session,
			name: 'wrong.png',
			mimeType: 'image/png',
			base64: 'aGVsbG8=',
		}),
	).rejects.toMatchObject({ code: 'invalid_config' })
	const attachment = await chat.call('chat.attach', {
		...session,
		name: '../private-name.png',
		mimeType: 'image/png',
		base64: image,
	})
	expect(attachment.cachePath).toMatch(/^chat\/[a-f0-9-]+\.png$/)
	const foreign = (await chat.call('chat.create', { workId })).session.sessionId
	await expect(
		chat.send(foreign, prompts.image, null, [attachment.id]),
	).rejects.toMatchObject({ code: 'not_found' })
	await chat.call('chat.delete', { workId, sessionId: foreign })
	const original = await chat.send(sessionId, prompts.image, null, [
		attachment.id,
	])
	const final = await chat.done(original)
	expect(final.message.parts).toEqual([
		{ type: 'text', text: 'A tiny gray square.' },
	])
	expect(
		chat.events.some(
			({ message, status }) =>
				status === 'streaming' &&
				message.parts.some(
					(part) => part.type === 'text' && part.text === 'A tiny',
				),
		),
	).toBe(true)
	await expect(
		chat.call('chat.send', {
			...session,
			expectedHeadId: null,
			parentId: null,
			content: { text: 'Duplicate turn', attachmentIds: [] },
		}),
	).rejects.toMatchObject({ code: 'stale_revision' })
	await chat.reopen()
	const fork = await chat.send(sessionId, prompts.image, null, [attachment.id])
	const firstChunk = await chat.waitFor(
		({ headId, status, message }) =>
			headId === fork &&
			status === 'streaming' &&
			message.parts.some(
				(part) => part.type === 'text' && part.text === 'A tiny',
			),
	)
	expect(firstChunk.message.id).toBe(fork)
	expect(
		await chat.call('chat.stop', { ...session, headId: original }),
	).toEqual({ stopped: false })
	expect(await chat.call('chat.stop', { ...session, headId: fork })).toEqual({
		stopped: true,
	})
	expect((await chat.done(fork)).status).toBe('cancelled')
	await chat.call('chat.rename', { ...session, title: '桥上的小纸船' })
	await chat.reopen()
	const snapshot = await chat.call('chat.get', { ...session, headId: original })
	expect(snapshot).toMatchObject({
		headId: original,
		headIds: [original, fork],
		status: 'idle',
		session: { title: '桥上的小纸船' },
	})
	expect(snapshot.entries).toHaveLength(4)
	expect(snapshot.entries[0]).toMatchObject({
		parentId: null,
		parts: [{ type: 'text' }, { type: 'image', attachment }],
	})
	expect(snapshot.entries.at(-1)).toMatchObject({
		parts: [{ type: 'text', text: 'A tiny' }],
	})
	expect((await chat.call('chat.get', session)).headId).toBe(fork)
	await expect(
		chat.call('chat.get', { ...session, headId: 'unknown' }),
	).rejects.toMatchObject({ code: 'not_found' })
	await chat.call('chat.delete', session)
	expect(await chat.call('chat.list', { workId })).toEqual({ sessions: [] })
})

test('persists a branch-local summary without deleting the original history', async () => {
	const chat = await openFixture()
	const {
		session: { sessionId },
	} = await chat.call('chat.create', { workId })
	const first = await chat.send(sessionId, prompts.long)
	await chat.done(first)
	const second = await chat.send(sessionId, prompts.plan, first)
	await chat.done(second)
	const third = await chat.send(sessionId, prompts.compact, second)
	expect((await chat.done(third)).status).toBe('done')
	await chat.reopen()
	const snapshot = await chat.call('chat.get', { workId, sessionId })
	expect(snapshot.headIds).toEqual([third])
	expect(snapshot.entries).toContainEqual(
		expect.objectContaining({
			parentId: first,
			kind: 'compaction',
			summary: 'Keep the paper-boat motif.',
		}),
	)
	expect(snapshot.entries).toContainEqual(
		expect.objectContaining({
			kind: 'message',
			parts: [{ type: 'text', text: prompts.long }],
		}),
	)
	const fork = await chat.send(sessionId, prompts.plan)
	await chat.done(fork)
	expect((await chat.call('chat.get', { workId, sessionId })).headIds).toEqual([
		third,
		fork,
	])
})

test('uses the catalog context window when the model limit is automatic', async () => {
	const chat = await openFixture({
		mainModel: () => ({
			...model,
			model: 'gemini-3.8-flash',
			contextWindow: null,
		}),
	})
	const { session } = await chat.call('chat.create', { workId })
	const { sessionId } = session
	const long = `Remember this motif: ${'paper boats. '.repeat(4100)}`
	const first = await chat.send(sessionId, long)
	await chat.done(first)
	const second = await chat.send(sessionId, prompts.plan, first)
	await chat.done(second)
	const third = await chat.send(sessionId, prompts.compact, second)
	await chat.done(third)
	const snapshot = await chat.call('chat.get', { workId, sessionId })
	expect(snapshot.entries.every((entry) => entry.kind === 'message')).toBe(true)
})

test('only applies human-approved current proposals and returns rejection feedback after reopening', async () => {
	const chat = await openFixture()
	const propose = async () => {
		const {
			session: { sessionId },
		} = await chat.call('chat.create', { workId })
		const head = await chat.send(sessionId, prompts.propose)
		const event = await chat.done(head)
		const part = event.message.parts.find((part) => part.type === 'proposal')
		if (!part) throw new Error('No proposal in the replay')
		expect(part.proposal).toMatchObject({
			status: 'pending',
			chapterIds: ['ch0001'],
		})
		return { head, proposalId: part.proposal.id, sessionId }
	}
	const rejected = await propose()
	expect(chat.work.writes).toBe(0)
	const sibling = await chat.send(rejected.sessionId, prompts.plan)
	await chat.done(sibling)
	await chat.reopen()
	expect(
		await chat.call('proposal.get', {
			workId,
			proposalId: rejected.proposalId,
		}),
	).toMatchObject({ status: 'pending' })
	chat.work.revision = 'manually-changed'
	const stale = await chat.call('proposal.resolve', {
		workId,
		proposalId: rejected.proposalId,
		decision: { kind: 'approve' },
	})
	expect(stale).toMatchObject({
		status: 'stale',
		proposal: { status: 'pending' },
	})
	expect(chat.work.writes).toBe(0)
	const fromRejection = chat.events.length
	expect(
		await chat.call('proposal.resolve', {
			workId,
			proposalId: rejected.proposalId,
			decision: { kind: 'reject', reason: rejectedReason },
		}),
	).toMatchObject({
		status: 'resolved',
		proposal: { status: 'rejected', feedback: rejectedReason },
	})
	expect(
		(await chat.done(rejected.head, fromRejection)).message.parts,
	).toContainEqual({ type: 'text', text: 'I will keep the original tense.' })
	expect(
		(await chat.call('chat.get', { workId, sessionId: rejected.sessionId }))
			.headId,
	).toBe(sibling)
	expect(chat.work.writes).toBe(0)
	const approved = await propose()
	const fromApproval = chat.events.length
	for (let i = 0; i < 2; i++) {
		expect(
			await chat.call('proposal.resolve', {
				workId,
				proposalId: approved.proposalId,
				decision: { kind: 'approve' },
			}),
		).toMatchObject({ status: 'resolved', proposal: { status: 'approved' } })
	}
	expect((await chat.done(approved.head, fromApproval)).status).toBe('done')
	expect(chat.work).toMatchObject({ writes: 1, notes: 'Use present tense.' })
	await chat.reopen()
	expect(
		(
			await chat.call('chat.get', { workId, sessionId: approved.sessionId })
		).entries.at(-1),
	).toMatchObject({
		parts: expect.arrayContaining([
			expect.objectContaining({
				type: 'proposal',
				proposal: expect.objectContaining({ status: 'approved' }),
			}),
		]),
	})
})

test('returns a late rejection to the model even when its proposal was compacted', async () => {
	const chat = await openFixture()
	const { session } = await chat.call('chat.create', { workId })
	const { sessionId } = session
	const proposalHead = await chat.send(sessionId, prompts.propose)
	const event = await chat.done(proposalHead)
	const card = event.message.parts.find((part) => part.type === 'proposal')
	if (!card) throw new Error('No proposal in the replay')
	const first = await chat.send(sessionId, prompts.long, proposalHead)
	await chat.done(first)
	const second = await chat.send(sessionId, prompts.plan, first)
	await chat.done(second)
	const third = await chat.send(sessionId, prompts.compact, second)
	await chat.done(third)
	await chat.reopen()
	const snapshot = await chat.call('chat.get', { workId, sessionId })
	expect(snapshot.entries).toContainEqual(
		expect.objectContaining({ kind: 'compaction', parentId: first }),
	)
	await chat.call('proposal.resolve', {
		workId,
		proposalId: card.proposal.id,
		decision: { kind: 'reject', reason: rejectedReason },
	})
	const next = await chat.send(sessionId, 'What did the creator decide?', third)
	expect((await chat.done(next)).message.parts).toContainEqual({
		type: 'text',
		text: 'The creator wants to keep the original tense.',
	})
	expect(chat.work.writes).toBe(0)
})

test('delegates a structured specialist investigation and returns only its findings', async () => {
	const chat = await openFixture({ readTools: [bridgeRead] })
	const {
		session: { sessionId },
	} = await chat.call('chat.create', { workId })
	const head = await chat.send(sessionId, prompts.delegate)
	const event = await chat.done(head)
	expect(event.message.parts).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				type: 'subtask',
				role: 'continuity_checker',
				status: 'done',
			}),
			expect.objectContaining({
				type: 'tool',
				name: 'spawn_agent',
			}),
			{ type: 'text', text: 'The reviewer found no continuity issues.' },
		]),
	)
	const tool = event.message.parts.find(
		(part) => part.type === 'tool' && part.name === 'spawn_agent',
	)
	// The controller receives only the structured findings, rendered as data:
	// no injection-shaped escaping, and the child conversation never appears.
	if (tool?.type !== 'tool') throw new Error('No spawn_agent tool part')
	expect(tool.result).toContain('[continuity_checker]')
	expect(tool.result).toContain('(high)')
	expect(tool.result).toContain(`[${bridgeEvidence.details.evidenceId}]`)
	expect(tool.result).not.toContain('The paper boat floated under the bridge.')
	expect(tool.result).not.toContain('&lt;system-reminder')
	expect(chat.work.writes).toBe(0)
})

test('parks a batch of proposals until every card is resolved, then resumes once', async () => {
	const sse = (events: unknown[]) =>
		new Response(
			`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`,
			{ headers: { 'content-type': 'text/event-stream' } },
		)
	const text = (content: string) => [
		{
			choices: [
				{
					index: 0,
					delta: { role: 'assistant', content },
					finish_reason: null,
				},
			],
		},
		{ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
	]
	// Two proposal tool calls in a single assistant batch — the batch merge
	// path (spec §4.7): the run parks after both executions finish.
	const batchCall = [
		{
			choices: [
				{
					index: 0,
					delta: {
						role: 'assistant',
						tool_calls: [
							{
								index: 0,
								id: 'call_notes_1',
								type: 'function',
								function: {
									name: 'propose_adaptation_notes',
									arguments: JSON.stringify({
										text: 'Use present tense.',
										reason: 'Match the scene.',
									}),
								},
							},
							{
								index: 1,
								id: 'call_rule_1',
								type: 'function',
								function: {
									name: 'propose_rule',
									arguments: JSON.stringify({
										scope: 'work',
										rule: 'Never use flashbacks.',
										reason: 'Creator dislikes flashbacks.',
									}),
								},
							},
						],
					},
					finish_reason: null,
				},
			],
		},
		{ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
	]
	let fetches = 0
	const chat = await openFixture({
		replay: {
			mode: 'replay',
			fetch: async (input, init) => {
				fetches++
				const request = await new Request(input, init).json()
				const messages = request.messages as { role: string }[]
				const tools = messages.filter((m) => m.role === 'tool').length
				if (tools > 0) return sse(text('Both decisions are in.'))
				return sse(batchCall)
			},
		},
		proposals: {
			async prepare(intent) {
				if (intent.kind === 'requirements')
					return {
						prompt: intent.reason,
						payload: {
							kind: 'requirements' as const,
							expectedRevision: 'r1',
							previous: 'Keep past tense.',
							next: intent.text,
						},
						chapterIds: ['ch0001'],
					}
				if (intent.kind === 'rule')
					return {
						prompt: intent.reason,
						payload: {
							kind: 'rule' as const,
							expectedRevision: 'r1',
							scope: 'work' as const,
							rule: intent.rule,
							rules: [intent.rule],
						},
						chapterIds: ['ch0001'],
					}
				throw new Error('Unexpected proposal')
			},
			async applyIfCurrent(_proposal) {
				chat.work.writes++
				return { status: 'applied' as const }
			},
		},
	})
	const {
		session: { sessionId },
	} = await chat.call('chat.create', { workId })
	const head = await chat.send(sessionId, prompts.propose)
	const event = await chat.done(head)
	const cards = event.message.parts.filter((part) => part.type === 'proposal')
	expect(cards).toHaveLength(2)
	expect(event.status).toBe('done')
	const before = fetches
	// Resolving the first card must not resume the run: the sibling is pending.
	await chat.call('proposal.resolve', {
		workId,
		proposalId: cards[0].type === 'proposal' ? cards[0].proposal.id : '',
		decision: { kind: 'approve' },
	})
	await chat.call('proposal.resolve', {
		workId,
		proposalId: cards[0].type === 'proposal' ? cards[0].proposal.id : '',
		decision: { kind: 'approve' },
	})
	// resume() runs synchronously inside proposal.resolve, so once the event
	// loop has turned, any incorrectly triggered resume would have started a
	// model request. Yielding macrotasks, never wall-clock time.
	for (let i = 0; i < 10; i++)
		await new Promise<void>((resolve) => setImmediate(resolve))
	expect(fetches).toBe(before)
	// Resolving the second card resumes the run exactly once.
	await chat.call('proposal.resolve', {
		workId,
		proposalId: cards[1].type === 'proposal' ? cards[1].proposal.id : '',
		decision: { kind: 'reject', reason: 'Flashbacks are fine occasionally.' },
	})
	const resumed = await chat.waitFor(
		(event) =>
			event.sessionId === sessionId &&
			event.status !== 'streaming' &&
			event.message.parts.some(
				(part) =>
					part.type === 'text' && part.text === 'Both decisions are in.',
			),
	)
	expect(resumed.status).toBe('done')
	expect(fetches).toBe(before + 1)
	expect(chat.work.writes).toBe(1)
	const runs = chat.database
		.prepare(
			'SELECT workflow_id, scope_key FROM agent_run WHERE work_id = ? ORDER BY scope_key',
		)
		.all(workId)
	expect(runs).toEqual([
		{ workflow_id: event.message.id, scope_key: `chat-main:${sessionId}:1` },
		{
			workflow_id: event.message.id,
			scope_key: `chat-main:${sessionId}:1:resume:1`,
		},
	])
})

test.each([
	'with a decision retry',
	'without a decision retry',
	'with a rejected sibling',
])('resumes a committed rewrite after reopening %s', async (resume) => {
	const rewrite = {
		proposalId: 'rewrite-artifact',
		workId,
		chapterId: 'ch0001',
		sceneId: '00000001',
		expectedRevision: 'r1',
		hunks: [{ id: 'h1', afterLineId: null, before: [], after: [] }],
	}
	let fetches = 0
	let applies = 0
	const reasons =
		resume === 'with a rejected sibling' ? ['Pacing', 'Tone'] : ['Pacing']
	const committed = Promise.withResolvers<void>()
	const interrupt = Promise.withResolvers<void>()
	const chat = await openFixture({
		replay: {
			mode: 'replay',
			fetch: async () => {
				const delta =
					++fetches === 1
						? {
								role: 'assistant',
								tool_calls: reasons.map((reason, index) => ({
									index,
									id: `call_rewrite_${index}`,
									type: 'function',
									function: {
										name: 'propose_rewrite_scene',
										arguments: JSON.stringify({
											chapterId: rewrite.chapterId,
											sceneId: rewrite.sceneId,
											instruction: 'Tighten the dialogue',
											reason,
										}),
									},
								})),
							}
						: { content: 'Rewrite approved.' }
				const finish_reason = fetches === 1 ? 'tool_calls' : 'stop'
				return new Response(
					`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason }] })}\n\ndata: [DONE]\n\n`,
					{ headers: { 'content-type': 'text/event-stream' } },
				)
			},
		},
		proposals: {
			async prepare(intent) {
				if (intent.kind !== 'rewriteScene')
					throw new Error('Unexpected proposal')
				return {
					prompt: intent.reason,
					chapterIds: [rewrite.chapterId],
					payload: {
						kind: 'rewriteScene',
						request: {
							workId,
							chapterId: intent.chapterId,
							sceneId: intent.sceneId,
							instruction: intent.instruction,
							expectedRevision: rewrite.expectedRevision,
						},
					},
				}
			},
			async applyIfCurrent(_proposal, _signal, commitApproval) {
				applies++
				if (!commitApproval) throw new Error('No approval commit hook')
				commitApproval(chat.database, rewrite)
				committed.resolve()
				await interrupt.promise
				throw new Error('interrupted after approval commit')
			},
		},
	})
	const {
		session: { sessionId },
	} = await chat.call('chat.create', { workId })
	const head = await chat.send(sessionId, 'Suggest a rewrite')
	const { parts } = (await chat.done(head)).message
	const card = parts.find(
		(part) => part.type === 'proposal' && part.proposal.prompt === 'Pacing',
	)
	if (card?.type !== 'proposal') throw new Error('Expected a rewrite proposal')
	if (resume === 'with a rejected sibling') {
		const sibling = parts.find(
			(part) => part.type === 'proposal' && part.proposal.prompt === 'Tone',
		)
		if (sibling?.type !== 'proposal')
			throw new Error('Expected a sibling proposal')
		await expect(
			chat.call('proposal.resolve', {
				workId,
				proposalId: sibling.proposal.id,
				decision: { kind: 'reject' },
			}),
		).resolves.toMatchObject({ proposal: { status: 'rejected' } })
	}
	await chat.reopen()
	expect(await chat.call('chat.get', { workId, sessionId })).toMatchObject({
		headId: head,
		status: 'idle',
	})
	const decision = {
		workId,
		proposalId: card.proposal.id,
		decision: { kind: 'approve' },
	} as const
	const applying = expect(
		chat.call('proposal.resolve', decision),
	).rejects.toThrow('interrupted after approval commit')
	try {
		await Promise.race([committed.promise, applying])
		await expect(
			chat.call('proposal.resolve', decision),
		).resolves.toMatchObject({
			proposal: { status: 'approved' },
		})
		for (let i = 0; i < 10; i++)
			await new Promise<void>((resolve) => setImmediate(resolve))
		expect(fetches).toBe(1)
	} finally {
		interrupt.resolve()
		await applying
	}
	const start = chat.events.length
	await chat.reopen()
	if (resume === 'with a decision retry') {
		await expect(
			chat.call('proposal.resolve', decision),
		).resolves.toMatchObject({
			proposal: { status: 'approved' },
			rewrite,
		})
		await expect(
			chat.call('proposal.resolve', decision),
		).resolves.toMatchObject({
			proposal: { status: 'approved' },
			rewrite,
		})
	}
	expect((await chat.done(head, start)).message.parts).toContainEqual({
		type: 'text',
		text: 'Rewrite approved.',
	})
	expect(fetches).toBe(2)
	await chat.reopen()
	await chat.call('proposal.resolve', decision)
	for (let i = 0; i < 10; i++)
		await new Promise<void>((resolve) => setImmediate(resolve))
	expect(fetches).toBe(2)
	expect(applies).toBe(1)
})

test('writes a finished workflow job back into the session and wakes the controller', async () => {
	const sse = (events: unknown[]) =>
		new Response(
			`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`,
			{ headers: { 'content-type': 'text/event-stream' } },
		)
	const text = (content: string) => [
		{
			choices: [
				{
					index: 0,
					delta: { role: 'assistant', content },
					finish_reason: null,
				},
			],
		},
		{ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
	]
	const toolCall = [
		{
			choices: [
				{
					index: 0,
					delta: {
						role: 'assistant',
						tool_calls: [
							{
								index: 0,
								id: 'call_notes',
								type: 'function',
								function: {
									name: 'propose_adaptation_notes',
									arguments: JSON.stringify({
										text: 'Use present tense.',
										reason: 'Match the scene.',
									}),
								},
							},
						],
					},
					finish_reason: null,
				},
			],
		},
		{ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
	]
	const chat = await openFixture({
		replay: {
			mode: 'replay',
			fetch: async (input, init) => {
				const request = await new Request(input, init).json()
				const messages = request.messages as {
					role: string
					content?: unknown
				}[]
				const lastUser = messages.findLast((message) => message.role === 'user')
				const lastUserText =
					typeof lastUser?.content === 'string'
						? lastUser.content
						: ((lastUser?.content as { type?: string; text?: string }[]) ?? [])
								.flatMap((part) =>
									part.type === 'text' ? [part.text ?? ''] : [],
								)
								.join('')
				const tools = messages.filter((m) => m.role === 'tool').length
				if (lastUserText.startsWith('<job-result '))
					return sse(text('The redo finished: two paragraphs added.'))
				if (tools > 0) return sse(text('I will use the present tense.'))
				return sse(toolCall)
			},
		},
		proposals: {
			async prepare(intent) {
				if (intent.kind !== 'requirements')
					throw new Error('Unexpected proposal')
				return {
					prompt: intent.reason,
					payload: {
						kind: 'requirements' as const,
						expectedRevision: 'r1',
						previous: 'Keep past tense.',
						next: intent.text,
					},
					chapterIds: ['ch0001'],
				}
			},
			async applyIfCurrent(proposal) {
				if (proposal.payload.kind !== 'requirements')
					throw new Error('Unexpected proposal')
				if (
					proposal.payload.expectedRevision !== chat.work.revision ||
					proposal.payload.previous !== chat.work.notes
				)
					return { status: 'stale' as const }
				chat.work.notes = proposal.payload.next
				chat.work.revision = 'r-next'
				chat.work.writes++
				return {
					status: 'applied' as const,
					job: {
						jobId: 'job-redo-1',
						summary: '重做章节已排入制作队列',
						watch: async () => ({
							status: 'done' as const,
							summary: '章节重做完成，新增两段。',
						}),
					},
				}
			},
		},
	})
	const {
		session: { sessionId },
	} = await chat.call('chat.create', { workId })
	const head = await chat.send(sessionId, prompts.propose)
	const event = await chat.done(head)
	const card = event.message.parts.find((part) => part.type === 'proposal')
	if (card?.type !== 'proposal') throw new Error('No proposal replayed')
	const approving = chat.call('proposal.resolve', {
		workId,
		proposalId: card.proposal.id,
		decision: { kind: 'approve' },
	})
	// The approval settles first; the injected job-result turn then runs the
	// controller once more and finishes the session.
	expect(await approving).toMatchObject({
		status: 'resolved',
		proposal: { status: 'approved' },
	})
	const injected = await chat.waitFor(
		(event) =>
			event.sessionId === sessionId &&
			event.status !== 'streaming' &&
			event.message.parts.some(
				(part) =>
					part.type === 'text' &&
					part.text === 'The redo finished: two paragraphs added.',
			),
	)
	expect(injected.status).toBe('done')
	await chat.reopen()
	const snapshot = await chat.call('chat.get', { workId, sessionId })
	const entries = snapshot.entries.filter((entry) => entry.kind === 'message')
	const userEntry = entries.at(-2)
	expect(userEntry).toMatchObject({
		role: 'user',
		parts: [
			{
				type: 'text',
				text: '<job-result job="job-redo-1" status="done">章节重做完成，新增两段。</job-result>',
			},
		],
	})
	expect(entries.at(-1)).toMatchObject({ role: 'assistant' })
	expect(snapshot.headId).toBe(entries.at(-1)?.id)
})

test('waits for an in-flight approval before closing the project database', async () => {
	const started = Promise.withResolvers<void>()
	const release = Promise.withResolvers<void>()
	const chat = await openFixture({}, async () => {
		started.resolve()
		await release.promise
	})
	const { session } = await chat.call('chat.create', { workId })
	const event = await chat.done(
		await chat.send(session.sessionId, prompts.propose),
	)
	const card = event.message.parts.find((part) => part.type === 'proposal')
	if (!card) throw new Error('No proposal in the replay')
	const target = { workId, proposalId: card.proposal.id }
	const approving = chat.call('proposal.resolve', {
		...target,
		decision: { kind: 'approve' },
	})
	await started.promise
	let reopened = false
	const reopening = chat.reopen().then(() => {
		reopened = true
	})
	try {
		await new Promise<void>((resolve) => setImmediate(resolve))
		expect(reopened).toBe(false)
	} finally {
		release.resolve()
		await Promise.all([approving, reopening])
	}
	expect(await chat.call('proposal.get', target)).toMatchObject({
		status: 'approved',
	})
	expect(chat.work.writes).toBe(1)
})

test('hydrates a legacy subtask part without role so chat.get output passes validation', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'novelive-legacy-chat-'))
	try {
		const db = openProjectDatabase(join(directory, 'project.db'), true)
		new ProjectTasks(db).registerWork({ workId, title: 'Paper Boats' })
		const session = new ChatStore(db, workId).create('Legacy')
		const at = Date.now()
		// 旧版存档的子任务没有 role 字段，角色存在 label 里
		for (const [entryId, label] of [
			['legacy-entry-1', 'investigator'],
			['legacy-entry-2', 'unrecognized-label'],
		] as const) {
			db.prepare(
				`INSERT INTO session_entry (session_id, entry_id, parent_id, kind, at, content)
				VALUES (?, ?, NULL, 'message', ?, ?)`,
			).run(
				session.sessionId,
				entryId,
				at,
				JSON.stringify({
					role: 'assistant',
					parts: [{ type: 'subtask', id: entryId, label, status: 'done' }],
				}),
			)
		}
		const service = new ChatService({
			database: db,
			workId,
			cacheDir: directory,
			mainModel() {
				throw new Error('Network forbidden')
			},
			emit() {},
			onError() {},
		})
		const registry = createRegistry()
		registerChat(registry, () => service)
		// 走 registry 调用：输出不符合契约会直接抛错
		const snapshot = await registry.run(
			'chat.get',
			{ workId, sessionId: session.sessionId },
			new AbortController().signal,
		)
		const subtasks = (snapshot as CommandOutput<'chat.get'>).entries.flatMap(
			(entry) =>
				entry.kind === 'message'
					? entry.parts.filter((part) => part.type === 'subtask')
					: [],
		)
		expect(subtasks).toHaveLength(2)
		// label 是合法角色时直接恢复 role
		expect(subtasks[0]).toMatchObject({
			role: 'investigator',
			label: 'investigator',
		})
		// label 不是合法角色时退回默认角色
		expect(subtasks[1]).toMatchObject({
			role: 'investigator',
			label: 'investigator',
		})
		await service.close()
		db.close()
	} finally {
		await rm(directory, { force: true, recursive: true })
	}
})

test('forces a tool-less wrap-up reply when the turn budget is exhausted', async () => {
	// The model is stubborn: it keeps calling the read tool on every turn. The
	// budget state machine (spec §4.7) must inject the soft reminder after 30
	// requests, strip the tools at 40, and end the run on the wrap-up reply.
	const sse = (events: unknown[]) =>
		new Response(
			`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`,
			{ headers: { 'content-type': 'text/event-stream' } },
		)
	const toolCall = [
		{
			choices: [
				{
					index: 0,
					delta: {
						role: 'assistant',
						tool_calls: [
							{
								index: 0,
								id: 'call_loop',
								type: 'function',
								function: { name: 'scan_notes', arguments: '{}' },
							},
						],
					},
					finish_reason: null,
				},
			],
		},
		{ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
	]
	const text = (content: string) => [
		{
			choices: [
				{
					index: 0,
					delta: { role: 'assistant', content },
					finish_reason: null,
				},
			],
		},
		{ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
	]
	let requests = 0
	let softReminderAt: number | undefined
	let wrapUpAt: number | undefined
	const chat = await openFixture({
		mainModel: () => ({ ...model, contextWindow: 32000, maxOutputTokens: 1 }),
		replay: {
			mode: 'replay',
			fetch: async (input, init) => {
				requests++
				const request = await new Request(input, init).json()
				const wire = JSON.stringify(request.messages)
				if (
					softReminderAt === undefined &&
					wire.includes('剩余') &&
					wire.includes('请求预算')
				)
					softReminderAt = requests
				// pi-ai omits the tools key when the tool list is empty (or sends []).
				if (
					wrapUpAt === undefined &&
					((request.tools as unknown[]) ?? []).length === 0
				) {
					wrapUpAt = requests
					expect(wire).toContain('请求预算已用完')
					return sse(text('Wrapping up within budget.'))
				}
				return sse(toolCall)
			},
		},
		readTools: [
			{
				name: 'scan_notes',
				label: 'scan_notes',
				description: 'scan',
				parameters: { type: 'object', properties: {} },
				async execute() {
					return {
						content: [{ type: 'text' as const, text: 'nothing' }],
						details: undefined,
					}
				},
			},
		],
	})
	const {
		session: { sessionId },
	} = await chat.call('chat.create', { workId })
	const head = await chat.send(sessionId, 'loop forever')
	const event = await chat.done(head)
	expect(event.status).toBe('done')
	// 40 counted tool turns, then exactly one forced tool-less wrap-up reply.
	expect(requests).toBe(41)
	expect(softReminderAt).toBe(31)
	expect(wrapUpAt).toBe(41)
	expect(event.message.parts).toContainEqual({
		type: 'text',
		text: 'Wrapping up within budget.',
	})
	const runs = chat.database
		.prepare(`SELECT * FROM agent_run WHERE work_id = ?`)
		.all(workId) as {
		run_id: string
		status: string
		prompt_id: string
		prompt_version: number
		scope_key: string
	}[]
	expect(runs).toHaveLength(1)
	expect(runs[0]).toMatchObject({
		prompt_id: 'chat.main',
		prompt_version: 1,
		scope_key: `chat-main:${sessionId}:1`,
		status: 'escalated',
	})
	const events = chat.database
		.prepare(
			`SELECT kind, payload_json FROM agent_event WHERE run_id = ? ORDER BY seq`,
		)
		.all(runs[0].run_id) as { kind: string; payload_json: string }[]
	expect(events.filter((e) => e.kind === 'request')).toHaveLength(41)
	expect(events.filter((e) => e.kind === 'tool_call')).toHaveLength(40)
	expect(events.filter((e) => e.kind === 'tool_result')).toHaveLength(40)
	expect(
		events
			.filter((e) => e.kind === 'budget')
			.map((e) => JSON.parse(e.payload_json).remaining),
	).toEqual([10, 0])
})

test('recalls compacted-away history through the recall_history tool', async () => {
	// Turn 1 plants a detail inside a huge message; turn 3 compacts it away and
	// the model uses recall_history to answer from the stored originals (spec §4.8).
	const sse = (events: unknown[]) =>
		new Response(
			`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`,
			{ headers: { 'content-type': 'text/event-stream' } },
		)
	const text = (content: string) => [
		{
			choices: [
				{
					index: 0,
					delta: { role: 'assistant', content },
					finish_reason: null,
				},
			],
		},
		{ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
	]
	const recallCall = [
		{
			choices: [
				{
					index: 0,
					delta: {
						role: 'assistant',
						tool_calls: [
							{
								index: 0,
								id: 'call_recall',
								type: 'function',
								function: {
									name: 'recall_history',
									arguments: JSON.stringify({ query: 'SCARLET Mira İSTANBUL' }),
								},
							},
						],
					},
					finish_reason: null,
				},
			],
		},
		{ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
	]
	const summaryCall = [
		{
			choices: [
				{
					index: 0,
					delta: {
						role: 'assistant',
						tool_calls: [
							{
								index: 0,
								id: 'call_summary',
								type: 'function',
								function: {
									name: 'submit_summary',
									arguments: JSON.stringify({
										goals: ['compressed'],
										decisions: [],
										preferences: [],
										proposals: [],
										referencedIds: [],
										openQuestions: [],
										lastActions: [],
									}),
								},
							},
						],
					},
					finish_reason: null,
				},
			],
		},
		{ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
	]
	let phase = 0
	const chat = await openFixture({
		replay: {
			mode: 'replay',
			fetch: async (input, init) => {
				const request = await new Request(input, init).json()
				const messages = request.messages as {
					role: string
					content?: unknown
				}[]
				const firstSystem = messages.find(
					(message) => message.role === 'system',
				)
				if (
					typeof firstSystem?.content === 'string' &&
					firstSystem.content.includes('You compress the earlier part')
				)
					return sse(summaryCall)
				const last = messages.at(-1)
				if (last?.role === 'tool')
					return sse(text('The ribbon was scarlet, as noted earlier.'))
				if (phase >= 2) return sse(recallCall)
				if (phase === 0)
					return sse(
						text(
							`The ribbon is scarlet. ${'background. '.repeat(200)}It belonged to Mira. She bought it in İstanbul.`,
						),
					)
				return sse(text('Noted.'))
			},
		},
	})
	const {
		session: { sessionId },
	} = await chat.call('chat.create', { workId })
	const long = `The ribbon is scarlet. ${'padding text. '.repeat(1400)}`
	const first = await chat.send(sessionId, long)
	await chat.done(first)
	phase = 1
	const second = await chat.send(
		sessionId,
		'Tell me more about the plot.',
		first,
	)
	await chat.done(second)
	phase = 2
	const third = await chat.send(sessionId, 'What color was the ribbon?', second)
	const event = await chat.done(third)
	expect(event.status).toBe('done')
	const recall = event.message.parts.find(
		(part) => part.type === 'tool' && part.name === 'recall_history',
	)
	if (recall?.type !== 'tool') throw new Error('No recall_history part')
	expect(recall.result).toContain('She bought it in İstanbul.')
	expect(recall.result).toContain('The ribbon is scarlet')
	expect(recall.result).toContain('It belonged to Mira.')
	expect(event.message.parts).toContainEqual({
		type: 'text',
		text: 'The ribbon was scarlet, as noted earlier.',
	})
	// The compaction entry exists and the recall surfaced pre-compaction content.
	await chat.reopen()
	const snapshot = await chat.call('chat.get', { workId, sessionId })
	expect(snapshot.entries.some((entry) => entry.kind === 'compaction')).toBe(
		true,
	)
	const compactRun = chat.database
		.prepare(`SELECT run_id FROM agent_run WHERE work_id = ? AND scope_key = ?`)
		.get(workId, `chat-main:${sessionId}:3`) as { run_id: string } | undefined
	if (!compactRun) throw new Error('missing compact run')
	const compactEvents = chat.database
		.prepare(`SELECT kind, payload_json FROM agent_event WHERE run_id = ?`)
		.all(compactRun.run_id) as { kind: string; payload_json: string }[]
	expect(
		compactEvents.some(
			(e) =>
				e.kind === 'compact' && JSON.parse(e.payload_json).reason === 'summary',
		),
	).toBe(true)
})

test('keeps a proposal receipt when older reads are replaced with re-read stubs', async () => {
	type RequestMessage = { tool_call_id?: string; content?: string }
	const requests: RequestMessage[][] = []
	const chat = await openFixture({
		mainModel: () => ({ ...model, contextWindow: 9000, maxOutputTokens: 32 }),
		readTools: [
			{
				...bridgeRead,
				execute: async (id) => ({
					content: [
						{
							type: 'text',
							text: id === 'old-read' ? 'reader evidence '.repeat(6000) : id,
						},
					],
					details: undefined,
				}),
			},
		],
		replay: {
			mode: 'replay',
			fetch: async (input, init) => {
				const { messages } = await new Request(input, init).json()
				requests.push(messages)
				const call = (id: string, name: string, args: object, index = 0) => ({
					index,
					id,
					type: 'function',
					function: { name, arguments: JSON.stringify(args) },
				})
				const toolCalls =
					requests.length === 1
						? [
								call('proposal', 'propose_adaptation_notes', {
									text: 'Use the past tense.',
									reason: 'Keep narration consistent.',
								}),
							]
						: requests.length === 2
							? ['old-read', 'recent-read', 'latest-read'].map((id, index) =>
									call(id, bridgeRead.name, {}, index),
								)
							: []
				const choices = [
					{
						index: 0,
						delta: toolCalls.length
							? { tool_calls: toolCalls }
							: { content: 'Finished' },
						finish_reason: toolCalls.length ? 'tool_calls' : 'stop',
					},
				]
				return new Response(
					`data: ${JSON.stringify({ choices })}\n\ndata: [DONE]\n\n`,
					{ headers: { 'content-type': 'text/event-stream' } },
				)
			},
		},
	})
	const {
		session: { sessionId },
	} = await chat.call('chat.create', { workId })
	const proposalHead = await chat.send(sessionId, 'Propose adaptation notes.')
	const result = await chat.done(proposalHead)
	expect(result.message.parts).toContainEqual(
		expect.objectContaining({
			type: 'proposal',
			proposal: expect.objectContaining({ status: 'pending' }),
		}),
	)
	await chat.done(
		await chat.send(sessionId, 'Check the evidence.', proposalHead),
	)
	const resultText = (id: string) =>
		requests[2]?.find((message) => message.tool_call_id === id)?.content
	expect(resultText('old-read') ?? '').toContain('call again to re-read')
	expect(resultText('proposal')).toBe(
		'Still awaiting the creator’s decision. No change has been applied.',
	)
})

test.each([8192, 5400])(
	'compacts the active first tool chain at a complete batch and restores it on reopen with a %i-token summary window',
	verifyFirstTurnCompaction,
)

// Varied English narrative filler, indexed per paragraph: realistic fiction
// text the tokenizer measures at roughly 0.25 tokens per character (against
// the chars/3.5 ≈ 0.286 the old heuristic assumed). The sizes below are tuned
// so each tool batch is large enough that the tokenizer-measured context
// crosses the compaction threshold — and, crucially, large enough that even
// after a fold the retained newest batch plus the fresh one crosses it again,
// which is what forces a genuine second, incremental fold. The CJK-heavy
// estimator-separation case is covered by the agent-level stubbing tests.
function evidenceLines(count: number) {
	return Array.from(
		{ length: count },
		(_, index) =>
			`Paragraph ${index + 1}: the paper boat drifted beneath the seventh arch of the stone bridge while lantern light trembled across the water, and the red string at its bow fluttered in the river wind.`,
	).join('\n')
}

async function verifyFirstTurnCompaction(summaryWindow: number) {
	type RequestMessage = {
		role: string
		content?: string | { text?: string }[]
		tool_calls?: { id: string }[]
		tool_call_id?: string
	}
	const text = (message: RequestMessage) =>
		typeof message.content === 'string'
			? message.content
			: (message.content ?? []).map((part) => part.text ?? '').join('')
	const requests: RequestMessage[][] = []
	const summaries: string[] = []
	const summaryOutputLimits: number[] = []
	const toolCounts: number[] = []
	const chat = await openFixture({
		mainModel: () => ({ ...model, contextWindow: 9000, maxOutputTokens: 32 }),
		summaryModel: () => ({
			...model,
			contextWindow: summaryWindow,
			maxOutputTokens: 1024,
		}),
		readTools: [
			{
				name: 'test_read',
				label: 'test_read',
				description: 'Read test evidence.',
				parameters: {
					type: 'object',
					properties: { query: { type: 'string' } },
					required: ['query'],
				},
				execute: async (_id, args) => {
					const { query } = args as { query: string }
					return {
						content: [
							{
								type: 'text',
								text:
									query === 'latest1' || query === 'latest2'
										? 'Latest evidence'
										: evidenceLines(110),
							},
						],
						details: {},
					}
				},
			},
		],
		replay: {
			mode: 'replay',
			fetch: async (input, init) => {
				const {
					messages,
					tools,
					max_tokens,
					max_completion_tokens,
				}: {
					messages: RequestMessage[]
					tools?: unknown[]
					max_tokens?: number
					max_completion_tokens?: number
				} = await new Request(input, init).json()
				const summarize = messages.some((message) =>
					text(message).includes('You compress the earlier part'),
				)
				const call = (id: string, name: string, args: object, index = 0) => ({
					index,
					id,
					type: 'function',
					function: { name, arguments: JSON.stringify(args) },
				})
				let toolCalls: ReturnType<typeof call>[] = []
				if (summarize) {
					summaries.push(messages.map(text).join('\n'))
					summaryOutputLimits.push(max_tokens ?? max_completion_tokens ?? 0)
					toolCalls = [
						call('summary', 'submit_summary', {
							goals: [`chain summary ${summaries.length}`],
							decisions: [],
							preferences: [],
							proposals: [],
							referencedIds: [],
							openQuestions: [],
							lastActions: [],
						}),
					]
				} else {
					requests.push(messages)
					toolCounts.push(tools?.length ?? 0)
					if (requests.length === 1)
						toolCalls = [
							call('old1', 'test_read', { query: 'old1' }),
							call('old2', 'test_read', { query: 'old2' }, 1),
						]
					if (requests.length === 2)
						toolCalls = [
							call('recent1', 'test_read', { query: 'recent1' }),
							call('recent2', 'test_read', { query: 'recent2' }, 1),
						]
					if (requests.length === 3)
						toolCalls = [
							call('mid1', 'test_read', { query: 'mid1' }),
							call('mid2', 'test_read', { query: 'mid2' }, 1),
						]
					if (requests.length === 4)
						toolCalls = [
							call('latest1', 'test_read', { query: 'latest1' }),
							call('latest2', 'test_read', { query: 'latest2' }, 1),
						]
				}
				const choices = [
					{
						index: 0,
						delta: toolCalls.length
							? { tool_calls: toolCalls }
							: { content: 'Finished' },
						finish_reason: toolCalls.length ? 'tool_calls' : 'stop',
					},
				]
				return new Response(
					`data: ${JSON.stringify({ choices })}\n\ndata: [DONE]\n\n`,
					{ headers: { 'content-type': 'text/event-stream' } },
				)
			},
		},
	})
	const {
		session: { sessionId },
	} = await chat.call('chat.create', { workId })
	const first = await chat.send(sessionId, 'Find the first-turn evidence.')
	expect((await chat.done(first)).status).toBe('done')
	const payloadBytes = (messages: RequestMessage[]) =>
		Buffer.byteLength(JSON.stringify(messages))
	if (summaryWindow === 8192)
		console.info(
			`first-turn benchmark: outgoing transcript bytes=${payloadBytes(requests[2])}; summary calls=${summaries.length}`,
		)
	// Two successive folds fire under the tokenizer measure: each batch pair is
	// large enough that the first fold — which keeps the newest complete batch
	// whole — still leaves the context over the threshold once the next batch
	// lands, so the cut walks forward and folds again incrementally. Once the
	// small latest batch is the only thing after the summary the estimate
	// drops below the threshold and folding stops (no infinite loop).
	expect(summaries).toHaveLength(2)
	if (summaryWindow === 8192) expect(summaryOutputLimits).toEqual([1024, 1024])
	else
		for (const limit of summaryOutputLimits) {
			expect(limit).toBeGreaterThanOrEqual(128)
			expect(limit).toBeLessThan(Math.floor(summaryWindow / 8))
		}
	expect(summaries[0]).toContain('Find the first-turn evidence.')
	expect(summaries[0]).toContain('transcript data was omitted')
	expect(summaries[0]).toContain('paper boat')
	// The second fold is incremental: it compresses on top of the first
	// summary (chain summary 1 is part of its input) and the already-folded
	// first batch is not compressed again.
	expect(summaries[1]).toContain('chain summary 1')
	expect(summaries[1]).not.toContain('old1')
	expect(
		requests[2].filter((message) => message.role === 'user').map(text),
	).toContain('Find the first-turn evidence.')
	// The first fold has happened by the third request: the pinned summary
	// section rides the context in place of the compacted batches.
	expect(requests[2].map(text).join('\n')).toContain('chain summary 1')
	expect(toolCounts[2]).toBe(toolCounts[1])
	expect(toolCounts[2]).toBeGreaterThan(0)
	// The second fold lands on the mid-batch request: the chained summary is
	// now the only trace of the compacted batches, and the retained latest
	// complete batch — the mid batch — is what the cut kept whole.
	expect(requests[3].flatMap((message) => message.tool_call_id ?? [])).toEqual([
		'mid1',
		'mid2',
	])
	expect(requests[3].map(text).join('\n')).toContain('chain summary 2')
	expect(requests[3].map(text).join('\n')).not.toContain('chain summary 1')
	// On the final request of the first turn the small latest batch joins the
	// retained mid batch; both folds have completed and the estimate has
	// dropped below the threshold, so no further fold fires. The compacted
	// old, recent and mid filler never reappears — only the chained summary
	// and the small latest evidence remain.
	expect(requests[4].flatMap((message) => message.tool_call_id ?? [])).toEqual([
		'mid1',
		'mid2',
		'latest1',
		'latest2',
	])
	expect(requests[4].map(text).join('\n')).toContain('chain summary 2')
	expect(requests[4].map(text).join('\n')).toContain('Latest evidence')
	expect(requests[4].map(text).join('\n')).not.toContain('Paragraph 50:')

	await chat.reopen()
	const snapshot = await chat.call('chat.get', { workId, sessionId })
	expect(snapshot.entries).toContainEqual(
		expect.objectContaining({ kind: 'compaction', parentId: first }),
	)
	const followup = await chat.send(
		sessionId,
		'Continue from the evidence.',
		first,
	)
	expect((await chat.done(followup)).status).toBe('done')
	// The reopen reconstructs the chained compaction from the stored entries:
	// the followup rides on the chained summary and the small retained tail,
	// never on the compacted original batches.
	const reopenRequest = requests.at(-1)
	expect(reopenRequest).toBeDefined()
	expect(reopenRequest?.map(text).join('\n')).toContain('chain summary 2')
	expect(reopenRequest?.map(text).join('\n')).not.toContain('Paragraph 50:')
}

test('survives a failing summarizer and compacts on a later run', async () => {
	const sse = (events: unknown[]) =>
		new Response(
			`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`,
			{ headers: { 'content-type': 'text/event-stream' } },
		)
	const text = (content: string) => [
		{
			choices: [
				{
					index: 0,
					delta: { role: 'assistant', content },
					finish_reason: null,
				},
			],
		},
		{ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
	]
	const summaryCall = [
		{
			choices: [
				{
					index: 0,
					delta: {
						role: 'assistant',
						tool_calls: [
							{
								index: 0,
								id: 'call_summary',
								type: 'function',
								function: {
									name: 'submit_summary',
									arguments: JSON.stringify({
										goals: ['compressed'],
										decisions: [],
										preferences: [],
										proposals: [],
										referencedIds: [],
										openQuestions: [],
										lastActions: [],
									}),
								},
							},
						],
					},
					finish_reason: null,
				},
			],
		},
		{ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
	]
	// The first summarizer request fails with a definitive 400 — retried
	// statuses (5xx/429) would only postpone the same outcome behind backoff —
	// every later attempt succeeds. Compaction first becomes possible in the
	// third turn: the cut needs a user group that survives whole, and a turn's
	// history ends at its parent.
	let summaryAttempts = 0
	const errors: unknown[] = []
	const chat = await openFixture({
		onError(error) {
			errors.push(error)
		},
		replay: {
			mode: 'replay',
			fetch: async (input, init) => {
				const request = await new Request(input, init).json()
				const messages = request.messages as {
					role: string
					content?: unknown
				}[]
				const firstSystem = messages.find(
					(message) => message.role === 'system',
				)
				if (
					typeof firstSystem?.content === 'string' &&
					firstSystem.content.includes('You compress the earlier part')
				) {
					summaryAttempts++
					if (summaryAttempts === 1)
						return new Response(
							JSON.stringify({
								error: { message: 'synthetic summarizer failure' },
							}),
							{ status: 400, headers: { 'content-type': 'application/json' } },
						)
					return sse(summaryCall)
				}
				return sse(text('Noted.'))
			},
		},
	})
	const {
		session: { sessionId },
	} = await chat.call('chat.create', { workId })
	const first = await chat.send(
		sessionId,
		`The ribbon is scarlet. ${'padding text. '.repeat(1400)}`,
	)
	await chat.done(first)
	const second = await chat.send(
		sessionId,
		'Tell me more about the plot.',
		first,
	)
	await chat.done(second)
	const third = await chat.send(sessionId, prompts.plan, second)
	const event = await chat.done(third)
	// The failure is reported through onError, not thrown: the reply completes
	// on stubbing alone and no compaction is persisted.
	expect(event.status).toBe('done')
	expect(errors).toHaveLength(1)
	expect(summaryAttempts).toBe(1)
	// The failed attempt is not memoized: the next run compacts cleanly.
	const fourth = await chat.send(sessionId, prompts.plan, third)
	expect((await chat.done(fourth)).status).toBe('done')
	expect(summaryAttempts).toBe(2)
	await chat.reopen()
	const snapshot = await chat.call('chat.get', { workId, sessionId })
	expect(snapshot.entries.some((entry) => entry.kind === 'compaction')).toBe(
		true,
	)
})

test('falls back to text placeholder for image attachments when main connection lacks vision', async () => {
	const seenBodies: Record<string, unknown>[] = []
	const chat = await openFixture({
		mainModel: () => ({ ...model, vision: false }),
		replay: {
			mode: 'replay',
			fetch: async (input, init) => {
				const body = (await new Request(input, init).json()) as Record<
					string,
					unknown
				>
				seenBodies.push(body)
				return new Response(
					`${[
						{
							choices: [
								{
									index: 0,
									delta: {
										role: 'assistant',
										content: 'Understood without image.',
									},
									finish_reason: null,
								},
							],
						},
						{ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
					]
						.map((event) => `data: ${JSON.stringify(event)}\n\n`)
						.join('')}data: [DONE]\n\n`,
					{ headers: { 'content-type': 'text/event-stream' } },
				)
			},
		},
	})
	const {
		session: { sessionId },
	} = await chat.call('chat.create', { workId })
	const attachment = await chat.call('chat.attach', {
		workId,
		sessionId,
		name: 'photo.png',
		mimeType: 'image/png',
		base64: image,
	})
	const headId = await chat.send(sessionId, 'Check this image.', null, [
		attachment.id,
	])
	const done = await chat.done(headId)
	expect(done.message.parts).toEqual([
		{ type: 'text', text: 'Understood without image.' },
	])
	expect(seenBodies).toHaveLength(1)
	const wire = JSON.stringify(seenBodies[0].messages)
	expect(wire).not.toContain('image_url')
	expect(wire).toContain('this connection cannot see images')
})
test('records agent_run and agent_event rows for a tool-using chat turn and reads them via read_trace', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'novelive-chat-trace-'))
	try {
		const project = await Project.create(join(directory, 'project'), {
			formatVersion,
			seriesId: 'series',
			title: '测试工程',
			volumeIds: ['vol01'],
		})
		try {
			await project.write(projectFiles.volume('vol01'), {
				formatVersion,
				volumeId: 'vol01',
				title: '第一卷',
				workIds: [workId],
			})
			await project.write(projectFiles.work('vol01', workId), {
				formatVersion,
				workId,
				title: '测试作品',
				version: 0,
				appVersion: '0.1.0',
				minReaderVersion: 1,
				language: 'zh-CN',
				chapterIds: ['ch0001'],
				settings: defaultWorkSettings(),
			})
			project.tasks.registerWork({ workId, title: '测试作品' })
			let turn = 0
			const sse = (events: unknown[]) =>
				new Response(
					`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`,
					{ headers: { 'content-type': 'text/event-stream' } },
				)
			const doneEvents: { status: string; headId: string }[] = []
			const service = new ChatService({
				database: project.database,
				workId,
				cacheDir: join(directory, 'cache'),
				mainModel: () => model,
				readTools: [
					{
						name: 'inspect_note',
						label: 'inspect_note',
						description: 'Read a note',
						parameters: {
							type: 'object',
							properties: { id: { type: 'string' } },
							required: ['id'],
							additionalProperties: false,
						},
						async execute(_id, args) {
							return {
								content: [
									{
										type: 'text',
										text: `note:${(args as { id: string }).id}`,
									},
								],
								details: undefined,
							}
						},
					},
				],
				replay: {
					mode: 'replay',
					fetch: async () => {
						turn++
						if (turn === 1) {
							return sse([
								{
									choices: [
										{
											index: 0,
											delta: {
												role: 'assistant',
												tool_calls: [
													{
														index: 0,
														id: 'call_inspect',
														type: 'function',
														function: {
															name: 'inspect_note',
															arguments: JSON.stringify({ id: 'n1' }),
														},
													},
												],
											},
											finish_reason: null,
										},
									],
								},
								{
									choices: [
										{ index: 0, delta: {}, finish_reason: 'tool_calls' },
									],
									usage: {
										prompt_tokens: 120,
										completion_tokens: 18,
										total_tokens: 138,
										prompt_tokens_details: { cached_tokens: 24 },
									},
								},
							])
						}
						return sse([
							{
								choices: [
									{
										index: 0,
										delta: { role: 'assistant', content: 'Checked note n1.' },
										finish_reason: null,
									},
								],
							},
							{
								choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
								usage: {
									prompt_tokens: 180,
									completion_tokens: 12,
									total_tokens: 192,
									prompt_tokens_details: { cached_tokens: 60 },
								},
							},
						])
					},
				},
				emit(event) {
					if (event.payload.status !== 'streaming')
						doneEvents.push({
							status: event.payload.status,
							headId: event.payload.headId,
						})
				},
				onError() {},
			})
			try {
				const { session } = service.create()
				const { headId } = service.send(
					{
						workId,
						sessionId: session.sessionId,
						expectedHeadId: null,
						parentId: null,
						content: { text: 'Inspect note n1', attachmentIds: [] },
					},
					new AbortController().signal,
				)
				await vi.waitFor(() => {
					expect(doneEvents).toContainEqual({ status: 'done', headId })
				})
				const runs = project.database
					.prepare(`SELECT * FROM agent_run WHERE work_id = ?`)
					.all(workId) as {
					run_id: string
					stage: string
					prompt_id: string
					prompt_version: number
					scope_key: string
					role: string
					model: string
					status: string
					usage_json: string
					ended_at: number | null
				}[]
				expect(runs).toHaveLength(1)
				expect(runs[0]).toMatchObject({
					stage: 'chat',
					prompt_id: 'chat.main',
					prompt_version: 1,
					scope_key: `chat-main:${session.sessionId}:1`,
					role: 'main',
					model: model.model,
					status: 'ok',
				})
				expect(runs[0].ended_at).not.toBeNull()
				expect(JSON.parse(runs[0].usage_json)).toMatchObject({
					output: 30,
					cacheRead: 84,
				})
				const traceEvents = project.database
					.prepare(
						`SELECT seq, kind, payload_json FROM agent_event WHERE run_id = ? ORDER BY seq`,
					)
					.all(runs[0].run_id) as {
					seq: number
					kind: string
					payload_json: string
				}[]
				const attempts = traceEvents
					.filter((event) => event.kind === 'model_attempt')
					.map((event) => JSON.parse(event.payload_json))
				expect(attempts).toMatchObject([
					{
						status: 'completed',
						streamed: true,
						firstTokenMs: expect.any(Number),
					},
					{
						status: 'completed',
						streamed: true,
						firstTokenMs: expect.any(Number),
					},
				])
				const events = traceEvents.filter(
					(event) => event.kind !== 'model_attempt',
				)
				expect(JSON.parse(events[0].payload_json).modelCallId).toBe(
					attempts[0].modelCallId,
				)
				expect(JSON.parse(events[2].payload_json).toolCallId).toBe(
					'call_inspect',
				)
				expect(events.map((event) => event.kind)).toEqual([
					'request',
					'tool_call',
					'tool_result',
					'request',
				])
				expect(JSON.parse(events[0].payload_json)).toMatchObject({
					turn: 1,
					cacheRead: 24,
				})
				expect(JSON.parse(events[1].payload_json)).toMatchObject({
					tool: 'inspect_note',
					args: '{"id":"n1"}',
				})
				expect(JSON.parse(events[2].payload_json)).toMatchObject({
					tool: 'inspect_note',
					isError: false,
				})
				expect(JSON.parse(events[3].payload_json)).toMatchObject({
					turn: 2,
					cacheRead: 60,
				})
				const traceTool = readTraceTool({
					project,
					workId,
					volumeId: 'vol01',
					sourceIndex: new SourceIndex(project.database),
					bible: createReadBible(),
				})
				const listResult = await traceTool.execute('trace-list', {
					stage: 'chat',
					workflowId: headId,
				})
				const listText = contentText(listResult.content)
				expect(listText).toContain(runs[0].run_id.slice(0, 8))
				expect(listText).toContain('chat.main@1')
				expect(listText).toContain('ok')
				const detailResult = await traceTool.execute('trace-detail', {
					runId: runs[0].run_id.slice(0, 8),
				})
				const detailText = contentText(detailResult.content)
				expect(detailText).toContain(`run ${runs[0].run_id}`)
				expect(detailText).toContain('prompt chat.main@1')
				expect(detailText).toContain('turns 2, tool calls 1')
				expect(detailText).toContain('cache read 84')
				expect(detailText).toContain('inspect_note')
				expect(detailText).toContain(
					'attempt 1: completed (HTTP 200), first token',
				)
			} finally {
				await service.close()
			}
		} finally {
			project.close()
		}
	} finally {
		await rm(directory, { recursive: true, force: true })
	}
})

test('marks crashed running chat.main runs interrupted on reopen and never reuses them', async () => {
	let calls = 0
	const chat = await openFixture({
		replay: {
			mode: 'replay',
			fetch: async () => {
				calls++
				return new Response(
					`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: 'Fresh reply.' }, finish_reason: null }] })}\n\n` +
						`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n` +
						'data: [DONE]\n\n',
					{ headers: { 'content-type': 'text/event-stream' } },
				)
			},
		},
	})
	const {
		session: { sessionId },
	} = await chat.call('chat.create', { workId })
	chat.database
		.prepare(
			`INSERT INTO agent_run
			 (run_id, work_id, stage, scope_key, prompt_id, prompt_version, role, model, api, input_hash, status, started_at)
			 VALUES ('crashed-chat', ?, 'chat', ?, 'chat.main', 1, 'main', ?, 'openai-completions', 'hash-crashed', 'running', 1)`,
		)
		.run(workId, `chat-main:${sessionId}:1`, model.model)
	await chat.reopen()
	const crashed = chat.database
		.prepare(
			`SELECT status, ended_at FROM agent_run WHERE run_id = 'crashed-chat'`,
		)
		.get() as { status: string; ended_at: number | null }
	expect(crashed.status).toBe('interrupted')
	expect(crashed.ended_at).not.toBeNull()

	const first = await chat.send(sessionId, 'Hello again')
	expect((await chat.done(first)).status).toBe('done')
	const second = await chat.send(sessionId, 'Hello again', null)
	expect((await chat.done(second)).status).toBe('done')
	expect(calls).toBe(2)
	const rows = chat.database
		.prepare(
			`SELECT run_id, scope_key, status FROM agent_run WHERE work_id = ? ORDER BY started_at`,
		)
		.all(workId) as { run_id: string; scope_key: string; status: string }[]
	expect(rows).toHaveLength(3)
	expect(rows[0]).toMatchObject({
		run_id: 'crashed-chat',
		status: 'interrupted',
	})
	expect(rows[1]).toMatchObject({
		scope_key: `chat-main:${sessionId}:1`,
		status: 'ok',
	})
	expect(rows[2]).toMatchObject({
		scope_key: `chat-main:${sessionId}:2`,
		status: 'ok',
	})
})

test('second ChatService keeps in-flight live runs running while interrupting orphan rows', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'novelive-chat-live-'))
	const db = openProjectDatabase(join(directory, 'project.db'), true)
	new ProjectTasks(db).registerWork({ workId, title: 'Paper Boats' })
	const { promise: inFlight, resolve: markInFlight } =
		Promise.withResolvers<void>()
	const { promise: fetchGate, resolve: releaseFetch } =
		Promise.withResolvers<void>()
	const doneEvents: { headId: string; status: string }[] = []
	const first = new ChatService({
		database: db,
		workId,
		cacheDir: join(directory, 'cache'),
		mainModel: () => model,
		replay: {
			mode: 'replay',
			fetch: async () => {
				markInFlight()
				await fetchGate
				return new Response(
					`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: 'Completed.' }, finish_reason: null }] })}\n\n` +
						`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n` +
						'data: [DONE]\n\n',
					{ headers: { 'content-type': 'text/event-stream' } },
				)
			},
		},
		emit(event) {
			if (event.payload.status !== 'streaming')
				doneEvents.push({
					headId: event.payload.headId,
					status: event.payload.status,
				})
		},
		onError() {},
	})
	let second: ChatService | undefined
	try {
		const { session } = first.create()
		const { headId } = first.send(
			{
				workId,
				sessionId: session.sessionId,
				expectedHeadId: null,
				parentId: null,
				content: { text: 'Stay alive', attachmentIds: [] },
			},
			new AbortController().signal,
		)
		await inFlight
		const liveBefore = db
			.prepare(
				`SELECT run_id, status FROM agent_run WHERE work_id = ? AND status = 'running'`,
			)
			.all(workId) as { run_id: string; status: string }[]
		expect(liveBefore).toHaveLength(1)
		const liveRunId = liveBefore[0].run_id

		db.prepare(
			`INSERT INTO agent_run
			 (run_id, work_id, stage, scope_key, prompt_id, prompt_version, role, model, api, input_hash, status, started_at)
			 VALUES ('orphan-run', ?, 'chat', 'chat-main:dead:1', 'chat.main', 1, 'main', ?, 'openai-completions', 'hash-orphan', 'running', 1)`,
		).run(workId, model.model)

		second = new ChatService({
			database: db,
			workId,
			cacheDir: join(directory, 'cache'),
			mainModel: () => model,
			emit() {},
			onError() {},
		})

		const orphan = db
			.prepare(
				`SELECT status, ended_at FROM agent_run WHERE run_id = 'orphan-run'`,
			)
			.get() as { status: string; ended_at: number | null }
		expect(orphan.status).toBe('interrupted')
		expect(orphan.ended_at).not.toBeNull()

		const liveDuring = db
			.prepare(`SELECT status, ended_at FROM agent_run WHERE run_id = ?`)
			.get(liveRunId) as { status: string; ended_at: number | null }
		expect(liveDuring.status).toBe('running')
		expect(liveDuring.ended_at).toBeNull()

		releaseFetch()
		await vi.waitFor(() => {
			expect(doneEvents).toContainEqual({ status: 'done', headId })
		})

		const liveAfter = db
			.prepare(`SELECT status, ended_at FROM agent_run WHERE run_id = ?`)
			.get(liveRunId) as { status: string; ended_at: number | null }
		expect(liveAfter.status).toBe('ok')
		expect(liveAfter.ended_at).not.toBeNull()
	} finally {
		releaseFetch()
		await second?.close()
		await first.close()
		db.close()
		await rm(directory, { recursive: true, force: true })
	}
})

test('finalizes a crashed assistant placeholder as interrupted on restore without resuming it', async () => {
	let requests = 0
	const chat = await openFixture({
		replay: {
			mode: 'replay',
			fetch: async () => {
				requests++
				return new Response(
					`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: 'Fresh reply.' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
					{ headers: { 'content-type': 'text/event-stream' } },
				)
			},
		},
	})
	const {
		session: { sessionId },
	} = await chat.call('chat.create', { workId })
	const userId = randomUUID()
	const assistantId = randomUUID()
	const at = Date.now()
	// The crash shape: session.ts persists the user message and an empty
	// assistant row before generation; without the terminal write in turn.ts
	// the row keeps no parts, no turn, and no status.
	chat.database
		.prepare(
			`INSERT INTO session_entry (session_id, entry_id, parent_id, kind, at, content)
			 VALUES (?, ?, NULL, 'message', ?, ?)`,
		)
		.run(
			sessionId,
			userId,
			at,
			JSON.stringify({ role: 'user', parts: [{ type: 'text', text: 'Hi' }] }),
		)
	chat.database
		.prepare(
			`INSERT INTO session_entry (session_id, entry_id, parent_id, kind, at, content)
			 VALUES (?, ?, ?, 'message', ?, ?)`,
		)
		.run(
			sessionId,
			assistantId,
			userId,
			at + 1,
			'{"role":"assistant","parts":[]}',
		)

	await chat.reopen()
	expect(requests).toBe(0)
	const snapshot = await chat.call('chat.get', { workId, sessionId })
	const restored = snapshot.entries.find((entry) => entry.id === assistantId)
	expect(restored).toMatchObject({
		kind: 'message',
		role: 'assistant',
		status: 'interrupted',
		parts: [],
	})
	expect(snapshot.status).toBe('idle')

	// The interrupted placeholder is never resumed; a follow-up turn starts
	// fresh and the model sees no phantom blank reply for it.
	const headId = await chat.send(sessionId, 'Hello again')
	expect((await chat.done(headId)).status).toBe('done')
	expect(requests).toBe(1)
	const entries = (await chat.call('chat.get', { workId, sessionId })).entries
	expect(
		entries.filter(
			(entry) => entry.kind === 'message' && entry.role === 'user',
		),
	).toHaveLength(2)
})

test('a second service does not interrupt a placeholder whose generation is live', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'novelive-chat-live-entry-'))
	const db = openProjectDatabase(join(directory, 'project.db'), true)
	new ProjectTasks(db).registerWork({ workId, title: 'Paper Boats' })
	const { promise: inFlight, resolve: markInFlight } =
		Promise.withResolvers<void>()
	const { promise: fetchGate, resolve: releaseFetch } =
		Promise.withResolvers<void>()
	const first = new ChatService({
		database: db,
		workId,
		cacheDir: join(directory, 'cache'),
		mainModel: () => model,
		replay: {
			mode: 'replay',
			fetch: async () => {
				markInFlight()
				await fetchGate
				return new Response(
					`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: 'Completed.' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
					{ headers: { 'content-type': 'text/event-stream' } },
				)
			},
		},
		emit() {},
		onError() {},
	})
	let second: ChatService | undefined
	try {
		const { session } = first.create()
		const { headId } = first.send(
			{
				workId,
				sessionId: session.sessionId,
				expectedHeadId: null,
				parentId: null,
				content: { text: 'Stay alive', attachmentIds: [] },
			},
			new AbortController().signal,
		)
		await inFlight
		const row = () =>
			db
				.prepare(
					`SELECT content FROM session_entry WHERE session_id = ? AND entry_id = ?`,
				)
				.get(session.sessionId, headId) as { content: string }
		expect(JSON.parse(row().content).status).toBeUndefined()

		// Restoring a second service over the same database must not stamp the
		// live placeholder: its generation is in flight in this process.
		second = new ChatService({
			database: db,
			workId,
			cacheDir: join(directory, 'cache'),
			mainModel: () => model,
			emit() {},
			onError() {},
		})
		expect(JSON.parse(row().content).status).toBeUndefined()
		const restored = second.get(session.sessionId).entries.at(-1)
		expect(restored).toMatchObject({
			role: 'assistant',
			parts: [],
		})
		expect(
			restored && 'status' in restored ? restored.status : undefined,
		).toBeUndefined()

		releaseFetch()
		await vi.waitFor(() => {
			expect(JSON.parse(row().content).status).toBeUndefined()
			expect(JSON.parse(row().content).parts).toEqual([
				{ type: 'text', text: 'Completed.' },
			])
		})
		// Once the live turn finished, a third restore finalizes nothing: the
		// row carries its terminal content already.
		const third = new ChatService({
			database: db,
			workId,
			cacheDir: join(directory, 'cache'),
			mainModel: () => model,
			emit() {},
			onError() {},
		})
		try {
			expect(third.get(session.sessionId).entries.at(-1)).toMatchObject({
				role: 'assistant',
				parts: [{ type: 'text', text: 'Completed.' }],
			})
		} finally {
			await third.close()
		}
	} finally {
		releaseFetch()
		await second?.close()
		await first.close()
		db.close()
		await rm(directory, { recursive: true, force: true })
	}
})

test('injectJobResult surfaces non-not_found database errors instead of treating them as session deletion', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'novelive-chat-joberr-'))
	const db = openProjectDatabase(join(directory, 'project.db'), true)
	new ProjectTasks(db).registerWork({ workId, title: 'Paper Boats' })
	const errors: unknown[] = []
	const events: { headId: string; status: string }[] = []
	const { promise: watchGate, resolve: releaseWatch } =
		Promise.withResolvers<void>()
	const sse = (chunks: unknown[]) =>
		new Response(
			`${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('')}data: [DONE]\n\n`,
			{ headers: { 'content-type': 'text/event-stream' } },
		)
	const service = new ChatService({
		database: db,
		workId,
		cacheDir: join(directory, 'cache'),
		mainModel: () => model,
		proposals: {
			async prepare(intent) {
				if (intent.kind !== 'redoChapter') throw new Error('unexpected')
				return {
					prompt: intent.reason,
					payload: {
						kind: 'redoChapter',
						chapterId: intent.chapterId,
						expectedRevision: 'r1',
					},
					chapterIds: [intent.chapterId],
				}
			},
			async applyIfCurrent() {
				return {
					status: 'applied',
					job: {
						jobId: 'redo:ch0001',
						summary: '章节重做',
						async watch() {
							await watchGate
							return { status: 'done', summary: '章节重做完成' }
						},
					},
				}
			},
		},
		replay: {
			mode: 'replay',
			fetch: async () =>
				sse([
					{
						choices: [
							{
								index: 0,
								delta: {
									role: 'assistant',
									tool_calls: [
										{
											index: 0,
											id: 'call_redo',
											type: 'function',
											function: {
												name: 'propose_redo_chapter',
												arguments: JSON.stringify({
													chapterId: 'ch0001',
													reason: '重做第一章',
												}),
											},
										},
									],
								},
								finish_reason: null,
							},
						],
					},
					{ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
				]),
		},
		emit(event) {
			if (event.payload.status !== 'streaming')
				events.push({
					headId: event.payload.headId,
					status: event.payload.status,
				})
		},
		onError(error) {
			errors.push(error)
		},
	})
	try {
		const { session } = service.create()
		const { headId } = service.send(
			{
				workId,
				sessionId: session.sessionId,
				expectedHeadId: null,
				parentId: null,
				content: { text: '重做第一章', attachmentIds: [] },
			},
			new AbortController().signal,
		)
		await vi.waitFor(() => {
			expect(events).toContainEqual({ headId, status: 'done' })
		})
		const snapshot = service.get(session.sessionId)
		const assistant = snapshot.entries.find((e) => e.id === headId)
		if (assistant?.kind !== 'message') throw new Error('missing assistant')
		const proposalPart = assistant.parts.find((p) => p.type === 'proposal')
		if (proposalPart?.type !== 'proposal') throw new Error('missing proposal')
		// Verify the parked run recorded partial status.
		const parkedRun = db
			.prepare(`SELECT status FROM agent_run WHERE work_id = ?`)
			.get(workId) as { status: string }
		expect(parkedRun.status).toBe('partial')

		const spy = vi
			.spyOn(ChatStore.prototype, 'session')
			.mockImplementation(() => {
				throw Object.assign(new Error('SQLITE_IOERR: disk I/O error'), {
					code: 'SQLITE_IOERR',
				})
			})
		try {
			await service.resolve(
				{
					workId,
					proposalId: proposalPart.proposal.id,
					decision: { kind: 'approve' },
				},
				new AbortController().signal,
			)
			releaseWatch()
			await vi.waitFor(() => {
				expect(errors).toHaveLength(1)
			})
			expect(errors[0]).toMatchObject({ code: 'SQLITE_IOERR' })
		} finally {
			spy.mockRestore()
		}
	} finally {
		await service.close()
		db.close()
		await rm(directory, { recursive: true, force: true })
	}
})

test('teardown failures in a completed turn route to onError instead of becoming unobserved rejections', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'novelive-chat-teardown-'))
	const db = openProjectDatabase(join(directory, 'project.db'), true)
	new ProjectTasks(db).registerWork({ workId, title: 'Paper Boats' })
	const errors: unknown[] = []
	const sse = (chunks: unknown[]) =>
		new Response(
			`${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('')}data: [DONE]\n\n`,
			{ headers: { 'content-type': 'text/event-stream' } },
		)
	const service = new ChatService({
		database: db,
		workId,
		cacheDir: join(directory, 'cache'),
		mainModel: () => model,
		replay: {
			mode: 'replay',
			fetch: async () =>
				sse([
					{
						choices: [
							{
								index: 0,
								delta: { role: 'assistant', content: 'A reply.' },
								finish_reason: null,
							},
						],
					},
					{ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
				]),
		},
		emit(event) {
			// A failing terminal subscriber is exactly the teardown failure mode:
			// it must not replace the run outcome as an unobserved rejection.
			if (event.payload.status !== 'streaming')
				throw Object.assign(new Error('subscriber exploded'), {
					code: 'SUBSCRIBER_IOERR',
				})
		},
		onError(error) {
			errors.push(error)
		},
	})
	try {
		const { session } = service.create()
		service.send(
			{
				workId,
				sessionId: session.sessionId,
				expectedHeadId: null,
				parentId: null,
				content: { text: 'Say something.', attachmentIds: [] },
			},
			new AbortController().signal,
		)
		await vi.waitFor(() => {
			expect(errors).toHaveLength(1)
		})
		expect(errors[0]).toMatchObject({ code: 'SUBSCRIBER_IOERR' })
		// The run is unregistered and shutdown drains without hanging or
		// throwing: nothing became an unobserved rejection on the run task.
		await service.close()
		// The terminal state was persisted before the subscriber failure.
		const snapshot = service.get(session.sessionId)
		const assistant = snapshot.entries.findLast((e) => e.kind === 'message')
		expect(assistant).toMatchObject({ kind: 'message', role: 'assistant' })
		if (assistant?.kind !== 'message') throw new Error('missing assistant')
		expect(assistant.status).toBeUndefined()
		expect(
			assistant.parts.some((p) => p.type === 'text' && p.text === 'A reply.'),
		).toBe(true)
	} finally {
		db.close()
		await rm(directory, { recursive: true, force: true })
	}
})

test('object-literal config errors persist a readable detail instead of [object Object]', async () => {
	// 配置类错误在后端是对象字面量（throw { code, message }，如 requireConfig）。
	// String(error) 会得到 "[object Object]"——持久化的 detail 必须取
	// error.message，否则「详细信息」折叠区在模型配置失败这一类最该讲清楚
	// 的场景里渲染垃圾（AG-1）。
	const chat = await openFixture({
		mainModel: async () => {
			throw {
				code: 'invalid_config',
				message: 'config file is not valid JSON: /home/x/settings.json',
			}
		},
	})
	const {
		session: { sessionId },
	} = await chat.call('chat.create', { workId })
	const headId = await chat.send(sessionId, 'Test a config failure')
	const terminal = await chat.waitFor(
		(event) => event.headId === headId && event.status !== 'streaming',
	)
	expect(terminal.status).toBe('failed')
	expect(terminal.message.error?.code).toBe('invalid_config')
	expect(terminal.message.error?.detail).toBe(
		'config file is not valid JSON: /home/x/settings.json',
	)
	expect(terminal.message.error?.detail).not.toContain('[object Object]')

	// 重开读回：detail 仍然是可读的原始文本。
	await chat.reopen()
	const snapshot = await chat.call('chat.get', { workId, sessionId })
	const failed = snapshot.entries.at(-1)
	expect(failed?.kind === 'message' && failed.error?.detail).toBe(
		'config file is not valid JSON: /home/x/settings.json',
	)
})

test('localized backend error messages become the creator-facing failure message', async () => {
	// §7.4：error.message 是面向创作者的本地化句子——后端写好的中文文案
	// 直接采用；英文原文只进 detail。
	const chat = await openFixture({
		mainModel: async () => {
			throw {
				code: 'invalid_config',
				message: '主要角色还没有分配模型，请在设置中分配后再试。',
			}
		},
	})
	const {
		session: { sessionId },
	} = await chat.call('chat.create', { workId })
	const headId = await chat.send(sessionId, 'Test a localized failure')
	const terminal = await chat.waitFor(
		(event) => event.headId === headId && event.status !== 'streaming',
	)
	expect(terminal.message.error?.message).toBe(
		'主要角色还没有分配模型，请在设置中分配后再试。',
	)
	// 同一句子即是 detail 的来源又是本地化正文时，不重复存 detail。
	expect(terminal.message.error?.detail).toBeUndefined()
})
