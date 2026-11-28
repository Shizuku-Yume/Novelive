import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { ChatService, registerChat } from '../../packages/creator/src/chat'
import { ChatStore } from '../../packages/creator/src/chat/store'
import {
	type CommandOutput,
	chatMessageEvent,
} from '../../packages/creator/src/contract'
import {
	openProjectDatabase,
	ProjectTasks,
} from '../../packages/creator/src/project/database'
import { createRegistry } from '../../packages/creator/src/registry'
import {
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
	expect(snapshot.entries.at(-1)).toMatchObject({
		id: headId,
		status: 'failed',
		parts,
	})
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
	expect(
		chat.events.every((payload) =>
			chatMessageEvent.check({ type: 'chat.message', payload }),
		),
	).toBe(true)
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
	const chat = await openFixture()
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
	expect(tool.result).toContain('[p0102]')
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
									arguments: JSON.stringify({ query: 'scarlet ribbon' }),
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
				return sse(text('Noted.'))
			},
		},
	})
	const {
		session: { sessionId },
	} = await chat.call('chat.create', { workId })
	const long = `The ribbon is scarlet. ${'padding text. '.repeat(4100)}`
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
	expect(recall.result).toContain('The ribbon is scarlet')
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
})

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
		`The ribbon is scarlet. ${'padding text. '.repeat(4100)}`,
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
