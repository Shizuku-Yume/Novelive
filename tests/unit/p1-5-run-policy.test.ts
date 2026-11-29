import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	Context,
	Model,
} from '@earendil-works/pi-ai'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai'
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript'
import { obj, str } from '@earendil-works/pi-schema'
import { describe, expect, test } from 'vitest'
import {
	AgentRunError,
	type AgentSpec,
	canUseProviderFallback,
	classifyRunError,
	createRunExecution,
	getRolePolicy,
	isDeadlineAbortReason,
	missingRoleCapabilities,
	runAgent,
} from '../../packages/creator/src/agent/index.js'
import { ChatModels } from '../../packages/creator/src/chat/model.js'
import {
	runSubagent,
	type SubagentDispatch,
	spawnTool,
} from '../../packages/creator/src/chat/subagent.js'
import {
	createTextStream,
	probeTextCapabilities,
	type TextConnection,
	TextModelError,
	testTextConnection,
	textResultError,
} from '../../packages/creator/src/models/text/index.js'
import { writerAgentContext } from '../../packages/creator/src/pipeline/writing/writer-context.js'
import { ProductionTaskError } from '../../packages/creator/src/scheduler/chapter/index.js'

const zeroUsage = {
	input: 10,
	output: 5,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 15,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

const fakeModel: Model<Api> = {
	id: 'test-model',
	name: 'test-model',
	api: 'openai-completions',
	provider: 'openai',
	baseUrl: 'https://test.invalid/v1',
	reasoning: false,
	input: ['text'],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
}

const fakeConnection: TextConnection = {
	apiKey: 'sk-test',
	baseUrl: 'https://test.invalid/v1',
	model: 'test-model',
	format: 'openai-completions',
	compat: 'openai',
	contextWindow: 128_000,
}

function makeMessage(
	overrides: Partial<AssistantMessage> = {},
): AssistantMessage {
	return {
		role: 'assistant',
		content: [],
		api: fakeModel.api,
		provider: fakeModel.provider,
		model: fakeModel.id,
		usage: zeroUsage,
		stopReason: 'stop',
		timestamp: Date.now(),
		...overrides,
	}
}

function emitStream(
	events: AssistantMessageEvent[],
): ReturnType<typeof createAssistantMessageEventStream> {
	const stream = createAssistantMessageEventStream()
	queueMicrotask(() => {
		for (const event of events) stream.push(event)
		stream.end()
	})
	return stream
}

function sseResponse(chunks: unknown[]): Response {
	const body = `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('')}data: [DONE]\n\n`
	return new Response(body, {
		status: 200,
		headers: { 'content-type': 'text/event-stream' },
	})
}

describe('RunPolicy and RunExecution contract', () => {
	test('distinguishes deadline expiry from caller cancellation', async () => {
		const caller = new AbortController()
		const exec = createRunExecution({ deadlineMs: 25, signal: caller.signal })
		try {
			await new Promise((resolve) => setTimeout(resolve, 60))
			expect(exec.timedOut()).toBe(true)
			expect(exec.cancelled()).toBe(false)
			expect(exec.signal.aborted).toBe(true)
			expect(isDeadlineAbortReason(exec.signal.reason)).toBe(true)
		} finally {
			exec.dispose()
		}

		const caller2 = new AbortController()
		const exec2 = createRunExecution({
			deadlineMs: 10_000,
			signal: caller2.signal,
		})
		try {
			caller2.abort(new Error('user stop'))
			expect(exec2.cancelled()).toBe(true)
			expect(exec2.timedOut()).toBe(false)
			expect(exec2.signal.aborted).toBe(true)
			expect(isDeadlineAbortReason(exec2.signal.reason)).toBe(false)
		} finally {
			exec2.dispose()
		}
	})

	test('enforces retry ownership and shared cross-layer retry budget', () => {
		const exec = createRunExecution({ retryOwner: 'scheduler', maxRetries: 2 })
		try {
			// Inner layers do not own automatic retries when scheduler owns them.
			expect(exec.canRetry('transport')).toBe(false)
			expect(exec.canRetry('kernel')).toBe(false)
			expect(exec.canRetry('scheduler')).toBe(true)

			// Absorbing an inner retry consumes from the shared budget.
			exec.absorbRetries(1, 'transport', 'network')
			expect(exec.retriesUsed()).toBe(1)
			expect(exec.consumeRetry('scheduler', { reason: 'transient' })).toBe(2)
			expect(exec.retriesUsed()).toBe(2)
			expect(exec.canRetry('scheduler')).toBe(false)
			expect(exec.consumeRetry('scheduler', { reason: 'transient' })).toBeNull()
			expect(exec.attempts()).toHaveLength(2)
			expect(exec.attempts()[0]?.owner).toBe('transport')
			expect(exec.attempts()[1]?.owner).toBe('scheduler')
		} finally {
			exec.dispose()
		}
	})

	test('guards provider fallback on user opt-in, side effects, and error classification', () => {
		const networkErr = classifyRunError(
			new TextModelError('network', 'upstream 503'),
		)
		const moderationErr = classifyRunError(
			new TextModelError('moderation', 'blocked'),
		)
		const authErr = classifyRunError(new TextModelError('auth', 'bad key'))
		const cancelledErr = classifyRunError(
			new TextModelError('cancelled', 'aborted'),
		)

		expect(
			canUseProviderFallback(
				{ fallback: { userOptedIn: false } },
				networkErr.code,
			),
		).toBe(false)
		expect(
			canUseProviderFallback(
				{ fallback: { userOptedIn: true, hasSideEffects: () => true } },
				networkErr.code,
			),
		).toBe(false)
		expect(
			canUseProviderFallback(
				{ fallback: { userOptedIn: true, hasSideEffects: () => false } },
				networkErr.code,
			),
		).toBe(true)
		expect(
			canUseProviderFallback(
				{ fallback: { userOptedIn: true } },
				moderationErr.code,
			),
		).toBe(false)
		expect(
			canUseProviderFallback({ fallback: { userOptedIn: true } }, authErr.code),
		).toBe(false)
		expect(
			canUseProviderFallback(
				{ fallback: { userOptedIn: true } },
				cancelledErr.code,
			),
		).toBe(false)
	})

	test('role policy presets declare explicit required capabilities', () => {
		const writerPolicy = getRolePolicy('writer')
		expect(writerPolicy.retryOwner).toBe('transport')
		expect(writerPolicy.requiredCapabilities).toContain('forced_tool')
		expect(writerPolicy.requiredCapabilities).toContain('strict_schema')

		const visualPolicy = getRolePolicy('reviewer-visual')
		expect(visualPolicy.requiredCapabilities).toContain('vision')

		expect(
			missingRoleCapabilities('writer', {
				forced_tool: { supported: false, detail: 'relay ignores tool_choice' },
				strict_schema: { supported: true },
				cancel: { supported: true },
			}),
		).toEqual(['forced_tool'])
	})
})

function makeTestSpec(
	key: string,
	policy: AgentSpec<{ topic: string }, { summary: string }>['policy'],
): AgentSpec<{ topic: string }, { summary: string }> {
	return {
		prompt: { id: `test.${key}`, version: 1 },
		role: 'fast',
		scope: { workId: 'w1', stage: 'test', key },
		finishTool: { name: 'finish', description: 'Submit summary' },
		system: () => [{ title: 'role', body: 'Return a summary.' }],
		context: () => [{ type: 'text', text: 'context' }],
		task: (input) => input.topic,
		tools: [],
		output: obj({ summary: str({ minLength: 1 }) }),
		verify: (output) => ({ accepted: output, rejected: [] }),
		budget: { turns: 3, softAt: 2 },
		onExhausted: 'escalate',
		policy,
	}
}

describe('Kernel and transport integration with RunPolicy', () => {
	test('kernel omits forced toolChoice when forced_tool capability is false', async () => {
		const seenToolChoices: unknown[] = []
		const spec = makeTestSpec('cap-test', {
			capabilities: { forced_tool: false },
		})

		const result = await runAgent(
			spec,
			{ topic: 'test' },
			{
				model: fakeModel,
				stream: (_model, _context, options) => {
					seenToolChoices.push(options?.toolChoice)
					const msg = makeMessage({
						stopReason: 'toolUse',
						content: [
							{
								type: 'toolCall',
								id: 'tc-1',
								name: 'finish',
								arguments: { summary: 'done' },
							},
						],
					})
					return emitStream([{ type: 'done', reason: 'toolUse', message: msg }])
				},
			},
		)

		expect(result.status).toBe('ok')
		expect(seenToolChoices).toEqual([undefined])
	})

	test('kernel classifies deadline expiry as timed_out distinct from caller cancel', async () => {
		const spec = makeTestSpec('timeout-test', {
			deadlineMs: 25,
			retryOwner: 'none',
			maxRetries: 0,
		})

		await expect(
			runAgent(
				spec,
				{ topic: 'slow' },
				{
					model: fakeModel,
					stream: (_model, _context, options) => {
						const stream = createAssistantMessageEventStream()
						const onAbort = () => {
							stream.push({
								type: 'error',
								reason: 'aborted',
								error: makeMessage({
									stopReason: 'aborted',
									errorMessage: 'aborted by deadline',
								}),
							})
							stream.end()
						}
						if (options?.signal?.aborted) onAbort()
						else
							options?.signal?.addEventListener('abort', onAbort, {
								once: true,
							})
						return stream
					},
				},
			),
		).rejects.toSatisfy(
			(error: unknown) =>
				error instanceof AgentRunError && error.kind === 'timed_out',
		)
	})

	test('kernel does not multiply retries when retryOwner is scheduler', async () => {
		let calls = 0
		const spec = makeTestSpec('owner-test', {
			retryOwner: 'scheduler',
			maxRetries: 2,
		})

		await expect(
			runAgent(
				spec,
				{ topic: 'fail' },
				{
					model: fakeModel,
					stream: () => {
						calls += 1
						const err = makeMessage({
							stopReason: 'error',
							errorMessage: '503 service unavailable',
						})
						return emitStream([{ type: 'error', reason: 'error', error: err }])
					},
				},
			),
		).rejects.toThrow()
		expect(calls).toBe(1)
	})

	test('transport classifies execution deadline abort as timed_out', async () => {
		const execution = createRunExecution({ deadlineMs: 25, retryOwner: 'none' })
		try {
			const streamFn = createTextStream({
				execution,
				retryOwner: 'none',
				turnRetries: 0,
				fetch: (_input, init) =>
					new Promise<Response>((_resolve, reject) => {
						init?.signal?.addEventListener(
							'abort',
							() =>
								reject(
									init.signal?.reason ??
										new DOMException('Aborted', 'AbortError'),
								),
							{ once: true },
						)
					}),
			})
			const ctx: Context = {
				messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }],
			}
			const result = await streamFn(fakeModel, normalizeContext(ctx), {
				apiKey: 'sk-test',
				execution,
			}).result()
			const err = textResultError(result, 'failed')
			expect(err.code).toBe('timed_out')
		} finally {
			execution.dispose()
		}
	})

	test('transport reports per-call retriesUsed rather than cumulative execution retries', async () => {
		const execution = createRunExecution({
			retryOwner: 'scheduler',
			maxRetries: 2,
		})
		try {
			// Simulate scheduler having already consumed 1 retry on an earlier attempt.
			expect(execution.consumeRetry('scheduler', { reason: 'attempt 1' })).toBe(
				1,
			)
			const streamFn = createTextStream({
				execution,
				retryOwner: 'none',
				turnRetries: 0,
				fetch: async () =>
					new Response(JSON.stringify({ error: { message: 'upstream 503' } }), {
						status: 503,
						headers: { 'content-type': 'application/json' },
					}),
			})
			const ctx = normalizeContext({
				messages: [{ role: 'user', content: 'attempt 2', timestamp: 1 }],
			})
			const result = await streamFn(fakeModel, ctx, {
				apiKey: 'sk-test',
				execution,
			}).result()
			const err = textResultError(result, 'failed')
			// This call performed 0 retries itself; it must not report the stage's cumulative 1.
			expect(err.retriesUsed).toBe(0)
			expect(execution.retriesUsed()).toBe(1)
			expect(execution.remainingRetries()).toBe(1)
		} finally {
			execution.dispose()
		}
	})

	test('transport debits header retries from shared RunExecution across requests', async () => {
		const execution = createRunExecution({
			retryOwner: 'transport',
			maxRetries: 2,
		})
		try {
			let requestCount = 0
			const streamFn = createTextStream({
				execution,
				retryOwner: 'transport',
				turnRetries: 0,
				fetch: async () => {
					requestCount += 1
					// First request fails twice with 503 before headers, then succeeds.
					if (requestCount <= 2) {
						return new Response(
							JSON.stringify({ error: { message: 'temporary overload' } }),
							{
								status: 503,
								headers: {
									'content-type': 'application/json',
									'retry-after': '0',
								},
							},
						)
					}
					if (requestCount === 3) {
						return sseResponse([
							{
								id: 'cmpl-hdr-1',
								object: 'chat.completion.chunk',
								choices: [
									{ index: 0, delta: { role: 'assistant', content: 'ok' } },
								],
							},
							{
								id: 'cmpl-hdr-1',
								object: 'chat.completion.chunk',
								choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
							},
						])
					}
					// Second request also hits 503 — must NOT retry since budget (2) is exhausted.
					return new Response(
						JSON.stringify({ error: { message: 'still overloaded' } }),
						{
							status: 503,
							headers: {
								'content-type': 'application/json',
								'retry-after': '0',
							},
						},
					)
				},
			})
			const ctx = normalizeContext({
				messages: [{ role: 'user', content: 'turn 1', timestamp: Date.now() }],
			})
			const first = await streamFn(fakeModel, ctx, {
				apiKey: 'sk-test',
				execution,
			}).result()
			expect(first.stopReason).toBe('stop')
			expect(execution.retriesUsed()).toBe(2)
			expect(execution.remainingRetries()).toBe(0)

			const second = await streamFn(fakeModel, ctx, {
				apiKey: 'sk-test',
				execution,
			}).result()
			expect(second.stopReason).toBe('error')
			// 3 calls for request 1 (1 initial + 2 retries) + 1 call for request 2 (0 retries) = 4 total
			expect(requestCount).toBe(4)
		} finally {
			execution.dispose()
		}
	})

	test('ChatModels.run respects RunPolicy deadlineMs and throws timed_out', async () => {
		const models = new ChatModels({
			mode: 'replay',
			fetch: (input, init) =>
				new Promise<Response>((_resolve, reject) => {
					const signal =
						init?.signal ??
						(input instanceof Request ? input.signal : undefined)
					signal?.throwIfAborted()
					signal?.addEventListener(
						'abort',
						() =>
							reject(
								signal.reason ?? new DOMException('Aborted', 'AbortError'),
							),
						{ once: true },
					)
				}),
		})
		await expect(
			models.run(
				fakeConnection,
				new AbortController().signal,
				{
					initialState: {
						systemPrompt: 'You are a test assistant.',
						messages: [],
						tools: [],
					},
				},
				{ role: 'user', content: 'hello', timestamp: Date.now() },
				() => {},
				undefined,
				undefined,
				{ deadlineMs: 25, retryOwner: 'none', maxRetries: 0 },
			),
		).rejects.toSatisfy(
			(error: unknown) =>
				error instanceof TextModelError && error.code === 'timed_out',
		)
	})

	test('ProductionTaskError carries retry attribution metadata', () => {
		const err = new ProductionTaskError(
			'transient',
			'upstream 503',
			'network',
			{
				retriesUsed: 2,
				retryOwner: 'transport',
			},
		)
		expect(err.kind).toBe('transient')
		expect(err.retriesUsed).toBe(2)
		expect(err.retryOwner).toBe('transport')
		expect(err.code).toBe('network')
	})

	test('writerAgentContext shares stage RunExecution retry budget across scenes', async () => {
		const execution = createRunExecution({
			retryOwner: 'transport',
			maxRetries: 1,
		})
		try {
			let calls = 0
			const fetchMock: typeof globalThis.fetch = async () => {
				calls += 1
				// Scene 1 hits one 503 retry (consuming the full stage budget of 1), then succeeds.
				if (calls === 1) {
					return new Response(
						JSON.stringify({ error: { message: 'scene 1 temporary 503' } }),
						{
							status: 503,
							headers: {
								'content-type': 'application/json',
								'retry-after': '0',
							},
						},
					)
				}
				if (calls === 2) {
					return sseResponse([
						{
							id: 'cmpl-s1',
							object: 'chat.completion.chunk',
							choices: [
								{ index: 0, delta: { role: 'assistant', content: 'scene 1' } },
							],
						},
						{
							id: 'cmpl-s1',
							object: 'chat.completion.chunk',
							choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
						},
					])
				}
				// Scene 2 hits 503 — must NOT get fresh resends because stage budget is spent.
				return new Response(
					JSON.stringify({ error: { message: 'scene 2 503' } }),
					{
						status: 503,
						headers: {
							'content-type': 'application/json',
							'retry-after': '0',
						},
					},
				)
			}
			const baseInput = {
				workId: 'w1',
				chapterId: 'c1',
				language: 'zh-CN',
				paragraphs: [],
				contextPack: {} as never,
				preset: {
					style: '',
					constraints: '',
					replacements: [],
				},
			}
			const baseOptions = {
				connection: fakeConnection,
				script: {} as never,
				fetch: fetchMock,
				execution,
			}
			const scene1Ctx = writerAgentContext(baseInput, baseOptions)
			const msg1 = await scene1Ctx
				.stream(
					scene1Ctx.model,
					normalizeContext({
						messages: [{ role: 'user', content: 'scene 1', timestamp: 1 }],
					}),
					{},
				)
				.result()
			expect(msg1.stopReason).toBe('stop')
			expect(execution.retriesUsed()).toBe(1)
			expect(execution.remainingRetries()).toBe(0)

			const scene2Ctx = writerAgentContext(baseInput, baseOptions)
			const msg2 = await scene2Ctx
				.stream(
					scene2Ctx.model,
					normalizeContext({
						messages: [{ role: 'user', content: 'scene 2', timestamp: 2 }],
					}),
					{},
				)
				.result()
			expect(msg2.stopReason).toBe('error')
			// 2 calls for scene 1 (1 initial + 1 retry) + 1 call for scene 2 (0 retries) = 3 total
			expect(calls).toBe(3)
		} finally {
			execution.dispose()
		}
	})

	test('writerAgentContext preserves transport 429 retry under scheduler-owned RunExecution while debiting stage budget', async () => {
		const execution = createRunExecution({
			retryOwner: 'scheduler',
			maxRetries: 2,
		})
		try {
			let calls = 0
			const fetchMock: typeof globalThis.fetch = async () => {
				calls += 1
				if (calls === 1) {
					return new Response(
						JSON.stringify({ error: { message: 'rate limited' } }),
						{
							status: 429,
							headers: {
								'content-type': 'application/json',
								'retry-after': '0',
							},
						},
					)
				}
				return sseResponse([
					{
						id: 'cmpl-429-ok',
						object: 'chat.completion.chunk',
						choices: [
							{ index: 0, delta: { role: 'assistant', content: 'ok' } },
						],
					},
					{
						id: 'cmpl-429-ok',
						object: 'chat.completion.chunk',
						choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
					},
				])
			}
			const ctx = writerAgentContext(
				{
					workId: 'w1',
					chapterId: 'c1',
					language: 'zh-CN',
					paragraphs: [],
					contextPack: {} as never,
					preset: { style: '', constraints: '', replacements: [] },
				},
				{
					connection: fakeConnection,
					script: {} as never,
					fetch: fetchMock,
					execution,
				},
			)
			const msg = await ctx
				.stream(
					ctx.model,
					normalizeContext({
						messages: [{ role: 'user', content: 'scene', timestamp: 1 }],
					}),
					{},
				)
				.result()
			expect(msg.stopReason).toBe('stop')
			expect(calls).toBe(2)
			expect(execution.retriesUsed()).toBe(1)
			expect(execution.remainingRetries()).toBe(1)
		} finally {
			execution.dispose()
		}
	})

	test('transport refuses additional header fetch retries once shared RunExecution budget is exhausted mid-call', async () => {
		const execution = createRunExecution({
			retryOwner: 'scheduler',
			maxRetries: 2,
		})
		try {
			let calls = 0
			const streamFn = createTextStream({
				execution,
				retryOwner: 'transport',
				turnRetries: 0,
				fetch: async () => {
					calls += 1
					// Simulate another concurrent/fallback step draining the remaining budget
					// after the first retry is allowed.
					if (calls === 2) {
						execution.absorbRetries(1, 'transport', 'concurrent drain')
					}
					return new Response(
						JSON.stringify({ error: { message: 'temporary 503' } }),
						{
							status: 503,
							headers: {
								'content-type': 'application/json',
								'retry-after': '0',
							},
						},
					)
				},
			})
			const ctx = normalizeContext({
				messages: [{ role: 'user', content: 'hello', timestamp: 1 }],
			})
			const result = await streamFn(fakeModel, ctx, {
				apiKey: 'sk-test',
				execution,
			}).result()
			expect(result.stopReason).toBe('error')
			// 1 initial request + 1 allowed retry = 2 underlying fetches; the 2nd retry
			// must be refused before hitting the network because budget reached 0.
			expect(calls).toBe(2)
			expect(execution.retriesUsed()).toBe(2)
			expect(execution.remainingRetries()).toBe(0)
		} finally {
			execution.dispose()
		}
	})
})

describe('Subagent distinct outcomes and capability probing', () => {
	test('runSubagent returns timed_out when specialist deadline expires', async () => {
		const dispatch: SubagentDispatch = {
			role: 'investigator',
			task: 'Check timeline',
		}
		const outcome = await runSubagent(fakeConnection, [], dispatch, {
			workId: 'w-timeout',
			language: 'zh-CN',
			policy: { deadlineMs: 25, retryOwner: 'none', maxRetries: 0 },
			fetch: (_input, init) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener(
						'abort',
						() =>
							reject(
								init.signal?.reason ??
									new DOMException('Aborted', 'AbortError'),
							),
						{ once: true },
					)
				}),
		})
		expect(outcome.status).toBe('timed_out')
		expect(outcome.reason).toBeTruthy()
		expect(outcome.findings.claims).toHaveLength(0)
	})

	test('runSubagent returns policy_blocked when provider triggers moderation', async () => {
		const dispatch: SubagentDispatch = {
			role: 'investigator',
			task: 'Inspect scene',
		}
		const outcome = await runSubagent(fakeConnection, [], dispatch, {
			workId: 'w-mod',
			language: 'zh-CN',
			policy: { retryOwner: 'none', maxRetries: 0 },
			fetch: async () =>
				new Response(
					JSON.stringify({
						error: {
							message: 'Output blocked by content_filter safety policy',
							type: 'invalid_request_error',
							code: 'content_filter',
						},
					}),
					{ status: 400, headers: { 'content-type': 'application/json' } },
				),
		})
		expect(outcome.status).toBe('policy_blocked')
		expect(outcome.reason).toBeTruthy()
	})

	test('spawn_tool surfaces distinct status labels for partial, timed_out, policy_blocked, and failed', async () => {
		const outcomes = new Map<string, Awaited<ReturnType<typeof runSubagent>>>([
			[
				'partial task',
				{
					status: 'partial',
					findings: {
						claims: [
							{ text: 'found one', evidenceIds: ['c1'], confidence: 'high' },
						],
						openQuestions: ['more left'],
					},
				},
			],
			[
				'timeout task',
				{
					status: 'timed_out',
					findings: { claims: [], openQuestions: [] },
					reason: 'Exceeded 120s deadline',
				},
			],
			[
				'blocked task',
				{
					status: 'policy_blocked',
					findings: { claims: [], openQuestions: [] },
					reason: 'Moderation filter triggered',
				},
			],
			[
				'failed task',
				{
					status: 'failed',
					findings: { claims: [], openQuestions: [] },
					reason: 'Budget exhausted with no accepted items',
				},
			],
		])
		const [tool] = spawnTool(['investigator'], async (_id, d) => {
			const hit = outcomes.get(d.task)
			if (!hit) throw new Error('unexpected task')
			return hit
		})
		expect(tool).toBeDefined()
		const res = await tool?.execute('tc-1', {
			delegations: [
				{ role: 'investigator', task: 'partial task' },
				{ role: 'investigator', task: 'timeout task' },
				{ role: 'investigator', task: 'blocked task' },
				{ role: 'investigator', task: 'failed task' },
			],
		})
		const text = res?.content[0]?.type === 'text' ? res.content[0].text : ''
		expect(text).toContain('[investigator] partial task (incomplete)')
		expect(text).toContain('[investigator] timeout task (timed out)')
		expect(text).toContain('Delegation timed out: Exceeded 120s deadline')
		expect(text).toContain('[investigator] blocked task (policy blocked)')
		expect(text).toContain('Reason: Moderation filter triggered')
		expect(text).toContain('[investigator] failed task')
		expect(text).toContain(
			'Delegation failed: Budget exhausted with no accepted items',
		)
	})

	test('testTextConnection and probeTextCapabilities report forced_tool, strict_schema, and cancel', async () => {
		let callIndex = 0
		const fetchMock: typeof globalThis.fetch = async (_input, init) => {
			if (init?.signal?.aborted) {
				throw init.signal.reason ?? new DOMException('Aborted', 'AbortError')
			}
			callIndex += 1
			if (callIndex === 1) {
				return sseResponse([
					{
						id: 'cmpl-1',
						object: 'chat.completion.chunk',
						choices: [
							{ index: 0, delta: { role: 'assistant', content: 'OK' } },
						],
					},
					{
						id: 'cmpl-1',
						object: 'chat.completion.chunk',
						choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
						usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
					},
				])
			}
			return sseResponse([
				{
					id: 'cmpl-2',
					object: 'chat.completion.chunk',
					choices: [
						{
							index: 0,
							delta: {
								role: 'assistant',
								tool_calls: [
									{
										index: 0,
										id: 'call_probe',
										type: 'function',
										function: { name: 'probe_ok', arguments: '{"ok":true}' },
									},
								],
							},
						},
					],
				},
				{
					id: 'cmpl-2',
					object: 'chat.completion.chunk',
					choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
					usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
				},
			])
		}

		const result = await testTextConnection(fakeConnection, {
			fetch: fetchMock,
			probeCapabilities: true,
		})
		expect(result.capabilities?.forced_tool?.supported).toBe(true)
		expect(result.capabilities?.strict_schema?.supported).toBe(true)
		expect(result.capabilities?.cancel?.supported).toBe(true)

		// Unsupported forced_tool relay (returns plain prose instead of calling probe_ok)
		const unsupported = await probeTextCapabilities(fakeConnection, {
			capabilities: ['forced_tool', 'strict_schema'],
			fetch: async () =>
				sseResponse([
					{
						id: 'cmpl-3',
						object: 'chat.completion.chunk',
						choices: [
							{ index: 0, delta: { role: 'assistant', content: 'OK' } },
						],
					},
					{
						id: 'cmpl-3',
						object: 'chat.completion.chunk',
						choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
					},
				]),
		})
		expect(unsupported.forced_tool?.supported).toBe(false)
		expect(unsupported.strict_schema?.supported).toBe(false)
	})
})
