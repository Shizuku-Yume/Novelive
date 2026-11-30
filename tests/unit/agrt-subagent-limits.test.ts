import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import {
	createProviderLimiter,
	pool,
} from '../../packages/creator/src/agent/pool'
import { ChatService } from '../../packages/creator/src/chat/index'
import {
	type SubagentDispatch,
	spawnTool,
} from '../../packages/creator/src/chat/subagent'
import { openProjectDatabase } from '../../packages/creator/src/project/database'
import {
	createTaskBudget,
	TaskBudgetError,
} from '../../packages/creator/src/usage/task-budget'

/*
 * P0-3 故障注入与回归测试：
 * - spawn_agent 单批/父 run 扇出上限与未启动原因
 * - 单任务超时不吞掉同批其他专家结果
 * - 取消时排队中的任务不出网
 * - 跨入口共享限流与优先级（chat interactive vs production background）
 * - 父任务与所有子调用共享任务级预算（请求/token/图片/费用；未知价格仍限资源单位）
 */

const connection = {
	baseUrl: 'https://relay.invalid/v1',
	apiKey: 'offline-placeholder',
	format: 'openai-completions',
	model: 'devin-swe-2-1',
	contextWindow: 4096,
	compat: 'auto',
} as const

function sseResponse(events: unknown[]) {
	return new Response(
		`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`,
		{ headers: { 'content-type': 'text/event-stream' } },
	)
}

function toolCallEvents(id: string, name: string, args: unknown, total = 120) {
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
			usage: {
				prompt_tokens: Math.max(1, total - 20),
				completion_tokens: 20,
				total_tokens: total,
			},
		},
	]
}

function textEvents(text: string, total = 100) {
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
			usage: {
				prompt_tokens: Math.max(1, total - 20),
				completion_tokens: 20,
				total_tokens: total,
			},
		},
	]
}

let tempDir: string | undefined
afterEach(async () => {
	if (tempDir) await rm(tempDir, { recursive: true, force: true })
	tempDir = undefined
})

test('spawnTool schema advertises maxItems and enforces per-batch and per-run fan-out caps', async () => {
	const started: string[] = []
	const runCounter = { started: 0 }
	const [tool] = spawnTool(
		['investigator', 'continuity_checker', 'bible_auditor'],
		async (_id, dispatch) => {
			started.push(dispatch.task)
			return {
				findings: {
					claims: [
						{
							text: `完成 ${dispatch.task}`,
							evidenceIds: ['p0001'],
							confidence: 'high',
						},
					],
					openQuestions: [],
				},
				status: 'done',
			}
		},
		{
			limits: { maxPerBatch: 3, maxPerRun: 4, maxConcurrency: 3 },
			runCounter,
		},
	)
	const schema = JSON.stringify(tool.parameters)
	expect(schema).toContain('"maxItems":3')

	// First batch: 5 delegations, only first 3 start; 4th & 5th are not_started.
	const batch1 = await tool.execute('call_fanout_1', {
		delegations: Array.from({ length: 5 }, (_, i) => ({
			role: 'investigator' as const,
			task: `批次1任务${i + 1}`,
		})),
	} as never)
	const text1 = batch1.content
		.flatMap((part) => (part.type === 'text' ? [part.text] : []))
		.join('\n')
	expect(started).toEqual(['批次1任务1', '批次1任务2', '批次1任务3'])
	expect(text1).toContain('Delegation not started: batch limit exceeded')

	// Second batch in the same parent run: only 1 slot remains out of maxPerRun=4.
	const batch2 = await tool.execute('call_fanout_2', {
		delegations: [
			{ role: 'continuity_checker' as const, task: '批次2任务1' },
			{ role: 'bible_auditor' as const, task: '批次2任务2' },
		],
	} as never)
	const text2 = batch2.content
		.flatMap((part) => (part.type === 'text' ? [part.text] : []))
		.join('\n')
	expect(started).toEqual([
		'批次1任务1',
		'批次1任务2',
		'批次1任务3',
		'批次2任务1',
	])
	expect(text2).toContain('完成 批次2任务1')
	expect(text2).toContain(
		'Delegation not started: parent run subagent limit exceeded',
	)
})

test('one slow specialist timing out does not swallow sibling results', async () => {
	let slowSignalAborted = false
	const [tool] = spawnTool(
		['investigator', 'continuity_checker', 'bible_auditor'],
		async (_id, dispatch, _index, signal) => {
			if (dispatch.role === 'continuity_checker') {
				signal.addEventListener('abort', () => {
					slowSignalAborted = true
				})
				// Simulate a hung specialist that never resolves on its own.
				return await new Promise<never>(() => {})
			}
			return {
				findings: {
					claims: [
						{
							text: `${dispatch.role} 正常结论`,
							evidenceIds: ['p0009'],
							confidence: 'high',
						},
					],
					openQuestions: [],
				},
				status: 'done',
			}
		},
		{
			limits: { maxPerBatch: 3, maxConcurrency: 3, timeoutMs: 40 },
		},
	)
	const result = await tool.execute('call_timeout', {
		delegations: [
			{ role: 'investigator', task: '快专家一' },
			{ role: 'continuity_checker', task: '卡死的慢专家' },
			{ role: 'bible_auditor', task: '快专家二' },
		],
	} as never)
	const text = result.content
		.flatMap((part) => (part.type === 'text' ? [part.text] : []))
		.join('\n')
	expect(slowSignalAborted).toBe(true)
	expect(text).toContain('investigator 正常结论')
	expect(text).toContain('bible_auditor 正常结论')
	expect(text).toContain('[continuity_checker] 卡死的慢专家 (timed out)')
	expect(text).toContain('Delegation timed out: exceeded 40ms timeout')
})

test('cancelling parent run aborts queued subagents without starting or hitting network', async () => {
	const started: string[] = []
	const firstStarted = Promise.withResolvers<void>()
	const firstGate = Promise.withResolvers<void>()
	const parentController = new AbortController()

	const [tool] = spawnTool(
		['investigator'],
		async (_id, dispatch, _index, signal) => {
			started.push(dispatch.task)
			if (dispatch.task === '任务1') {
				firstStarted.resolve()
				await new Promise<void>((resolve, reject) => {
					signal.addEventListener('abort', () => reject(signal.reason), {
						once: true,
					})
					firstGate.promise.then(resolve)
				})
			}
			return {
				findings: { claims: [], openQuestions: [] },
				status: 'done',
			}
		},
		{
			limits: { maxPerBatch: 4, maxConcurrency: 1 },
			signal: parentController.signal,
		},
	)

	const running = tool.execute('call_cancel', {
		delegations: [
			{ role: 'investigator', task: '任务1' },
			{ role: 'investigator', task: '任务2' },
			{ role: 'investigator', task: '任务3' },
		],
	} as never)

	await firstStarted.promise
	parentController.abort(new Error('user cancelled'))
	const result = await running
	const text = result.content
		.flatMap((part) => (part.type === 'text' ? [part.text] : []))
		.join('\n')

	// Only 任务1 ever started; 任务2 and 任务3 were cancelled in the queue without running.
	expect(started).toEqual(['任务1'])
	expect(text).toContain('[investigator] 任务1 (cancelled)')
	expect(text).toContain(
		'[investigator] 任务2 (not started)\nDelegation not started: cancelled while queued',
	)
	expect(text).toContain(
		'[investigator] 任务3 (not started)\nDelegation not started: cancelled while queued',
	)
})

test('pool cancels queued tasks when signal aborts without running them', async () => {
	const lanes = pool(1)
	const gate = Promise.withResolvers<void>()
	const first = lanes.run(() => gate.promise)

	let queuedRan = false
	const controller = new AbortController()
	const second = lanes.run(
		async () => {
			queuedRan = true
		},
		{ signal: controller.signal },
	)
	controller.abort(new Error('user cancelled'))
	await expect(second).rejects.toThrow('user cancelled')
	gate.resolve()
	await first
	expect(queuedRan).toBe(false)
})

test('shared ProviderLimiter enforces cross-entry concurrency, prioritizes chat over production, and drops cancelled queued fetches', async () => {
	const limiter = createProviderLimiter({
		globalLimit: 2,
		perProviderLimit: 1,
	})
	const order: string[] = []
	let inFlightA = 0
	let maxInFlightA = 0
	let networkCalls = 0
	const prod1Started = Promise.withResolvers<void>()
	const prod1Gate = Promise.withResolvers<void>()

	const baseFetch: typeof globalThis.fetch = async (input) => {
		networkCalls++
		const request = new Request(input)
		const tag = request.headers.get('x-tag') ?? 'unknown'
		order.push(tag)
		const origin = new URL(request.url).origin
		if (origin === 'https://provider-a.invalid') {
			inFlightA++
			maxInFlightA = Math.max(maxInFlightA, inFlightA)
			if (tag === 'prod-1') {
				prod1Started.resolve()
				await prod1Gate.promise
			}
			inFlightA--
		}
		return new Response(JSON.stringify({ ok: true }), {
			headers: { 'content-type': 'application/json' },
		})
	}

	const prodFetch = limiter.wrapFetch(baseFetch, { priority: 'background' })
	const chatFetch = limiter.wrapFetch(baseFetch, { priority: 'interactive' })

	// 1. Background production occupies the single slot for provider-a.
	const prod1 = prodFetch('https://provider-a.invalid/v1/chat/completions', {
		headers: { 'x-tag': 'prod-1' },
	})
	await prod1Started.promise

	// 2. Queue another background production request, a cancelled request, and an interactive chat request.
	const prod2 = prodFetch('https://provider-a.invalid/v1/chat/completions', {
		headers: { 'x-tag': 'prod-2' },
	})
	const cancelController = new AbortController()
	const cancelledReq = prodFetch(
		'https://provider-a.invalid/v1/chat/completions',
		{
			headers: { 'x-tag': 'prod-cancelled' },
			signal: cancelController.signal,
		},
	)
	const chat1 = chatFetch('https://provider-a.invalid/v1/chat/completions', {
		headers: { 'x-tag': 'chat-1' },
	})

	// Cancel the queued request before releasing prod-1: it must reject immediately and never hit network.
	cancelController.abort(new Error('cancelled before dispatch'))
	await expect(cancelledReq).rejects.toThrow('cancelled before dispatch')

	prod1Gate.resolve()
	const [r1, r2, r3] = await Promise.all([
		prod1.then((r) => r.text()),
		prod2.then((r) => r.text()),
		chat1.then((r) => r.text()),
	])
	expect([r1, r2, r3].every((body) => body.includes('"ok":true'))).toBe(true)

	expect(maxInFlightA).toBe(1)
	expect(networkCalls).toBe(3)
	// Interactive chat jumped ahead of queued background production!
	expect(order).toEqual(['prod-1', 'chat-1', 'prod-2'])

	// Verify slow JSON/image response bodies keep holding the provider slot until body read finishes.
	const bodyGate = Promise.withResolvers<void>()
	let secondStarted = false
	const slowBodyFetch = limiter.wrapFetch(
		async (input) => {
			const tag = new Request(input).headers.get('x-tag')
			if (tag === 'img-1') {
				const stream = new ReadableStream<Uint8Array>({
					async start(controller) {
						controller.enqueue(new TextEncoder().encode('{"data":['))
						await bodyGate.promise
						controller.enqueue(
							new TextEncoder().encode('{"b64_json":"AAAA"}]}'),
						)
						controller.close()
					},
				})
				return new Response(stream, {
					headers: { 'content-type': 'application/json' },
				})
			}
			secondStarted = true
			return new Response(JSON.stringify({ data: [] }), {
				headers: { 'content-type': 'application/json' },
			})
		},
		{ priority: 'background' },
	)
	const img1 = await slowBodyFetch('https://provider-b.invalid/v1/images', {
		headers: { 'x-tag': 'img-1' },
	})
	const img2Promise = slowBodyFetch('https://provider-b.invalid/v1/images', {
		headers: { 'x-tag': 'img-2' },
	})
	await new Promise((r) => setTimeout(r, 15))
	expect(secondStarted).toBe(false)
	bodyGate.resolve()
	await img1.json()
	await (await img2Promise).json()
	expect(secondStarted).toBe(true)
})

test('TaskBudget enforces resource-unit caps when pricing is unknown and tracks cost when known', async () => {
	// Case A: unknown pricing — costPriced=false, resource caps (requests/tokens/images) still enforce.
	const unknownBudget = createTaskBudget({
		maxRequests: 2,
		maxTokens: 5000,
		maxImages: 1,
		maxCostUsd: 0.01,
	})
	let fetchCalls = 0
	const wrappedUnknown = unknownBudget.wrapFetch(async () => {
		fetchCalls++
		return sseResponse(textEvents('ok', 150))
	})

	const reqInit = {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			model: 'unknown-custom-model',
			messages: [{ role: 'user', content: 'hi' }],
			max_tokens: 100,
		}),
	}
	const r1 = await wrappedUnknown(
		'https://relay.invalid/v1/chat/completions',
		reqInit,
	)
	await r1.text()
	const r2 = await wrappedUnknown(
		'https://relay.invalid/v1/chat/completions',
		reqInit,
	)
	await r2.text()

	expect(unknownBudget.snapshot()).toMatchObject({
		requests: 2,
		tokens: 300,
		costPriced: false,
		exhausted: true,
	})
	await expect(
		wrappedUnknown('https://relay.invalid/v1/chat/completions', reqInit),
	).rejects.toThrow(TaskBudgetError)
	expect(fetchCalls).toBe(2)

	// Case B: known pricing — enforces maxCostUsd across calls.
	const pricedBudget = createTaskBudget({
		maxRequests: 10,
		maxTokens: 1_000_000,
		maxCostUsd: 0.03,
		pricing: {
			'priced-model': { inputPerMillion: 10, outputPerMillion: 20 },
		},
	})
	const wrappedPriced = pricedBudget.wrapFetch(async () =>
		sseResponse(textEvents('ok', 100)),
	)
	const pricedInit = {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			model: 'priced-model',
			messages: [{ role: 'user', content: 'hello' }],
			max_tokens: 80,
		}),
	}
	const p1 = await wrappedPriced(
		'https://relay.invalid/v1/chat/completions',
		pricedInit,
	)
	await p1.text()
	expect(pricedBudget.snapshot().costPriced).toBe(true)
	expect(pricedBudget.snapshot().costUsd).toBeGreaterThan(0)
	// Next call's reservation exceeds maxCostUsd (0.03) when max_tokens is large.
	const expensiveInit = {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			model: 'priced-model',
			messages: [{ role: 'user', content: 'hello' }],
			max_tokens: 2000,
		}),
	}
	await expect(
		wrappedPriced('https://relay.invalid/v1/chat/completions', expensiveInit),
	).rejects.toThrow(TaskBudgetError)

	// Case C: dispatched request that throws retains conservative reservation,
	// and non-streaming 4xx reporting billable usage settles that usage.
	const failureBudget = createTaskBudget({
		maxRequests: 5,
		maxTokens: 2500,
	})
	let attempt = 0
	const wrappedFailure = failureBudget.wrapFetch(async () => {
		attempt++
		if (attempt === 1) throw new Error('socket hang up after dispatch')
		return new Response(
			JSON.stringify({
				error: { message: 'content policy' },
				usage: { prompt_tokens: 180, completion_tokens: 20, total_tokens: 200 },
			}),
			{ status: 400, headers: { 'content-type': 'application/json' } },
		)
	})
	const smallInit = {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			model: 'unknown-custom-model',
			messages: [{ role: 'user', content: 'hi' }],
			max_tokens: 100,
		}),
	}
	await expect(
		wrappedFailure('https://relay.invalid/v1/chat/completions', smallInit),
	).rejects.toThrow('socket hang up')
	const afterErrorTokens = failureBudget.snapshot().tokens
	expect(afterErrorTokens).toBeGreaterThan(0)
	// A retry that would exceed maxTokens is blocked instead of double-spending.
	await expect(
		wrappedFailure('https://relay.invalid/v1/chat/completions', {
			...smallInit,
			body: JSON.stringify({
				model: 'unknown-custom-model',
				messages: [{ role: 'user', content: 'hi' }],
				max_tokens: 1500,
			}),
		}),
	).rejects.toThrow(TaskBudgetError)
	// Non-streaming 4xx with billable usage settles its reported usage.
	const errResp = await wrappedFailure(
		'https://relay.invalid/v1/chat/completions',
		smallInit,
	)
	expect(errResp.status).toBe(400)
	expect(failureBudget.snapshot().tokens).toBe(afterErrorTokens + 200)

	// Case D: a single over-budget quote refusal does not permanently latch
	// exhaustion once in-flight reservations settle.
	const transientBudget = createTaskBudget({
		maxRequests: 5,
		maxTokens: 2000,
	})
	const inflightGate = Promise.withResolvers<void>()
	const wrappedTransient = transientBudget.wrapFetch(async () => {
		await inflightGate.promise
		return sseResponse(textEvents('done', 100))
	})
	const inFlight = wrappedTransient(
		'https://relay.invalid/v1/chat/completions',
		smallInit,
	)
	// While inFlight holds its ~1138 token reservation, an oversized quote is rejected.
	await expect(
		wrappedTransient('https://relay.invalid/v1/chat/completions', {
			...smallInit,
			body: JSON.stringify({
				model: 'unknown-custom-model',
				messages: [{ role: 'user', content: 'hi' }],
				max_tokens: 1500,
			}),
		}),
	).rejects.toThrow(TaskBudgetError)
	// Settle inFlight down to 100 actual tokens -> canStart() must recover and allow a fitting request!
	inflightGate.resolve()
	await (await inFlight).text()
	expect(transientBudget.canStart()).toEqual({ ok: true })
	const followUp = await wrappedTransient(
		'https://relay.invalid/v1/chat/completions',
		smallInit,
	)
	await followUp.text()
	expect(transientBudget.snapshot().requests).toBe(2)
})

test('TaskBudget rejects an unquotable request instead of silently estimating it', async () => {
	// F13/spec §2: no fallback estimation — a request `quoteSpend` cannot
	// account (here: missing max_tokens) raises rather than falling back to a
	// body-size guess, and no reservation is recorded.
	const budget = createTaskBudget({ maxRequests: 5, maxTokens: 5000 })
	let fetchCalls = 0
	const wrapped = budget.wrapFetch(async () => {
		fetchCalls++
		return sseResponse(textEvents('ok', 100))
	})
	await expect(
		wrapped('https://relay.invalid/v1/chat/completions', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				model: 'unknown-custom-model',
				messages: [{ role: 'user', content: 'hi' }],
			}),
		}),
	).rejects.toThrow('无法核算此模型请求的预算')
	expect(fetchCalls).toBe(0)
	expect(budget.snapshot()).toMatchObject({ requests: 0, tokens: 0 })
})

test('ChatService shares one TaskBudget across controller and all subagents, stopping excess fan-out', async () => {
	tempDir = await mkdtemp(join(tmpdir(), 'novelive-chat-budget-'))
	const db = openProjectDatabase(join(tempDir, 'project.db'), true)
	try {
		db.prepare(
			'INSERT INTO work (work_id, title, queue_pos, created_at) VALUES (?, ?, 0, ?)',
		).run('w1', '测试作品', Date.now())

		let totalNetworkCalls = 0
		const fetch: typeof globalThis.fetch = async (input, init) => {
			totalNetworkCalls++
			const request = new Request(input, init)
			const body = (await request.json()) as {
				messages?: { role: string; content?: unknown }[]
			}
			const system = String(
				body.messages?.find((m) => m.role === 'system')?.content ?? '',
			)
			if (
				system.includes('continuity checker') ||
				system.includes('investigator')
			) {
				return sseResponse(
					toolCallEvents('call_fin', 'submit_findings', {
						claims: [
							{
								text: '子任务发现',
								evidenceIds: ['p0001'],
								confidence: 'high',
							},
						],
						openQuestions: [],
					}),
				)
			}
			const hasToolResult = body.messages?.some((m) => m.role === 'tool')
			if (!hasToolResult) {
				const delegations: SubagentDispatch[] = [
					{ role: 'investigator', task: '子任务一' },
					{ role: 'continuity_checker', task: '子任务二' },
					{ role: 'investigator', task: '子任务三' },
				]
				return sseResponse(
					toolCallEvents('call_spawn', 'spawn_agent', { delegations }),
				)
			}
			return sseResponse(textEvents('已汇总子任务结果'))
		}

		const finished = Promise.withResolvers<void>()
		const chat = new ChatService({
			database: db,
			workId: 'w1',
			cacheDir: join(tempDir, 'cache'),
			mainModel: () => connection,
			children: {
				investigator: () => connection,
				continuity_checker: () => connection,
			},
			// Total budget of 3 requests: 1 controller + at most 2 subagents
			// (blocking the 3rd subagent!).
			subagentLimits: { maxPerBatch: 3, maxPerRun: 3, maxConcurrency: 1 },
			taskBudget: { maxRequests: 3, maxTokens: 500_000 },
			replay: { mode: 'replay', directory: join(tempDir, 'cassettes'), fetch },
			emit: (event) => {
				if (event.payload.status !== 'streaming') finished.resolve()
			},
			onError() {},
		})

		const created = chat.create('测试会话')
		const sessionId = created.session.sessionId
		chat.send(
			{
				workId: 'w1',
				sessionId,
				expectedHeadId: null,
				parentId: null,
				content: { text: '请并行核查三个问题', attachmentIds: [] },
			},
			new AbortController().signal,
		)
		await finished.promise
		await chat.close()

		// Hard task budget of 3 requests: 1 controller + 1 subagent + 1 controller
		// final reply (the remaining subagents are skipped so the controller reply succeeds).
		expect(totalNetworkCalls).toBe(3)
		const snapshot = chat.get(sessionId)
		const assistant = snapshot.entries.findLast(
			(e) => e.kind === 'message' && e.role === 'assistant',
		)
		expect(assistant?.kind).toBe('message')
		if (assistant?.kind === 'message') {
			expect(assistant.status).toBeUndefined()
			expect(
				assistant.parts.some(
					(p) => p.type === 'text' && p.text.includes('已汇总子任务结果'),
				),
			).toBe(true)
			const spawnPart = assistant.parts.find(
				(p) => p.type === 'tool' && p.name === 'spawn_agent',
			)
			expect(spawnPart?.type).toBe('tool')
			if (spawnPart?.type === 'tool') {
				expect(spawnPart.result).toContain('Delegation not started:')
			}
		}
	} finally {
		db.close()
	}
})
