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
	catalogCapabilities,
	createTextStream,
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
const visionConfigured = { ...configured, vision: true }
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
	it('uses catalog output limits and bounds private-model slots by their configured cap', () => {
		const gemini = buildTextModel(configured)
		expect(gemini.maxTokens).toBe(64_000)
		const privateModel = {
			...configured,
			model: 'devin-swe-2-1',
			contextWindow: 32_768,
		}
		expect(buildTextModel(privateModel).maxTokens).toBe(32_768)
		expect(
			buildTextModel({ ...privateModel, maxOutputTokens: 12_000 }).maxTokens,
		).toBe(12_000)
	})

	it.each([
		['length', false, 16_000, undefined],
		['stop', false, 16_000, undefined],
		['length', true, 16_000, undefined],
		['length', true, 12_000, 20_000],
	] as const)(
		'resends reasoning-only %s within the model ceiling (answer: %s, model cap: %s, caller cap: %s)',
		async (finish, succeeds, maxOutputTokens, outputLimit) => {
			const model = buildTextModel({
				...configured,
				model: 'devin-swe-2-1',
				contextWindow: 1_000_000,
				maxOutputTokens,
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
				{ apiKey: 'offline-placeholder', maxTokens: 8_000, outputLimit },
			)
			for await (const event of stream) events.push(event.type)
			const result = await stream.result()
			expect(budgets).toEqual([8_000, maxOutputTokens])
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
					{
						...smokeConnection(profile, baseUrl, 'offline-placeholder'),
						...(profile.image ? { vision: true } : {}),
					},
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
		const catalogWindow = catalogCapabilities(options)?.contextWindow
		expect(catalogWindow).toBeGreaterThan(4096)
		expect(buildTextModel(options)).toMatchObject({
			provider: 'openai',
			baseUrl: 'https://relay.invalid/v1',
			contextWindow: catalogWindow,
		})
		expect(
			buildTextModel({ ...options, contextWindow: 8192 }).contextWindow,
		).toBe(8192)
		// Catalog capabilities are the explicit declaration surface behind
		// model.suggestCatalogCapabilities: whitelisted vision models report
		// vision, non-catalog models report null so callers fall back to
		// user-declared config instead of name guessing.
		expect(catalogCapabilities(options)).toEqual({
			contextWindow: catalogWindow,
			vision: true,
		})
		expect(
			catalogCapabilities({ ...options, model: 'offline-private' }),
		).toBeNull()
		expect(
			buildTextModel({ ...options, model: 'offline-private' }),
		).toMatchObject({
			contextWindow: 262_144,
			maxTokens: 65_536,
		})
		expect(() =>
			buildTextModel({ ...options, baseUrl: 'file:///tmp/key' }),
		).toThrow('invalid_config:problem=missing_url:role=-:slot=-')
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
				{ ...visionConfigured, model: `offline-${fixture}` },
				{ fetch, image: chat.image },
			),
		).rejects.toMatchObject({ code })
		expect(fetch).toHaveBeenCalledTimes(1)
	})

	it('92 · pi serializes supported effort and off per wire format, never a stale effort', async () => {
		const send = async (overrides: Partial<typeof configured>) => {
			let body: unknown
			const fetch: typeof globalThis.fetch = async (input, init) => {
				body = await new Request(input, init).json()
				return Response.json(
					{ error: { message: 'unauthorized' } },
					{ status: 401 },
				)
			}
			await expect(
				testTextConnection({ ...configured, ...overrides }, { fetch }),
			).rejects.toMatchObject({ code: 'auth' })
			return body
		}
		const chat = { model: 'gpt-5.5', thinkingLevel: 'off' } as const
		expect(await send({ model: chat.model })).not.toHaveProperty(
			'reasoning_effort',
		)
		expect(await send({ ...chat, thinkingLevel: 'max' })).not.toHaveProperty(
			'reasoning_effort',
		)
		expect(await send(chat)).toHaveProperty('reasoning_effort', 'none')
		expect(
			await send({ model: 'qwen/qwen3.6-27b', thinkingLevel: 'high' }),
		).toHaveProperty('reasoning_effort', 'default')
		expect(
			await send({
				model: 'gpt-4o',
				thinkingLevel: 'high',
				thinkingLevels: ['high'],
			}),
		).not.toHaveProperty('reasoning_effort')
		const responses = {
			format: 'openai-responses',
			model: 'private-proxy',
		} as const
		expect(
			await send({
				...responses,
				thinkingLevels: ['max'],
				thinkingLevel: 'max',
			}),
		).toHaveProperty('reasoning.effort', 'max')
		expect(
			await send({
				...responses,
				thinkingLevels: ['max'],
				thinkingLevel: 'off',
			}),
		).toHaveProperty('reasoning.effort', 'none')
		expect(
			await send({
				format: 'openai-responses',
				model: 'deepseek-v4.1-flash',
				thinkingLevel: 'off',
			}),
		).not.toHaveProperty('reasoning')
		const messages = {
			format: 'anthropic-messages',
			model: 'claude-opus-4-8',
		} as const
		expect(await send({ ...messages, thinkingLevel: 'max' })).toHaveProperty(
			'output_config.effort',
			'max',
		)
		expect(await send({ ...messages, thinkingLevel: 'off' })).toHaveProperty(
			'thinking.type',
			'disabled',
		)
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
				{ ...visionConfigured, model: `offline-${fixture}` },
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
				testTextConnection(visionConfigured, { fetch, image: chat.image }),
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
					model: 'offline-header-deadline',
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
			testTextConnection(visionConfigured, { fetch, image: chat.image }),
		).rejects.toMatchObject({ code: 'network' })
		expect(fetch).toHaveBeenCalledTimes(3)
	})

	it('attributes idle aborts to the watchdog and retries twice', async () => {
		const fetch = vi.fn(format({ delayMs: 100 }))
		await expect(
			testTextConnection(visionConfigured, {
				fetch,
				image: chat.image,
				idleMs: 5,
			}),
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
			testTextConnection(visionConfigured, {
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
			testTextConnection(visionConfigured, {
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

	it('sends long cacheRetention when compat supports it and degrades to short otherwise', async () => {
		const bodies: Record<string, unknown>[] = []
		const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
			bodies.push(JSON.parse(String(init?.body ?? '{}')))
			return new Response(
				'data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
				{ headers: { 'content-type': 'text/event-stream' } },
			)
		})
		const base = buildTextModel({
			...configured,
			model: 'devin-swe-2-1',
			contextWindow: 32_768,
		})
		// Long-retention support is an explicit capability declaration on the
		// model compat — the only source after endpoint/model-name sniffing was
		// removed — so both cases pin it directly.
		const supported = {
			...base,
			compat: { ...base.compat, supportsLongCacheRetention: true },
		}
		const unsupported = {
			...base,
			compat: { ...base.compat, supportsLongCacheRetention: false },
		}
		for (const model of [supported, unsupported]) {
			await createTextStream({ fetch, turnRetries: 0 })(
				model,
				normalizeContext({
					messages: [{ role: 'user', content: 'Reply OK', timestamp: 0 }],
				}),
				{ apiKey: 'offline-placeholder', cacheRetention: 'long' },
			).result()
		}
		expect(bodies).toHaveLength(2)
		expect(bodies[0].prompt_cache_retention).toBe('24h')
		expect(bodies[1].prompt_cache_retention).toBeUndefined()
	})

	it('sets image input modality strictly from config.vision without forcing', () => {
		// Catalog model gemini-3.8-flash supports images in pi-ai catalog, but
		// buildTextModel must only enable image input when config.vision is true.
		expect(buildTextModel(configured).input).toEqual(['text'])
		expect(buildTextModel({ ...configured, vision: false }).input).toEqual([
			'text',
		])
		expect(buildTextModel({ ...configured, vision: true }).input).toEqual([
			'text',
			'image',
		])
	})
})
