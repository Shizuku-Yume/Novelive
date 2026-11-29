import assert from 'node:assert/strict'
import { rm } from 'node:fs/promises'
import type { Proposal } from '../../../../packages/creator/src/contract'
import {
	bridgeRead,
	createChatFixture,
	image,
	prompts,
	rejectedReason,
	workId,
} from './fixture'

// Synthetic OpenAI-completions SSE generated in-process; never contacts a provider.
//
// The chat cassette replays deterministic streams for every model request the
// m2-chat tests make. The responder dispatches on request content: the
// compaction summarizer has its own system prompt, image turns carry image_url
// parts, proposal resumes arrive as tool results, and the reviewer child runs
// with its own instructions. The fresh sessions in the proposal scenarios send
// byte-identical first turns; strict replay consumes repeated keys in cassette
// order, so the driver must mirror the test file's scenario order exactly.
type WireContent =
	| string
	| null
	| undefined
	| {
			type?: string
			text?: string
			image_url?: { url?: string }
	  }[]

type WireMessage = {
	role: string
	content?: WireContent
	tool_calls?: {
		function?: { name?: string; arguments?: string }
	}[]
	tool_call_id?: string
}

type Chat = Awaited<ReturnType<typeof createChatFixture>>

function flatten(content: WireContent): string {
	if (typeof content === 'string') return content
	return (content ?? [])
		.flatMap((part) => (part.type === 'text' ? [part.text ?? ''] : []))
		.join('')
}

function hasImage(content: WireContent): boolean {
	return (
		Array.isArray(content) && content.some((part) => part.type === 'image_url')
	)
}

function usage() {
	return { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }
}

function sse(events: unknown[]) {
	return new Response(
		`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`,
		{ headers: { 'content-type': 'text/event-stream' } },
	)
}

function textChunks(chunks: string[]) {
	return [
		...chunks.map((text, index) => ({
			choices: [
				{
					index: 0,
					delta: {
						...(index === 0 ? { role: 'assistant' } : {}),
						content: text,
					},
					finish_reason: null,
				},
			],
		})),
		{
			choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
			usage: usage(),
		},
	]
}

function toolCallChunks(id: string, name: string, args: unknown) {
	return [
		{
			choices: [
				{
					index: 0,
					delta: {
						role: 'assistant',
						tool_calls: [
							{
								index: 0,
								id,
								type: 'function',
								function: { name, arguments: JSON.stringify(args) },
							},
						],
					},
					finish_reason: null,
				},
			],
		},
		{
			choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
			usage: usage(),
		},
	]
}

const answers = {
	// The image reply must stream in two chunks: the tests assert a streaming
	// event whose part text is exactly the first chunk.
	image: ['A tiny', ' gray square.'],
	motif: ['The paper boats are the motif.'],
	bridge: ['I will set it at the bridge.'],
	compactMain: ['The bridge stays focused on the paper boats.'],
	summary: ['Keep the paper-boat motif.'],
	reject: ['I will keep the original tense.'],
	approve: ['I will use the present tense.'],
	// Free-text acknowledgement for turns resumed while the card is undecided;
	// the tests only assert the exchange completes, not this wording.
	pending: ['Noted, the proposal is still awaiting your decision.'],
	delegateResult: ['The reviewer found no continuity issues.'],
	lateRejection: ['The creator wants to keep the original tense.'],
	jobReport: ['The redo finished: two paragraphs added.'],
} as const

const proposalArgs = { text: 'Use present tense.', reason: 'Match the scene.' }
const delegateArgs = {
	delegations: [
		{
			role: 'continuity_checker',
			task: 'Check bridge scene continuity.',
		},
	],
}
// Structured submissions of the kernel runs (compaction, sub-agent).
const summaryArgs = {
	goals: ['Keep the paper-boat motif.'],
	decisions: [],
	preferences: [],
	proposals: [],
	referencedIds: [],
	openQuestions: [],
	lastActions: [],
}
const counts = new Map<string, number>()

function dispatch(body: { messages?: WireMessage[] }): {
	events: unknown[]
	kind: string
} {
	const messages = body.messages ?? []
	const system = flatten(
		messages.find((message) => message.role === 'system')?.content,
	)
	// The compaction summarizer is a kernel structured run: its system prompt
	// comes from the chat.compaction asset and it submits through submit_summary.
	if (system.includes('You compress the earlier part'))
		return {
			events: toolCallChunks('call_summary', 'submit_summary', summaryArgs),
			kind: 'summarize',
		}
	// Specialist sub-agents are kernel runs with role prompts from their assets.
	if (system.includes('You are the continuity checker')) {
		const evidence = flatten(
			messages.findLast((message) => message.role === 'tool')?.content,
		)
		if (!evidence)
			return {
				events: toolCallChunks('call_source', 'read_source', {}),
				kind: 'child-read',
			}
		const handle = /^Evidence: (ev:[^\n]+)/.exec(evidence)?.[1]
		assert.ok(handle, 'child read did not carry its evidence handle')
		return {
			events: toolCallChunks('call_findings', 'submit_findings', {
				claims: [
					{
						text: 'The bridge scene is consistent.',
						evidenceIds: [handle],
						confidence: 'high',
					},
				],
				openQuestions: [],
			}),
			kind: 'child',
		}
	}
	assert.ok(
		system.includes('You are Novelive Agent'),
		'unexpected system prompt',
	)
	const tools = messages.filter((message) => message.role === 'tool')
	const lastUser = messages.findLast((message) => message.role === 'user')
	const lastUserText = flatten(lastUser?.content)
	// A forked plan turn right after compaction carries an empty assistant tool
	// history shell in the compacted prefix; it is still a plain bridge turn.
	const bridgeFork = lastUserText === prompts.plan && messages.length <= 3
	// The injected job-result turn is a fresh user turn, but its transcript
	// still carries the resolved proposal's tool results — it must be matched
	// before the tool-result branch swallows it as a proposal resume.
	const jobResultTurn =
		lastUser?.role === 'user' &&
		lastUserText.startsWith('<job-result ') &&
		messages.at(-1) === lastUser
	if (tools.length > 0 && !bridgeFork && !jobResultTurn) {
		const names = messages
			.flatMap((message) =>
				(message.tool_calls ?? []).flatMap((call) =>
					call.function?.name ? [call.function.name] : [],
				),
			)
			.filter((name, index, all) => all.indexOf(name) === index)
		assert.equal(
			names.length,
			1,
			`unexpected tool call mix: ${names.join(', ')}`,
		)
		const name = names[0]
		const lastTool = flatten(tools.at(-1)?.content)
		if (name === 'propose_adaptation_notes') {
			if (lastTool.includes('rejected'))
				return { events: textChunks([...answers.reject]), kind: 'reject' }
			if (lastTool.includes('approved'))
				return { events: textChunks([...answers.approve]), kind: 'approve' }
			// An unresolved proposal resume: the original exchange continued with
			// more user turns while the card awaited the creator, so the tool
			// result still reports the pending decision.
			if (lastTool.includes('awaiting the creator'))
				return { events: textChunks([...answers.pending]), kind: 'pending' }
		}
		if (name === 'spawn_agent') {
			assert.ok(
				lastTool.includes('[continuity_checker]') &&
					lastTool.includes('bridge scene is consistent'),
				'unexpected child tool result',
			)
			return {
				events: textChunks([...answers.delegateResult]),
				kind: 'delegate-result',
			}
		}
		throw new Error(`unexpected tool result for ${name}`)
	}
	if (lastUserText === 'What did the creator decide?')
		return {
			events: textChunks([...answers.lateRejection]),
			kind: 'late-rejection',
		}
	if (lastUserText.startsWith('<job-result ')) {
		assert.ok(
			lastUserText.includes('status="done"'),
			'job-result turn without a done status',
		)
		return { events: textChunks([...answers.jobReport]), kind: 'job-report' }
	}
	if (hasImage(lastUser?.content)) {
		assert.ok(
			lastUserText.includes(prompts.image),
			'image turn without the image prompt',
		)
		return { events: textChunks([...answers.image]), kind: 'image' }
	}
	if (lastUserText.startsWith('Remember this motif: '))
		return { events: textChunks([...answers.motif]), kind: 'motif' }
	if (lastUserText.startsWith('Keep the bridge scene focused.'))
		return { events: textChunks([...answers.compactMain]), kind: 'compact' }
	if (lastUserText === prompts.plan)
		return { events: textChunks([...answers.bridge]), kind: 'bridge' }
	if (lastUserText === prompts.propose) {
		// The tool-call id must be constant across sessions: strict replay keys
		// requests on their exact bytes, and the tests resolve proposals in an
		// order that does not mirror the recording order, so a per-session
		// counter would key identical turns differently. No scenario ever has
		// two proposal calls live in the same transcript.
		return {
			events: toolCallChunks(
				'call_notes',
				'propose_adaptation_notes',
				proposalArgs,
			),
			kind: 'proposal',
		}
	}
	if (lastUserText === prompts.delegate)
		return {
			events: toolCallChunks('call_reviewer', 'spawn_agent', delegateArgs),
			kind: 'delegate',
		}
	throw new Error(
		`unmatched request: ${JSON.stringify({
			lastUserText: lastUserText.slice(0, 120),
			roles: messages.map((message) => message.role),
		})}`,
	)
}

function recordingFetch(): typeof globalThis.fetch {
	return async (input, init) => {
		const request = new Request(input, init)
		const url = new URL(request.url)
		assert.equal(url.origin, 'https://relay.invalid')
		assert.equal(url.pathname, '/v1/chat/completions')
		const body = await request.json()
		try {
			const { events, kind } = dispatch(body)
			counts.set(kind, (counts.get(kind) ?? 0) + 1)
			console.log('DISPATCH', kind)
			return sse(events)
		} catch (error) {
			console.log(
				'DISPATCH-ERROR:',
				error instanceof Error ? error.message : error,
			)
			throw error
		}
	}
}
// Record mode forwards every request to the synthetic responder and appends
// the exchange to the cassette. The tests themselves replay in strict mode.
function replayOptions() {
	return {
		directory: 'tests/fixtures/cassettes/m2-chat',
		mode: 'record' as const,
		delayMs: 12,
		normalizeIds: true,
		fetch: recordingFetch(),
		case: 'm2-chat',
		tags: ['synthetic', 'not-a-provider-recording'],
	}
}

function fixture(overrides?: Parameters<typeof createChatFixture>[0]) {
	return createChatFixture({ replay: replayOptions(), ...overrides })
}

function proposalCard(event: {
	message: { parts: { type: string; proposal?: Proposal }[] }
}) {
	const part = event.message.parts.find((part) => part.type === 'proposal')
	if (!part?.proposal) throw new Error('No proposal replayed')
	return part.proposal
}

async function propose(chat: Chat) {
	const {
		session: { sessionId },
	} = await chat.call('chat.create', { workId })
	const head = await chat.send(sessionId, prompts.propose)
	const event = await chat.done(head)
	return { head, proposal: proposalCard(event), sessionId }
}

async function compactedBranch(
	chat: Chat,
	sessionId: string,
	parent: string | null,
) {
	const first = await chat.send(sessionId, prompts.long, parent)
	await chat.done(first)
	const second = await chat.send(sessionId, prompts.plan, first)
	await chat.done(second)
	const third = await chat.send(sessionId, prompts.compact, second)
	await chat.done(third)
	return { first, second, third }
}

async function scenarioImage() {
	const chat = await fixture()
	try {
		const {
			session: { sessionId },
		} = await chat.call('chat.create', { workId })
		const attachment = await chat.call('chat.attach', {
			workId,
			sessionId,
			name: '../private-name.png',
			mimeType: 'image/png',
			base64: image,
		})
		const original = await chat.send(sessionId, prompts.image, null, [
			attachment.id,
		])
		await chat.done(original)
		// The test reopens, resends the identical turn, and cancels it mid-stream
		// after the first chunk. Cancelling a recording in flight is racy — the
		// partial stream may persist or not — so the author lets the fork stream
		// to completion; the recorded response is identical either way.
		await chat.reopen()
		await chat.done(
			await chat.send(sessionId, prompts.image, null, [attachment.id]),
		)
	} finally {
		await chat.close()
	}
}

async function scenarioSummary() {
	const chat = await fixture()
	try {
		const {
			session: { sessionId },
		} = await chat.call('chat.create', { workId })
		await compactedBranch(chat, sessionId, null)
		await chat.reopen()
		// The forked plan turn after compaction has no parent.
		await chat.done(await chat.send(sessionId, prompts.plan))
	} finally {
		await chat.close()
	}
}

async function scenarioCatalogWindow() {
	const chat = await fixture({
		// Same connection the test passes (`{ ...model, model: 'gemini-3.8-flash',
		// contextWindow: null }`); the fixture spreads its own overrides after
		// this one, so `maxOutputTokens` still comes from the shared fixture
		// exactly as it does for the test.
		mainModel: () => ({
			baseUrl: 'https://relay.invalid/v1',
			apiKey: 'offline-placeholder',
			format: 'openai-completions',
			model: 'gemini-3.8-flash',
			contextWindow: null,
			compat: 'auto',
		}),
	})
	try {
		const {
			session: { sessionId },
		} = await chat.call('chat.create', { workId })
		const long = `Remember this motif: ${'paper boats. '.repeat(4100)}`
		const first = await chat.send(sessionId, long)
		await chat.done(first)
		const second = await chat.send(sessionId, prompts.plan, first)
		await chat.done(second)
		const third = await chat.send(sessionId, prompts.compact, second)
		await chat.done(third)
	} finally {
		await chat.close()
	}
}

async function scenarioProposals() {
	const chat = await fixture()
	try {
		const rejected = await propose(chat)
		const sibling = await chat.send(rejected.sessionId, prompts.plan)
		await chat.done(sibling)
		await chat.reopen()
		// The stale approve attempt never reaches the model.
		chat.work.revision = 'manually-changed'
		await chat.call('proposal.resolve', {
			workId,
			proposalId: rejected.proposal.id,
			decision: { kind: 'approve' },
		})
		const fromRejection = chat.events.length
		await chat.call('proposal.resolve', {
			workId,
			proposalId: rejected.proposal.id,
			decision: { kind: 'reject', reason: rejectedReason },
		})
		await chat.done(rejected.head, fromRejection)
		const approved = await propose(chat)
		const fromApproval = chat.events.length
		for (let i = 0; i < 2; i++) {
			await chat.call('proposal.resolve', {
				workId,
				proposalId: approved.proposal.id,
				decision: { kind: 'approve' },
			})
		}
		await chat.done(approved.head, fromApproval)
		await chat.reopen()
	} finally {
		await chat.close()
	}
}

async function scenarioLateRejection() {
	const chat = await fixture()
	try {
		const {
			session: { sessionId },
		} = await chat.call('chat.create', { workId })
		const proposalHead = await chat.send(sessionId, prompts.propose)
		const card = proposalCard(await chat.done(proposalHead))
		const { third } = await compactedBranch(chat, sessionId, proposalHead)
		await chat.reopen()
		await chat.call('proposal.resolve', {
			workId,
			proposalId: card.id,
			decision: { kind: 'reject', reason: rejectedReason },
		})
		const next = await chat.send(
			sessionId,
			'What did the creator decide?',
			third,
		)
		await chat.done(next)
	} finally {
		await chat.close()
	}
}

async function scenarioDelegate() {
	const chat = await fixture({ readTools: [bridgeRead] })
	try {
		const {
			session: { sessionId },
		} = await chat.call('chat.create', { workId })
		await chat.done(await chat.send(sessionId, prompts.delegate))
	} finally {
		await chat.close()
	}
}

async function scenarioJobWriteback() {
	// Mirror the test: the approval starts a workflow whose watcher settles at
	// once; the injected <job-result> turn then runs the controller once more.
	const chat = await createChatFixture({
		replay: replayOptions(),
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
	try {
		const {
			session: { sessionId },
		} = await chat.call('chat.create', { workId })
		const head = await chat.send(sessionId, prompts.propose)
		const event = await chat.done(head)
		const card = proposalCard(event)
		await chat.call('proposal.resolve', {
			workId,
			proposalId: card.id,
			decision: { kind: 'approve' },
		})
		// The approval resumes the session once with the outcome, then the
		// watcher settles and the injected job-result turn runs the controller
		// again; the author waits for that second turn to finish, as the test does.
		await chat.waitFor(
			(event) =>
				event.sessionId === sessionId &&
				event.headId !== head &&
				event.status !== 'streaming',
		)
		await chat.reopen()
	} finally {
		await chat.close()
	}
}

async function scenarioInFlightApproval() {
	// Mirror the test: the gated apply lets close() win the race, so the
	// approval never resumes the session and no further model request happens.
	const started = Promise.withResolvers<void>()
	const release = Promise.withResolvers<void>()
	const chat = await createChatFixture(
		{ replay: replayOptions() },
		async () => {
			started.resolve()
			await release.promise
		},
	)
	try {
		const {
			session: { sessionId },
		} = await chat.call('chat.create', { workId })
		const card = proposalCard(
			await chat.done(await chat.send(sessionId, prompts.propose)),
		)
		const approving = chat.call('proposal.resolve', {
			workId,
			proposalId: card.id,
			decision: { kind: 'approve' },
		})
		await started.promise
		const reopening = chat.reopen()
		release.resolve()
		await Promise.all([approving, reopening])
	} finally {
		await chat.close()
	}
}
await rm('tests/fixtures/cassettes/m2-chat/cassette.jsonl', { force: true })
// Scenario order mirrors tests/unit/m2-chat.test.ts so repeated identical keys
// are consumed in the order they were recorded.
console.log('scenario: image')
await scenarioImage()
console.log('ok: image')
console.log('scenario: summary')
await scenarioSummary()
console.log('ok: summary')
console.log('scenario: catalog')
await scenarioCatalogWindow()
console.log('ok: catalog')
await scenarioProposals()
await scenarioLateRejection()
await scenarioDelegate()
await scenarioJobWriteback()
await scenarioInFlightApproval()
console.log(
	`Recorded m2-chat cassette: ${JSON.stringify(Object.fromEntries([...counts.entries()].sort()))}`,
)
