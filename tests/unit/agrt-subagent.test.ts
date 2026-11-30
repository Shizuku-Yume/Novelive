import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import { obj, str } from '@earendil-works/pi-schema'
import { afterEach, expect, test } from 'vitest'
import { evidencePage } from '../../packages/creator/src/chat/evidence-page'
import {
	renderFindings,
	runSubagent,
	type SubagentDispatch,
	spawnTool,
} from '../../packages/creator/src/chat/subagent'
import { openProjectDatabase } from '../../packages/creator/src/project/database'

/*
 * 子 Agent（spec §4.7）：investigator / continuity_checker / bible_auditor
 * 经 agent 内核运行，finish 提交结构化 Findings；主控只拿 Findings，
 * 拿不到子 Agent 原始对话。这些测试用合成的 openai-completions SSE
 * 响应驱动真实内核——不接触网络，也不走 cassette。
 */

const connection = {
	baseUrl: 'https://relay.invalid/v1',
	apiKey: 'offline-placeholder',
	format: 'openai-completions',
	model: 'devin-swe-2-1',
	contextWindow: 4096,
	compat: 'auto',
} as const

function usage() {
	return { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }
}

function sse(events: unknown[]) {
	return new Response(
		`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`,
		{ headers: { 'content-type': 'text/event-stream' } },
	)
}

function textChunks(text: string) {
	return [
		{
			choices: [
				{
					index: 0,
					delta: { role: 'assistant', content: text },
					finish_reason: null,
				},
			],
		},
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

const evidenceHandle =
	'ev:source/w1/ch0002/p0102/p0102@0123456789abcdef01234567:0-13'
const unreadHandle =
	'ev:source/w1/ch0002/p0103/p0103@0123456789abcdef01234567:0-13'
const noClaims = {
	claims: [],
	openQuestions: ['What else should we investigate?'],
}
const findingsArgs = {
	claims: [
		{
			text: '第二章称呼前后一致，均作「芸娘」。',
			evidenceIds: [evidenceHandle],
			confidence: 'high',
		},
	],
	openQuestions: [],
}

type WireMessage = {
	role: string
	content?: unknown
	tool_calls?: { function?: { name?: string; arguments?: string } }[]
}

test('continuity specialist does not receive or execute unrelated tools', async () => {
	let executed = false
	const unrelated: AgentTool = {
		...readEchoTool(),
		name: 'read_trace',
		async execute() {
			executed = true
			return { content: [{ type: 'text', text: 'PRIVATE TRACE' }], details: {} }
		},
	}
	let advertised: string[] = []
	let requestCount = 0
	await runSubagent(connection, [unrelated, readEchoTool()], dispatch, {
		workId: 'w1',
		language: 'zh-CN',
		fetch: async (input, init) => {
			const body = (await new Request(input, init).json()) as {
				tools: { function: { name: string } }[]
			}
			if (requestCount++ === 0) {
				advertised = body.tools.map((tool) => tool.function.name)
				return sse(toolCallChunks('call_trace', 'read_trace', { ids: 'p0102' }))
			}
			return sse(toolCallChunks('call_finish', 'submit_findings', noClaims))
		},
	})
	expect(advertised).toEqual(['read_source', 'submit_findings'])
	expect(executed).toBe(false)
})

function flatten(content: unknown): string {
	if (typeof content === 'string') return content
	if (!Array.isArray(content)) return ''
	return (content as { type?: string; text?: string }[])
		.flatMap((part) => (part.type === 'text' ? [part.text ?? ''] : []))
		.join('')
}

/** Scripted responder: each entry answers the next matching request. */
function scriptedFetch(
	script: {
		match: (body: { messages?: WireMessage[] }) => boolean
		respond: (body: { messages?: WireMessage[] }) => unknown[]
		kind: string
	}[],
	calls: { kind: string; body: { messages?: WireMessage[] } }[],
): typeof globalThis.fetch {
	return async (input, init) => {
		const request = new Request(input, init)
		const body = (await request.json()) as { messages?: WireMessage[] }
		const index = script.findIndex((step) => step.match(body))
		if (index === -1) {
			const system = flatten(
				(body.messages ?? []).find((message) => message.role === 'system')
					?.content,
			)
			throw new Error(
				`unmatched request: system starts ${JSON.stringify(system.slice(0, 80))}`,
			)
		}
		const [step] = script.splice(index, 1)
		calls.push({ kind: step.kind, body })
		return sse(step.respond(body))
	}
}

const isSubagentRequest = (body: { messages?: WireMessage[] }) => {
	const system = flatten(
		(body.messages ?? []).find((message) => message.role === 'system')?.content,
	)
	return system.includes('continuity checker')
}

function readEchoTool(): AgentTool {
	const parameters = obj({ ids: str() })
	const tool: AgentTool<typeof parameters> = {
		name: 'read_source',
		label: 'read_source',
		description: 'Read source paragraphs.',
		parameters,
		async execute(_id, { ids }) {
			return {
				content: [
					{
						type: 'text' as const,
						text: `Evidence: ${evidenceHandle}\n\nparagraphs for ${ids}: 原文……`,
					},
				],
				details: { evidenceId: evidenceHandle },
			}
		},
	}
	return tool
}

let directory: string | undefined
afterEach(async () => {
	if (directory) await rm(directory, { recursive: true, force: true })
	directory = undefined
})

async function openDb() {
	directory = await mkdtemp(join(tmpdir(), 'novelive-subagent-'))
	return openProjectDatabase(join(directory, 'project.db'), true)
}

const dispatch: SubagentDispatch = {
	role: 'continuity_checker',
	task: '核对第二章称呼是否一致',
	scopeIds: ['ch0002'],
	knownFacts: ['第一章称主角之妻为「芸」'],
}

test('sub-agent submits structured findings through the kernel finish tool', async () => {
	const db = await openDb()
	try {
		const calls: { kind: string; body: { messages?: WireMessage[] } }[] = []
		// First turn: the specialist reads evidence through the shared tool;
		// second turn: it submits findings through submit_findings.
		const script = [
			{
				kind: 'read',
				match: (body: { messages?: WireMessage[] }) =>
					isSubagentRequest(body) &&
					!(body.messages ?? []).some((message) => message.role === 'tool'),
				respond: () => [
					{
						choices: [
							{
								index: 0,
								delta: {
									role: 'assistant',
									tool_calls: [
										{
											index: 0,
											id: 'call_read',
											type: 'function',
											function: {
												name: 'read_source',
												arguments: JSON.stringify({ ids: 'p0102' }),
											},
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
				],
			},
			{
				kind: 'finish',
				match: (body: { messages?: WireMessage[] }) =>
					isSubagentRequest(body) &&
					(body.messages ?? []).some((message) => message.role === 'tool'),
				respond: () =>
					toolCallChunks('call_finish', 'submit_findings', findingsArgs),
			},
		]
		const outcome = await runSubagent(connection, [readEchoTool()], dispatch, {
			workId: 'w1',
			language: 'zh-CN',
			fetch: scriptedFetch(script, calls),
			db,
		})
		expect(outcome.status).toBe('done')
		expect(outcome.findings.claims).toHaveLength(1)
		expect(outcome.findings.claims[0]).toMatchObject({
			confidence: 'high',
			evidenceIds: [evidenceHandle],
		})
		expect(calls.map((call) => call.kind)).toEqual(['read', 'finish'])
		// The brief reaches the specialist as structured context: goal, scope, known facts.
		const firstUser = (calls[0].body.messages ?? []).find(
			(message) => message.role === 'user',
		)
		const brief = flatten(firstUser?.content)
		expect(brief).toContain('核对第二章称呼是否一致')
		expect(brief).toContain('ch0002')
		expect(brief).toContain('「芸」')
		// The run lands in the journal with the specialist prompt identity.
		const row = db
			.prepare(
				"SELECT prompt_id, status, role FROM agent_run WHERE stage = 'chat' ORDER BY rowid DESC LIMIT 1",
			)
			.get() as { prompt_id: string; status: string } | undefined
		expect(row).toMatchObject({
			prompt_id: 'chat.continuity-checker',
			status: 'ok',
		})
		const resultEvent = db
			.prepare(
				"SELECT payload_json FROM agent_event WHERE kind = 'tool_result' ORDER BY seq LIMIT 1",
			)
			.get() as { payload_json: string }
		expect(JSON.parse(resultEvent.payload_json)).toMatchObject({
			evidenceId: evidenceHandle,
		})
	} finally {
		db.close()
	}
})

test('specialist keeps only claims whose every citation was read on this run', async () => {
	const bareId = {
		text: 'Bare paragraph ID',
		evidenceIds: ['p0102'],
		confidence: 'high',
	}
	const noCitation = {
		text: 'No evidence',
		evidenceIds: [],
		confidence: 'medium',
	}
	const mixed = {
		text: 'One valid and one unread citation',
		evidenceIds: [evidenceHandle, unreadHandle],
		confidence: 'low',
	}
	let turns = 0
	const result = await runSubagent(
		connection,
		[readEchoTool()],
		{
			...dispatch,
			knownFacts: [`A different context mentions ${unreadHandle}`],
		},
		{
			workId: 'w1',
			language: 'zh-CN',
			fetch: async (input, init) => {
				switch (turns++) {
					case 0:
						return sse(
							toolCallChunks('call_read', 'read_source', { ids: 'p0102' }),
						)
					case 1:
						return sse(
							toolCallChunks('call_finish', 'submit_findings', {
								claims: [...findingsArgs.claims, bareId, noCitation, mixed],
								openQuestions: [],
							}),
						)
					default: {
						const body = (await new Request(input, init).json()) as {
							messages: WireMessage[]
						}
						const feedback = flatten(
							body.messages.findLast(({ role }) => role === 'tool')?.content,
						)
						expect(feedback).toContain('/claims/1')
						expect(feedback).toContain('/claims/2')
						expect(feedback).toContain('/claims/3')
						return sse(
							toolCallChunks('call_repair', 'submit_findings', {
								claims: [],
								openQuestions: [],
							}),
						)
					}
				}
			},
		},
	)
	expect(result).toEqual({ status: 'done', findings: findingsArgs })
	expect(turns).toBe(3)
})

test('a read page omitted from the model context cannot support a claim', async () => {
	const read = readEchoTool()
	let calls = 0
	const result = await runSubagent(
		connection,
		[
			{
				...read,
				async execute(...args) {
					const result = await read.execute(...args)
					const page = result.content[0]
					if (page.type === 'text')
						// Varied CJK filler: BPE cannot compress it the way a repeated
						// ASCII run is, so its measured cost stays proportional to its
						// length and the page exceeds the window-derived allowance.
						page.text += Array.from({ length: 10_000 }, (_, i) =>
							String.fromCharCode(0x4e00 + ((i * 131) % 2000)),
						).join('')
					return result
				},
			},
		],
		dispatch,
		{
			workId: 'w1',
			language: 'zh-CN',
			fetch: async (input, init) => {
				if (calls++ === 0)
					return sse(
						toolCallChunks('call_read', 'read_source', { ids: 'p0102' }),
					)
				const body = (await new Request(input, init).json()) as {
					messages: WireMessage[]
				}
				const feedback = flatten(
					body.messages.findLast(({ role }) => role === 'tool')?.content,
				)
				if (calls === 2) {
					expect(feedback).not.toContain(evidenceHandle)
					return sse(
						toolCallChunks('call_finish', 'submit_findings', findingsArgs),
					)
				}
				expect(feedback).toContain('/claims/0/evidenceIds')
				return sse(toolCallChunks('call_repair', 'submit_findings', noClaims))
			},
		},
	)
	expect(result.findings).toEqual(noClaims)
	expect(calls).toBe(3)
})

test('specialist revalidates every cached citation against the original run', async () => {
	using db = await openDb()
	let calls = 0
	const options = {
		workId: 'w1',
		language: 'zh-CN',
		db,
		fetch: async () =>
			calls++ % 2 === 0
				? sse(toolCallChunks('call_read', 'read_source', { ids: 'p0102' }))
				: sse(toolCallChunks('call_finish', 'submit_findings', findingsArgs)),
	}
	const tools = [readEchoTool()]
	const first = await runSubagent(connection, tools, dispatch, options)
	expect(first).toEqual({ findings: findingsArgs, status: 'done' })
	expect(await runSubagent(connection, tools, dispatch, options)).toEqual(first)
	expect(calls).toBe(2)
	db.prepare(
		'UPDATE agent_run SET result_json = ? WHERE result_json IS NOT NULL',
	).run(
		JSON.stringify({
			...findingsArgs,
			claims: [
				...findingsArgs.claims,
				{ ...findingsArgs.claims[0], evidenceIds: [unreadHandle] },
			],
		}),
	)
	expect(await runSubagent(connection, tools, dispatch, options)).toEqual(first)
	expect(calls).toBe(4)
})

test('runSubagent yields partial status when the specialist never submits', async () => {
	const db = await openDb()
	try {
		const calls: { kind: string; body: { messages?: WireMessage[] } }[] = []
		// The specialist answers prose forever; the kernel's forced finish phase
		// still cannot make it submit within the bounded forced turns.
		const script = Array.from({ length: 24 }, () => ({
			kind: 'prose',
			match: (body: { messages?: WireMessage[] }) => isSubagentRequest(body),
			respond: () => textChunks('让我再想想……'),
		}))
		const outcome = await runSubagent(connection, [], dispatch, {
			workId: 'w1',
			language: 'zh-CN',
			fetch: scriptedFetch(script, calls),
			db,
		})
		expect(outcome.status).toBe('partial')
		expect(outcome.reason).toBeTruthy()
		expect(outcome.findings.claims).toHaveLength(0)
		// The 15-turn budget bounded the run: far fewer than the scripted 24 replies.
		expect(calls.length).toBeLessThanOrEqual(18)
	} finally {
		db.close()
	}
})

test('spawn_tool dispatches several specialists in parallel and returns only findings', async () => {
	const events: SubagentDispatch[] = []
	const roles = ['investigator', 'continuity_checker'] as const
	const gates = new Map<string, () => void>()
	const waiting = new Map<string, Promise<void>>()
	const started = new Map<string, () => void>()
	const bothStarted = Promise.all(
		roles.map((role) => {
			const { promise, resolve } = Promise.withResolvers<void>()
			started.set(role, resolve)
			return promise
		}),
	)
	for (const role of roles) {
		const { promise, resolve } = Promise.withResolvers<void>()
		waiting.set(role, promise)
		gates.set(role, resolve)
	}
	const tool = spawnTool(
		['investigator', 'continuity_checker'],
		async (_id, dispatch) => {
			events.push(dispatch)
			started.get(dispatch.role)?.()
			// Both delegations park on their gate: if they ran in series the first
			// would never finish before the second started, and the test would hang.
			await waiting.get(dispatch.role)
			return {
				findings: {
					claims: [
						{
							text: `${dispatch.role} 的发现`,
							evidenceIds: ['p0001'],
							confidence: 'medium',
						},
					],
					openQuestions:
						dispatch.role === 'investigator' ? ['还有待核实的细节'] : [],
				},
				status: 'done' as const,
			}
		},
	)
	expect(tool).toHaveLength(1)
	const spawn = tool[0]
	const executing = spawn.execute('call_spawn', {
		delegations: [
			{ role: 'investigator', task: '调查桥段位置' },
			{ role: 'continuity_checker', task: '核对时间线', scopeIds: ['ch0002'] },
		],
	} as never)
	// Both delegations must start before either is released: if the batch ran
	// in series, the first would park on its gate forever and this barrier
	// would never complete — parallelism is what lets the test finish at all.
	await bothStarted
	expect(events.map((dispatch) => dispatch.role).sort()).toEqual([
		'continuity_checker',
		'investigator',
	])
	gates.get('investigator')?.()
	gates.get('continuity_checker')?.()
	const result = await executing
	const text = result.content
		.flatMap((part) => (part.type === 'text' ? [part.text] : []))
		.join('\n')
	expect(text).toContain('[investigator] 调查桥段位置')
	expect(text).toContain('[continuity_checker] 核对时间线')
	expect(text).toContain('(medium) investigator 的发现 [p0001]')
	expect(text).toContain('Open questions:\n- 还有待核实的细节')
})

test('spawn_tool keeps one specialist failure from discarding the others', async () => {
	const tool = spawnTool(
		['investigator', 'bible_auditor'],
		async (_id, dispatch) => {
			if (dispatch.role === 'investigator') throw new Error('子任务未返回结果')
			return {
				findings: {
					claims: [
						{
							text: '条目与原文一致',
							evidenceIds: ['p0002'],
							confidence: 'high',
						},
					],
					openQuestions: [],
				},
				status: 'done' as const,
			}
		},
	)
	const result = await tool[0].execute('call_spawn', {
		delegations: [
			{ role: 'investigator', task: '会失败的任务' },
			{ role: 'bible_auditor', task: '审计条目' },
		],
	} as never)
	const text = result.content
		.flatMap((part) => (part.type === 'text' ? [part.text] : []))
		.join('\n')
	expect(text).toContain(
		'[investigator] 会失败的任务\nDelegation failed: 子任务未返回结果',
	)
	expect(text).toContain('(high) 条目与原文一致 [p0002]')
})

test('spawn_tool limits the role enum to configured specialists', async () => {
	expect(
		spawnTool([], async () => ({
			findings: { claims: [], openQuestions: [] },
			status: 'done',
		})),
	).toHaveLength(0)
	const [tool] = spawnTool(['bible_auditor'], async () => ({
		findings: { claims: [], openQuestions: [] },
		status: 'done',
	}))
	const schema = JSON.stringify(tool.parameters)
	expect(schema).toContain('bible_auditor')
	expect(schema).not.toContain('investigator')
	expect(schema).not.toContain('continuity_checker')
})

test('renderFindings renders claims with confidence, evidence and open questions', () => {
	const text = renderFindings({
		claims: [
			{ text: '结论一', evidenceIds: ['p1', 'p2'], confidence: 'high' },
			{ text: '无证据结论', evidenceIds: [], confidence: 'low' },
		],
		openQuestions: ['问题一'],
	})
	expect(text).toBe(
		'- (high) 结论一 [p1, p2]\n- (low) 无证据结论 [no evidence]\nOpen questions:\n- 问题一',
	)
	expect(renderFindings({ claims: [], openQuestions: [] })).toBe(
		'(no findings)',
	)
})

test('an identical brief is reused from the journal without a second model call', async () => {
	const db = await openDb()
	try {
		// One scripted finish is enough for exactly one investigation: if the
		// second dispatch ran the model again, the script would be exhausted and
		// the fetch would throw — so zero remaining entries plus one consumed
		// finish proves the journal served the repeat.
		const script = [
			{
				kind: 'finish',
				match: (body: { messages?: WireMessage[] }) => isSubagentRequest(body),
				respond: () =>
					toolCallChunks('call_finish', 'submit_findings', noClaims),
			},
		]
		const calls: { kind: string; body: { messages?: WireMessage[] } }[] = []
		const options = {
			workId: 'w1',
			language: 'zh-CN',
			fetch: scriptedFetch(script, calls),
			db,
		}
		const first = await runSubagent(connection, [], dispatch, options)
		expect(first.status).toBe('done')
		expect(calls).toHaveLength(1)
		const second = await runSubagent(connection, [], dispatch, options)
		expect(second).toEqual(first)
		expect(calls).toHaveLength(1)
		// A reworded brief is a different logical unit and re-investigates.
		script.push({
			kind: 'finish',
			match: (body: { messages?: WireMessage[] }) => isSubagentRequest(body),
			respond: () => toolCallChunks('call_finish', 'submit_findings', noClaims),
		})
		const reworded = await runSubagent(
			connection,
			[],
			{ ...dispatch, task: `${dispatch.task}（复查）` },
			options,
		)
		expect(reworded.status).toBe('done')
		expect(calls).toHaveLength(2)
	} finally {
		db.close()
	}
})

function mutableSourceTool(read: () => string): AgentTool {
	const parameters = obj({ ids: str() })
	const tool: AgentTool<typeof parameters> = {
		name: 'read_source',
		label: 'read_source',
		description: 'Read source paragraphs.',
		parameters,
		async execute(_id, { ids }) {
			return evidencePage('source', ['w1', 'ch0002', ids], read())
		},
	}
	return tool
}

/** Script one investigation: read the source once, then submit findings. */
function scriptInvestigation(
	script: Parameters<typeof scriptedFetch>[0],
): void {
	const hasToolResult = (body: { messages?: WireMessage[] }) =>
		(body.messages ?? []).some((message) => message.role === 'tool')
	script.push(
		{
			kind: 'read',
			match: (body) => isSubagentRequest(body) && !hasToolResult(body),
			respond: () =>
				toolCallChunks('call_read', 'read_source', { ids: 'p0102' }),
		},
		{
			kind: 'finish',
			match: (body) => isSubagentRequest(body) && hasToolResult(body),
			respond: (body) => {
				const page = flatten(
					body.messages?.findLast(({ role }) => role === 'tool')?.content,
				)
				const evidenceId = /^Evidence: (ev:[^\n]+)/.exec(page)?.[1]
				expect(evidenceId).toBeDefined()
				return toolCallChunks('call_finish', 'submit_findings', {
					...findingsArgs,
					claims: [{ ...findingsArgs.claims[0], evidenceIds: [evidenceId] }],
				})
			},
		},
	)
}

test('an identical brief re-investigates once a source it read has changed', async () => {
	const db = await openDb()
	try {
		let source = '第二章称「芸娘」。'
		const tools = [mutableSourceTool(() => source)]
		const script: Parameters<typeof scriptedFetch>[0] = []
		const calls: { kind: string; body: { messages?: WireMessage[] } }[] = []
		const options = {
			workId: 'w1',
			language: 'zh-CN',
			fetch: scriptedFetch(script, calls),
			db,
		}
		scriptInvestigation(script)
		await runSubagent(connection, tools, dispatch, options)
		expect(calls.map(({ kind }) => kind)).toEqual(['read', 'finish'])

		// Same brief over the same project state: served from the journal.
		await runSubagent(connection, tools, dispatch, options)
		expect(calls).toHaveLength(2)

		// The author edits the chapter the specialist read: the same brief must
		// investigate again instead of returning findings about the old text.
		source = '第二章改称「阿芸」。'
		scriptInvestigation(script)
		await runSubagent(connection, tools, dispatch, options)
		expect(calls.map(({ kind }) => kind)).toEqual([
			'read',
			'finish',
			'read',
			'finish',
		])

		// The fresh findings match the new state and are reusable again.
		await runSubagent(connection, tools, dispatch, options)
		expect(calls).toHaveLength(4)
	} finally {
		db.close()
	}
})

test('a journaled run without recorded read digests is not reused', async () => {
	const db = await openDb()
	try {
		const tools = [mutableSourceTool(() => '第二章称「芸娘」。')]
		const script: Parameters<typeof scriptedFetch>[0] = []
		const calls: { kind: string; body: { messages?: WireMessage[] } }[] = []
		const options = {
			workId: 'w1',
			language: 'zh-CN',
			fetch: scriptedFetch(script, calls),
			db,
		}
		scriptInvestigation(script)
		await runSubagent(connection, tools, dispatch, options)
		// Runs journaled before reads were fingerprinted cannot prove what they
		// saw: strip the fingerprint to simulate one.
		db.exec(
			`UPDATE agent_event SET payload_json = json_remove(payload_json, '$.read')
			 WHERE kind = 'tool_result'`,
		)
		scriptInvestigation(script)
		await runSubagent(connection, tools, dispatch, options)
		expect(calls).toHaveLength(4)
	} finally {
		db.close()
	}
})
