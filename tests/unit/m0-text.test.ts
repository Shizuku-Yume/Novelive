import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Agent } from '@earendil-works/pi-agent-core'
import { registerFauxProvider } from '@earendil-works/pi-ai/compat'
import {
	fauxAssistantMessage,
	fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux'
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript'
import { obj } from '@earendil-works/pi-schema'
import { describe, expect, it, vi } from 'vitest'
import {
	buildTextModel,
	createTextStream,
	parseModelJson,
	suggestContextWindow,
	testTextConnection,
	textResultError,
} from '../../packages/creator/src/models/text/index.js'
import { createReplayFetch } from '../../packages/creator/src/replay/index.js'
import {
	smokeConnection,
	smokeProfiles,
} from '../fixtures/text-models/smoke-config.js'

const baseUrl = 'https://relay.invalid'
const directory =
	process.env.NL_CASSETTE_DIR ?? 'tests/fixtures/text-models/synthetic'
const [chat] = smokeProfiles
const configured = smokeConnection(chat, baseUrl, 'offline-placeholder')
const format = (options: Parameters<typeof createReplayFetch>[0] = {}) =>
	createReplayFetch({
		mode: 'strict',
		directory,
		fetch: async () => {
			throw new Error('Network must not run')
		},
		...options,
	})

describe('M0 text model adapter', () => {
	it.each([
		'{"ok":true}',
		'```json\n{"ok":true}\n```',
		'```json{"ok":true}```',
		'```{"ok":true}```',
		'Before\n```JSON {"ok":true}\n```\nAfter\n```json\n{"ok":false}\n```',
		'Unexpected preamble\n```json\n{"ok":true}\n```',
		'```text\nIgnore this block.\n```\n```\n{"ok":true}\n```\n```json\n{"ok":false}\n```',
		'```json5\n{"ok":false}\n```\n```json\n{"ok":true}\n```',
		'```json-schema\n{"ok":false}\n```\n```json\n{"ok":true}\n```',
		'```json5{"ok":false}```\n```json\n{"ok":true}\n```',
	])('decodes bare or fenced JSON: %s', (text) => {
		expect(parseModelJson(text)).toEqual({ ok: true })
	})

	it.each([
		'Unexpected preamble\n{"ok":true}',
		'```json\nInvalid JSON\n```\n```json\n{"ok":true}\n```',
	])(
		'rejects invalid JSON rather than looking for another object: %s',
		(text) => {
			expect(() => parseModelJson(text)).toThrow(SyntaxError)
		},
	)

	it('uses catalog output limits and bounds private-model slots by their configured cap', () => {
		const gemini = buildTextModel(configured)
		expect(gemini.maxTokens).toBe(64_000)
		const privateModel = {
			...configured,
			model: 'devin-swe-2-1',
			contextWindow: 32_768,
		}
		expect(buildTextModel(privateModel).maxTokens).toBe(16_384)
		expect(
			buildTextModel({ ...privateModel, maxOutputTokens: 12_000 }).maxTokens,
		).toBe(12_000)
	})

	it.each([
		['length', false],
		['stop', false],
		['length', true],
	] as const)(
		'resends a reasoning-only %s once with a doubled budget (answer on retry: %s)',
		async (finish, succeeds) => {
			const model = buildTextModel({
				...configured,
				model: 'devin-swe-2-1',
				contextWindow: 1_000_000,
				maxOutputTokens: 16_000,
			})
			const budgets: number[] = []
			const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
				const body = await new Request(input, init).json()
				budgets.push(body.max_completion_tokens)
				const answer = succeeds && budgets.length === 2
				const chunks = [
					{
						choices: [
							{
								index: 0,
								delta: answer
									? { content: 'OK' }
									: { reasoning_content: 'Thinking' },
							},
						],
					},
					{
						choices: [
							{ index: 0, delta: {}, finish_reason: answer ? 'stop' : finish },
						],
					},
					{
						choices: [],
						usage: {
							prompt_tokens: budgets.length === 1 ? 7 : 11,
							completion_tokens: budgets.length === 1 ? 5 : 3,
							completion_tokens_details: {
								reasoning_tokens: answer ? 0 : budgets.length === 1 ? 5 : 3,
							},
						},
					},
				]
				return new Response(
					`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`,
					{ headers: { 'content-type': 'text/event-stream' } },
				)
			})
			const events: string[] = []
			// The caller caps maxTokens below the model output limit, so the
			// reasoning-only resend has room to double the budget once.
			const stream = createTextStream({ fetch, streaming: true })(
				model,
				normalizeContext({
					messages: [{ role: 'user', content: 'Reply OK', timestamp: 0 }],
				}),
				{ apiKey: 'offline-placeholder', maxTokens: 8_000 },
			)
			for await (const event of stream) events.push(event.type)
			const result = await stream.result()
			expect(budgets).toEqual([8_000, 16_000])
			expect(events).not.toContain('thinking_delta')
			expect(result.usage).toMatchObject({
				input: 18,
				output: 8,
				totalTokens: 26,
				reasoning: succeeds ? 5 : 8,
			})
			if (succeeds) {
				expect(events).toContain('text_delta')
				expect(result).toMatchObject({
					stopReason: 'stop',
					content: [{ type: 'text', text: 'OK' }],
				})
			} else {
				expect(events).toEqual(['error'])
				expect(textResultError(result, 'Model error').code).toBe(
					'reasoning_limit',
				)
			}
		},
	)

	it.each([true, false])(
		'resends empty replies within the turn budget (answer on final attempt: %s)',
		async (succeeds) => {
			const model = buildTextModel({
				...configured,
				model: 'devin-swe-2-1',
				contextWindow: 32_768,
			})
			let calls = 0
			const fetch = vi.fn<typeof globalThis.fetch>(async () => {
				const attempt = ++calls
				const answer = succeeds && attempt === 3
				const chunks = [
					{
						choices: [
							{
								index: 0,
								delta: answer ? { content: 'OK' } : {},
								finish_reason: 'stop',
							},
						],
					},
					{
						choices: [],
						usage: { prompt_tokens: 10, completion_tokens: attempt },
					},
				]
				return new Response(
					`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`,
					{ headers: { 'content-type': 'text/event-stream' } },
				)
			})
			const result = await createTextStream({ fetch })(
				model,
				normalizeContext({
					messages: [{ role: 'user', content: 'Reply OK', timestamp: 0 }],
				}),
				{ apiKey: 'offline-placeholder' },
			).result()
			// Empty replies are resent up to the turn budget; success ends early.
			expect(calls).toBe(succeeds ? 3 : 3)
			expect(result.stopReason).toBe(succeeds ? 'stop' : 'error')
			if (!succeeds) expect(result.errorMessage).toContain('empty')
		},
	)

	it.each(smokeProfiles)(
		'runs the $format SDK against strict replay',
		async (profile) => {
			const underlying = format()
			const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
				if (profile.image) {
					const request = new Request(input, init)
					const payload = await request.clone().json()
					expect(payload.messages[0].content).toContainEqual({
						type: 'text',
						text: 'Briefly describe the attached image in one short sentence.',
					})
					expect(payload.messages[0].content).toContainEqual({
						type: 'image_url',
						image_url: { url: `data:image/png;base64,${profile.image.data}` },
					})
					return underlying(request)
				}
				return underlying(input, init)
			})
			await expect(
				testTextConnection(
					smokeConnection(profile, baseUrl, 'offline-placeholder'),
					{
						image: profile.image,
						fetch,
					},
				),
			).resolves.toMatchObject({ usage: { totalTokens: 13 } })
			expect(fetch).toHaveBeenCalledTimes(1)
		},
	)

	it('suggests catalog context without overriding manual context or disabling unknown models', () => {
		const options = {
			...configured,
			compat: 'openai' as const,
			model: 'gemini-3.8-flash',
			contextWindow: null,
		}
		expect(suggestContextWindow(options)).toBeGreaterThan(4096)
		expect(buildTextModel(options)).toMatchObject({
			provider: 'openai',
			baseUrl: 'https://relay.invalid/v1',
			contextWindow: suggestContextWindow(options),
		})
		expect(
			buildTextModel({ ...options, contextWindow: 8192 }).contextWindow,
		).toBe(8192)
		expect(
			suggestContextWindow({ ...options, model: 'fixture-private' }),
		).toBeNull()
		expect(() =>
			buildTextModel({ ...options, model: 'fixture-private' }),
		).toThrow(/context window/)
		expect(() =>
			buildTextModel({ ...options, baseUrl: 'file:///tmp/key' }),
		).toThrow(/endpoint/)
		expect(buildTextModel({ ...options, compat: 'qwen' }).compat).toMatchObject(
			{ maxTokensField: 'max_tokens' },
		)
	})

	it.each([
		['auth', 'auth'],
		['missing', 'not_found'],
		['moderation', 'moderation'],
	])('maps %s without retry', async (fixture, code) => {
		const fetch = vi.fn(format())
		await expect(
			testTextConnection(
				{ ...configured, model: `fixture-${fixture}` },
				{ fetch, image: chat.image },
			),
		).rejects.toMatchObject({ code })
		expect(fetch).toHaveBeenCalledTimes(1)
	})

	it.each(['gemini-3.8-flash', 'deepseek-v4.1-flash', 'devin-swe-2-1'])(
		'omits unsupported Responses reasoning effort for %s',
		async (model) => {
			const message = {
				id: 'msg_fixture',
				type: 'message',
				role: 'assistant',
				status: 'completed',
				content: [{ type: 'output_text', text: 'OK', annotations: [] }],
			}
			const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
				const body = await new Request(input, init).json()
				if (body.reasoning?.effort === 'none') {
					return Response.json(
						{ error: { code: 'invalid_value', message: 'Unsupported effort' } },
						{ status: 400 },
					)
				}
				const events = [
					{ type: 'response.output_item.done', item: message, output_index: 0 },
					{
						type: 'response.completed',
						response: {
							id: 'resp_fixture',
							status: 'completed',
							output: [message],
						},
					},
				]
				return new Response(
					events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
					{ headers: { 'content-type': 'text/event-stream' } },
				)
			})
			await expect(
				testTextConnection(
					{
						...configured,
						format: 'openai-responses',
						compat: 'openai',
						model,
					},
					{ fetch },
				),
			).resolves.toHaveProperty('usage')
			expect(fetch).toHaveBeenCalledOnce()
		},
	)

	it.each([
		['header-retry', 3, 13],
		['temporary', 2, 13],
		['empty', 2, 26],
	])('recovers the %s sequence', async (fixture, calls, totalTokens) => {
		const fetch = vi.fn(format())
		await expect(
			testTextConnection(
				{ ...configured, model: `fixture-${fixture}` },
				{ fetch, image: chat.image },
			),
		).resolves.toMatchObject({ usage: { totalTokens } })
		expect(fetch).toHaveBeenCalledTimes(calls)
	})

	it.each(['midcut', 'disconnect'] as const)(
		'restarts a stream once after %s',
		async (fault) => {
			const fetch = vi.fn(format()).mockImplementationOnce(format({ fault }))
			await expect(
				testTextConnection(configured, { fetch, image: chat.image }),
			).resolves.toMatchObject({ usage: { totalTokens: 13 } })
			expect(fetch).toHaveBeenCalledTimes(2)
		},
	)

	it.each([{ maxTokens: 16_000, delayMs: 120_000, stops: true }])(
		'waits for delayed headers within the deadline for $maxTokens output tokens',
		async ({ maxTokens, delayMs, stops }) => {
			vi.useFakeTimers()
			try {
				const { promise: started, resolve: start } =
					Promise.withResolvers<void>()
				const chunk = {
					choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }],
				}
				const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
					const request = new Request(input, init)
					const { signal } = request
					return new Promise((resolve, reject) => {
						const timer = setTimeout(() => {
							resolve(
								new Response(
									`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`,
									{ headers: { 'content-type': 'text/event-stream' } },
								),
							)
						}, delayMs)
						signal.addEventListener(
							'abort',
							() => {
								clearTimeout(timer)
								reject(signal.reason)
							},
							{ once: true },
						)
						start()
					})
				})
				const model = buildTextModel({
					...configured,
					model: 'fixture-header-deadline',
					contextWindow: 65_536,
					maxOutputTokens: 32_000,
				})
				const result = createTextStream({ fetch, turnRetries: 0 })(
					model,
					normalizeContext({
						messages: [
							{
								role: 'user',
								content: 'Reply with OK.',
								timestamp: 0,
							},
						],
					}),
					{ apiKey: configured.apiKey, maxTokens },
				).result()
				await started
				await vi.advanceTimersByTimeAsync(delayMs)
				if (stops)
					expect(await result).toMatchObject({
						stopReason: 'stop',
						content: [{ type: 'text', text: 'OK' }],
					})
				else
					expect(await result).toMatchObject({
						stopReason: 'error',
						errorMessage: expect.stringMatching(/^\[network\]/),
					})
			} finally {
				vi.useRealTimers()
			}
		},
	)

	it('reports exhausted disconnects as network errors after two retries', async () => {
		const fetch = vi.fn(format({ fault: 'disconnect' }))
		await expect(
			testTextConnection(configured, { fetch, image: chat.image }),
		).rejects.toMatchObject({ code: 'network' })
		expect(fetch).toHaveBeenCalledTimes(3)
	})

	it('attributes idle aborts to the watchdog and retries twice', async () => {
		const fetch = vi.fn(format({ delayMs: 100 }))
		await expect(
			testTextConnection(configured, { fetch, image: chat.image, idleMs: 5 }),
		).rejects.toMatchObject({
			code: 'network',
			message: expect.stringContaining('watchdog'),
		})
		expect(fetch).toHaveBeenCalledTimes(3)
	})

	it('maps an Anthropic sensitive stop to moderation without retrying', async () => {
		const events = [
			{
				type: 'message_start',
				message: {
					id: 'msg_fixture',
					role: 'assistant',
					content: [],
					usage: { input_tokens: 12 },
				},
			},
			{
				type: 'message_delta',
				delta: { stop_reason: 'sensitive' },
				usage: { output_tokens: 0 },
			},
			{ type: 'message_stop' },
		]
		const fetch = vi.fn<typeof globalThis.fetch>(
			async () =>
				new Response(
					events
						.map(
							(event) =>
								`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
						)
						.join(''),
					{ headers: { 'content-type': 'text/event-stream' } },
				),
		)
		await expect(
			testTextConnection(
				smokeConnection(smokeProfiles[2], baseUrl, 'offline-placeholder'),
				{ fetch },
			),
		).rejects.toMatchObject({ code: 'moderation' })
		expect(fetch).toHaveBeenCalledOnce()
	})

	it('does not send an already-cancelled request', async () => {
		const fetch = vi.fn(format())
		await expect(
			testTextConnection(configured, {
				fetch,
				signal: AbortSignal.abort(),
				image: chat.image,
			}),
		).rejects.toMatchObject({ code: 'cancelled' })
		expect(fetch).not.toHaveBeenCalled()
	})

	it('does not retry user cancellation during a slow stream', async () => {
		const controller = new AbortController()
		const replay = format({ delayMs: 100 })
		const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
			const response = await replay(input, init)
			setTimeout(() => controller.abort(), 5)
			return response
		})
		await expect(
			testTextConnection(configured, {
				fetch,
				signal: controller.signal,
				image: chat.image,
			}),
		).rejects.toMatchObject({ code: 'cancelled' })
		expect(fetch).toHaveBeenCalledTimes(1)
	})

	it('cancels during a real pi agent tool loop without another provider turn', async () => {
		const provider = registerFauxProvider({
			api: 'm0-text-faux',
			provider: 'm0-text-faux',
		})
		const entered = Promise.withResolvers<void>()
		const cancelled = vi.fn()
		try {
			provider.setResponses([
				fauxAssistantMessage(fauxToolCall('wait', {}), {
					stopReason: 'toolUse',
				}),
			])
			const agent = new Agent({
				streamFn: createTextStream(),
				initialState: {
					model: provider.getModel(),
					tools: [
						{
							name: 'wait',
							label: 'Wait',
							description: 'Wait inside the tool loop',
							parameters: obj({}),
							async execute(_id, _args, signal) {
								entered.resolve()
								await new Promise<void>((resolve) =>
									signal?.addEventListener(
										'abort',
										() => {
											cancelled()
											resolve()
										},
										{ once: true },
									),
								)
								signal?.throwIfAborted()
								return { content: [], details: undefined }
							},
						},
					],
				},
			})
			const done = agent.prompt('Call the wait tool')
			expect(
				await Promise.race([
					entered.promise.then(() => true),
					done.then(() => false),
				]),
			).toBe(true)
			agent.abort()
			await done
			expect(cancelled).toHaveBeenCalledOnce()
			expect(provider.state.callCount).toBe(1)
		} finally {
			provider.unregister()
		}
	})

	it('lets pi Agent reject a tool call truncated at the token limit', async () => {
		const provider = registerFauxProvider({
			api: 'm0-text-truncated',
			provider: 'm0-text-truncated',
		})
		const execute = vi.fn(async () => ({ content: [], details: undefined }))
		try {
			provider.setResponses([
				fauxAssistantMessage(fauxToolCall('check', {}), {
					stopReason: 'length',
				}),
				fauxAssistantMessage('OK'),
			])
			const agent = new Agent({
				streamFn: createTextStream({ turnRetries: 0 }),
				initialState: {
					model: provider.getModel(),
					tools: [
						{
							name: 'check',
							label: 'Check',
							description: 'Check the supplied arguments',
							parameters: obj({}),
							execute,
						},
					],
				},
			})
			await agent.prompt('Call the check tool')
			expect(execute).not.toHaveBeenCalled()
			expect(provider.state.callCount).toBe(2)
			expect(agent.state.messages).toContainEqual(
				expect.objectContaining({
					role: 'toolResult',
					isError: true,
					content: [
						expect.objectContaining({
							text: expect.stringContaining('may be truncated'),
						}),
					],
				}),
			)
		} finally {
			provider.unregister()
		}
	})

	it('terminates persistent reasoning-only checkpoint replies within the turn budget', async () => {
		const scratch = await mkdtemp(join(tmpdir(), 'novelive-m0-checkpoint-'))
		try {
			const model = buildTextModel({
				...configured,
				model: 'devin-swe-2-1',
				contextWindow: 1_000_000,
				maxOutputTokens: 16_000,
			})
			// Reasoning-only replies, each with distinct thinking content:
			// checkpoint rows are keyed by request hash plus body content, and
			// rejecting one row rejects every row with identical bytes — a
			// production checkpoint directory holds distinct paid replies, so
			// the seed must too.
			let seed = 0
			const reasoningOnly = () => {
				seed++
				const chunks = [
					{
						choices: [
							{ index: 0, delta: { reasoning_content: `Thinking ${seed}` } },
						],
					},
					{
						choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
					},
					{
						choices: [],
						usage: {
							prompt_tokens: 7,
							completion_tokens: 5,
							completion_tokens_details: { reasoning_tokens: 5 },
						},
					},
				]
				return `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`
			}
			// Record the checkpoint rows up front with a plain record-mode
			// fetch: the checkpoint replay wrapper dedups repeated requests, so
			// seeding through it cannot create the duplicate rows a sequence of
			// paid replies would leave in a production checkpoint directory.
			const recorder = createReplayFetch({
				mode: 'record',
				directory: join(scratch, 'checkpoint'),
				fetch: async () =>
					new Response(reasoningOnly(), {
						headers: { 'content-type': 'text/event-stream' },
					}),
			})
			const bodyFor = (tokens: number) =>
				JSON.stringify({
					model: 'devin-swe-2-1',
					messages: [{ role: 'user', content: 'Reply OK' }],
					max_completion_tokens: tokens,
					stream: true,
					stream_options: { include_usage: true },
					store: false,
				})
			const preflight = (tokens: number) =>
				new Request('https://relay.invalid/v1/chat/completions', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: bodyFor(tokens),
				})
			// One row per billable reply the unbounded loop would have consumed:
			// the initial 8000-token request, then the raise to 16000 plus the
			// reject resends at the same cap.
			for (const [tokens, count] of [
				[8_000, 1],
				[16_000, 4],
			] as const)
				for (let index = 0; index < count; index++)
					await (await recorder(preflight(tokens))).text()
			// The production shape: no replay mode, only a checkpoint directory.
			// The checkpoint chain internally records with reuseRecorded, so
			// seeded rows serve as rejectable checkpoints and rejections are
			// honored — replay mode never consults the rejection set at all.
			let pendingSave: (() => Promise<void>) | undefined
			const recording = createReplayFetch({
				// Explicit mode: the strict test environment disables the
				// checkpoint machinery through usesReplyCheckpoint otherwise;
				// 'record' is what the checkpoint chain runs in production.
				mode: 'record',
				checkpointDirectory: join(scratch, 'checkpoint'),
				fetch: async () =>
					new Response(reasoningOnly(), {
						headers: { 'content-type': 'text/event-stream' },
					}),
				// No spend guard here, so nothing marks usage settlement; the
				// marker declares the reply checkpointable, matching what the
				// production spend path establishes asynchronously once usage is
				// observed.
				checkpointResponse: () => true,
				onCheckpointReply: (save) => {
					pendingSave = save
				},
			})
			let calls = 0
			const counting = vi.fn<typeof globalThis.fetch>(async (input, init) => {
				calls++
				return recording(input, init)
			})
			const result = await createTextStream({
				fetch: counting,
				// Persisting the consumed reply before the reasoning resend is the
				// production wiring (writing/request.ts saveReply): without it the
				// resend races the asynchronous checkpoint write and pays upstream
				// for a reply that would have been reuseable.
				onReasoningRetry: async () => {
					await pendingSave?.()
				},
			})(
				model,
				normalizeContext({
					messages: [{ role: 'user', content: 'Reply OK', timestamp: 0 }],
				}),
				{ apiKey: 'offline-placeholder', maxTokens: 8_000 },
			).result()
			// 1 initial + 1 budget-raise resend + 2 checkpoint-reject resends
			// (the default turn budget) — then the run fails instead of looping.
			expect(calls).toBe(4)
			expect(result.stopReason).toBe('error')
			expect(textResultError(result, 'Model error').code).toBe(
				'reasoning_limit',
			)
			// Billed usage is never rolled back: every reasoning-only reply
			// billed 12 tokens, and the terminal error carries their sum across
			// all four attempts (the resends replay checkpointed bytes, but the
			// usage they represent was billed upstream once per dispatched
			// request — the transport cannot know a replay served it, so
			// accounting counts every consumed reply).
			expect(result.usage.input).toBe(28)
			expect(result.usage.output).toBe(20)
		} finally {
			await rm(scratch, { recursive: true, force: true })
		}
	})

	it('classifies provider context-overflow rejections as context_limit', async () => {
		const model = buildTextModel({
			...configured,
			model: 'devin-swe-2-1',
			contextWindow: 32_768,
		})
		const fetch = vi.fn<typeof globalThis.fetch>(async () =>
			Response.json(
				{
					error: {
						code: 'context_length_exceeded',
						message:
							"Requested token count exceeds the model's maximum context length of 32768 tokens",
					},
				},
				{ status: 400 },
			),
		)
		const result = await createTextStream({ fetch, turnRetries: 0 })(
			model,
			normalizeContext({
				messages: [{ role: 'user', content: 'Reply OK', timestamp: 0 }],
			}),
			{ apiKey: 'offline-placeholder' },
		).result()
		expect(textResultError(result, 'Model error').code).toBe('context_limit')
		expect(result.errorMessage).toMatch(
			/^\[context_limit\] Model context window exceeded: /,
		)
		expect(fetch).toHaveBeenCalledOnce()
	})

	it('leaves non-overflow 400 rejections classified as invalid_config', async () => {
		const model = buildTextModel({
			...configured,
			model: 'devin-swe-2-1',
			contextWindow: 32_768,
		})
		const fetch = vi.fn<typeof globalThis.fetch>(async () =>
			Response.json(
				{ error: { code: 'invalid_value', message: 'Unsupported parameter' } },
				{ status: 400 },
			),
		)
		const result = await createTextStream({ fetch, turnRetries: 0 })(
			model,
			normalizeContext({
				messages: [{ role: 'user', content: 'Reply OK', timestamp: 0 }],
			}),
			{ apiKey: 'offline-placeholder' },
		).result()
		expect(textResultError(result, 'Model error').code).toBe('invalid_config')
	})
})
