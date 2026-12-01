import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
	registerFauxProvider,
	streamSimple,
} from '@earendil-works/pi-ai/compat'
import {
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux'
import { arr, obj, str, unsafe } from '@earendil-works/pi-schema'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
	type AgentContext,
	type AgentSpec,
	runAgent,
	runStructured,
	stubOldToolResults,
} from '../../packages/creator/src/agent/index.js'
import { estimatedInputTokens } from '../../packages/creator/src/agent/input-budget'
import * as journal from '../../packages/creator/src/agent/journal.js'
import { initialAgentPayloadBudget } from '../../packages/creator/src/agent/kernel.js'
import { estimateMessagesTokens } from '../../packages/creator/src/agent/message-tokens'
import { evidencePage } from '../../packages/creator/src/chat/evidence-page'
import {
	openProjectDatabase,
	projectDatabaseVersion,
} from '../../packages/creator/src/project/database.js'
import * as usage from '../../packages/creator/src/usage/index.js'

type Output = {
	summary: string
	characters: {
		name: string
		aliases: string[]
		description: string
		evidence: string[]
	}[]
}

const characterSchema = obj({
	name: str(),
	aliases: arr(str()),
	description: str(),
	evidence: arr(str()),
})

const outputSchema = obj({
	summary: str(),
	characters: arr(characterSchema),
})

const validArgs: Output = {
	summary: '章节摘要',
	characters: [
		{
			name: '张三',
			aliases: ['三哥'],
			description: '主角',
			evidence: ['p0001'],
		},
	],
}

const paragraphs = new Set(['p0001', 'p0002'])

function makeSpec(
	overrides: Partial<AgentSpec<{ chapter: string }, Output>> = {},
): AgentSpec<{ chapter: string }, Output> {
	return {
		prompt: { id: 'preview.chapter', version: 1 },
		role: 'fast',
		finishTool: {
			name: 'submit_preview',
			description: 'Submit the chapter preview',
		},
		system: () => [{ title: 'role', body: 'You are the preview organizer.' }],
		context: () => [{ type: 'text', text: '第一章正文……' }],
		task: () => 'Extract the preview.',
		tools: [],
		output: outputSchema,
		verifierVersion: '1',
		verify: (output) => {
			const rejected: { item: unknown; pointer: string; reason: string }[] = []
			output.characters.forEach((character, index) => {
				for (const id of character.evidence) {
					if (!paragraphs.has(id))
						rejected.push({
							item: character,
							pointer: `/characters/${index}`,
							reason: `evidence paragraph ${id} does not exist`,
						})
				}
			})
			if (rejected.length === 0) return { accepted: output, rejected: [] }
			return {
				accepted: {
					...output,
					characters: output.characters.filter(
						(_, index) =>
							!rejected.some((item) => item.pointer === `/characters/${index}`),
					),
				},
				rejected,
			}
		},
		budget: { turns: 4, softAt: 3 },
		onExhausted: 'finalize',
		scope: { workId: 'w1', stage: 'preview', key: 'preview:ch01' },
		...overrides,
	}
}

type Faux = ReturnType<typeof registerFauxProvider>

function ctxFor(
	provider: Faux,
	extras: Partial<AgentContext> = {},
): AgentContext {
	return {
		model: provider.getModel(),
		stream: (model, context, options) =>
			streamSimple(model, context, options as never),
		...extras,
	}
}

function openDb(directory: string): DatabaseSync {
	return openProjectDatabase(join(directory, 'project.db'), true)
}

function seedWork(
	db: DatabaseSync,
	workId = 'w1',
	queuePos = 1,
	status = 'active',
) {
	db.prepare(
		`INSERT INTO work (work_id, title, queue_pos, status, created_at)
		 VALUES (?, '测试作品', ?, ?, 1)`,
	).run(workId, queuePos, status)
}

describe('agent kernel', () => {
	let directory: string
	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), 'agrt-agent-'))
	})
	afterEach(async () => {
		await rm(directory, { recursive: true, force: true })
	})

	it('does not call the provider when initial evidence cannot fit', async () => {
		const provider = registerFauxProvider({ api: 'agrt-context-limit' })
		try {
			provider.setResponses([
				fauxAssistantMessage(fauxToolCall('submit_preview', validArgs), {
					stopReason: 'toolUse',
				}),
			])
			const ctx = ctxFor(provider)
			const requests: string[] = []
			await expect(
				runStructured(
					makeSpec({
						context: () => [
							{ type: 'text', text: `p0001: ${'原文'.repeat(20_000)}` },
						],
					}),
					{ chapter: 'ch01' },
					{
						...ctx,
						model: { ...ctx.model, contextWindow: 4096 },
						stream(model, context, options) {
							requests.push(JSON.stringify(context.messages))
							return ctx.stream(model, context, options)
						},
					},
				),
			).rejects.toMatchObject({ code: 'context_limit' })
			expect(requests).toEqual([])
			expect(provider.state.callCount).toBe(0)
		} finally {
			provider.unregister()
		}
	})

	it('bounds a batch of recent results without breaking tool call pairing', async () => {
		const provider = registerFauxProvider({ api: 'agrt-tool-result-limit' })
		try {
			const ids = ['first', 'second', 'third']
			const read = {
				name: 'read_note',
				label: 'read_note',
				description: 'Read a long note',
				parameters: obj({ id: str() }),
				execute: async () => ({
					content: [{ type: 'text' as const, text: '证据'.repeat(20_000) }],
					details: undefined,
				}),
			}
			provider.setResponses([
				fauxAssistantMessage(
					ids.map((id) => fauxToolCall('read_note', { id }, { id })),
					{ stopReason: 'toolUse' },
				),
				(context) => {
					const results = context.messages.filter(
						(message) => message.role === 'toolResult',
					)
					const sizes = results.map(({ content }) =>
						content.reduce(
							(tokens, block) =>
								tokens +
								(block.type === 'text' ? estimatedInputTokens(block.text) : 0),
							0,
						),
					)
					expect(results.map(({ toolCallId }) => toolCallId).sort()).toEqual(
						[...ids].sort(),
					)
					// The window-derived allowance is the only quota: with a 4096
					// window each 证据-note measures tens of thousands of tokens, so
					// every result shrinks into the allowance and the omission is marked.
					expect(Math.max(...sizes)).toBeLessThanOrEqual(4096)
					expect(
						results.some(({ content }) =>
							content.some(
								(block) =>
									block.type === 'text' &&
									block.text.includes('[context limited'),
							),
						),
					).toBe(true)
					return fauxAssistantMessage(
						fauxToolCall('submit_preview', validArgs),
						{ stopReason: 'toolUse' },
					)
				},
			])
			const ctx = ctxFor(provider)
			const result = await runAgent(
				makeSpec({ tools: [read] }),
				{ chapter: 'ch01' },
				{ ...ctx, model: { ...ctx.model, contextWindow: 4096 } },
			)
			expect(result.status).toBe('ok')
		} finally {
			provider.unregister()
		}
	})

	it('does not forward a cursor that skips clipped evidence', async () => {
		const provider = registerFauxProvider({ api: 'agrt-atomic-evidence' })
		try {
			const read = (id: string) =>
				evidencePage('source', ['work', id], 'source text. '.repeat(600))
			provider.setResponses([
				fauxAssistantMessage(
					['first', 'second', 'third', 'fourth'].map((id) =>
						fauxToolCall('read_source', { id }, { id }),
					),
					{ stopReason: 'toolUse' },
				),
				(context) => {
					const results = context.messages.filter(
						(message) => message.role === 'toolResult',
					)
					expect(results.map(({ toolCallId }) => toolCallId)).toEqual([
						'first',
						'second',
						'third',
						'fourth',
					])
					expect(results[0].content).toEqual([
						{ type: 'text', text: expect.stringContaining('[context limited') },
					])
					expect(JSON.stringify(results[0].content)).not.toContain('ev:')
					expect(results.at(-1)?.content).toEqual(read('fourth').content)
					return fauxAssistantMessage(
						fauxToolCall('submit_preview', validArgs),
						{ stopReason: 'toolUse' },
					)
				},
			])
			const ctx = ctxFor(provider)
			const result = await runAgent(
				makeSpec({
					tools: [
						{
							name: 'read_source',
							label: 'Read source',
							description: 'Read a source page',
							parameters: obj({ id: str() }),
							execute: async (_id, params) =>
								read((params as { id: string }).id),
						},
					],
				}),
				{ chapter: 'ch01' },
				{ ...ctx, model: { ...ctx.model, contextWindow: 4096 } },
			)
			expect(result.status).toBe('ok')
		} finally {
			provider.unregister()
		}
	})

	it.each([
		['mandatory instructions', { task: () => '任务'.repeat(2000) }],
		[
			'required initial context',
			{
				context: () => [{ type: 'text' as const, text: '证据'.repeat(2000) }],
			},
		],
	] as const)(
		'does not call the provider when %s cannot fit',
		async (_name, spec) => {
			const provider = registerFauxProvider({ api: 'agrt-fixed-overflow' })
			try {
				const ctx = ctxFor(provider)
				await expect(
					runAgent(
						makeSpec(spec),
						{ chapter: 'ch01' },
						{
							...ctx,
							model: { ...ctx.model, contextWindow: 1024 },
						},
					),
				).rejects.toMatchObject({ code: 'context_limit' })
				expect(provider.state.callCount).toBe(0)
			} finally {
				provider.unregister()
			}
		},
	)

	it('accepts a finish call that passes verification', async () => {
		const provider = registerFauxProvider({ api: 'agrt-accept' })
		try {
			provider.setResponses([
				fauxAssistantMessage(fauxToolCall('submit_preview', validArgs), {
					stopReason: 'toolUse',
				}),
			])
			const result = await runAgent(
				makeSpec(),
				{ chapter: 'ch01' },
				ctxFor(provider),
			)
			expect(result.status).toBe('ok')
			if (result.status === 'ok') expect(result.value).toEqual(validArgs)
			expect(provider.state.callCount).toBe(1)
		} finally {
			provider.unregister()
		}
	})

	it('fits input and caps provider output to the model limit when a preset requests more', async () => {
		const provider = registerFauxProvider({ api: 'agrt-model-output-limit' })
		try {
			provider.setResponses([
				fauxAssistantMessage(fauxToolCall('submit_preview', validArgs), {
					stopReason: 'toolUse',
				}),
			])
			const ctx = ctxFor(provider)
			const model = { ...ctx.model, contextWindow: 16_384, maxTokens: 512 }
			const input = { chapter: 'ch01' }
			const budget = { turns: 4, softAt: 3, outputTokens: 4096 }
			const spec = makeSpec({ budget })
			let request: { maxTokens?: number; outputLimit?: number } | undefined
			const result = await runAgent(spec, input, {
				...ctx,
				model,
				stream: (model, context, options) => {
					request = options
					return ctx.stream(model, context, options)
				},
			})
			expect(result.status).toBe('ok')
			expect(request).toMatchObject({ maxTokens: 512, outputLimit: 512 })
			expect(initialAgentPayloadBudget(spec, input, model)).toBe(
				initialAgentPayloadBudget(
					{ ...spec, budget: { ...budget, outputTokens: 512 } },
					input,
					model,
				),
			)
		} finally {
			provider.unregister()
		}
	})

	it('reports a finish parse failure to the model and accepts its retry', async () => {
		const provider = registerFauxProvider({ api: 'agrt-finish-parse' })
		try {
			// Pi's first parse wraps the scalar twice; the kernel's parse wraps it
			// once more, violating the schema's limit of two levels of nesting.
			const output = obj({
				values: unsafe({
					$id: 'urn:novelive:finish-values',
					items: { $ref: 'urn:novelive:finish-values' },
					not: {
						type: 'array',
						contains: { type: 'array', contains: { type: 'array' } },
					},
				}),
			})
			const corrected = { values: [] }
			let feedback: unknown
			const responses: FauxResponseFactory[] = [
				() =>
					fauxAssistantMessage(
						fauxToolCall('submit_preview', { values: 'entry' }),
						{ stopReason: 'toolUse' },
					),
				(context) => {
					feedback = context.messages.find(
						(message) => message.role === 'toolResult',
					)
					return fauxAssistantMessage(
						fauxToolCall('submit_preview', corrected),
						{ stopReason: 'toolUse' },
					)
				},
			]
			provider.setResponses(responses)
			const result = await runAgent(
				{
					...makeSpec(),
					output,
					verify: undefined,
					verifyReadEvidence: undefined,
				},
				{ chapter: 'ch01' },
				ctxFor(provider),
			)
			expect(feedback).toMatchObject({
				toolName: 'submit_preview',
				isError: true,
				content: [
					{
						type: 'text',
						text: expect.stringMatching(/resubmit[\s\S]*\/values/i),
					},
				],
			})
			expect(result).toMatchObject({ status: 'ok', value: corrected })
			expect(provider.state.callCount).toBe(2)
		} finally {
			provider.unregister()
		}
	})

	it('rejects invalid items per-item and accepts the rest on resubmission', async () => {
		const provider = registerFauxProvider({ api: 'agrt-per-item' })
		try {
			const bad: Output = {
				summary: '章节摘要',
				characters: [
					{
						name: '张三',
						aliases: [],
						description: '主角',
						evidence: ['p0001'],
					},
					{
						name: '不存在',
						aliases: [],
						description: '幽灵',
						evidence: ['p9999'],
					},
				],
			}
			provider.setResponses([
				fauxAssistantMessage(fauxToolCall('submit_preview', bad), {
					stopReason: 'toolUse',
				}),
				fauxAssistantMessage(fauxToolCall('submit_preview', validArgs), {
					stopReason: 'toolUse',
				}),
			])
			const result = await runAgent(
				makeSpec(),
				{ chapter: 'ch01' },
				ctxFor(provider),
			)
			expect(result.status).toBe('ok')
			expect(provider.state.callCount).toBe(2)
			if (result.status === 'ok') {
				// The accepted part of the first attempt (张三) survives the merge.
				expect(result.value.characters.map((c) => c.name)).toContain('张三')
			}
		} finally {
			provider.unregister()
		}
	})

	it('discards the entire submission when the verifier throws and retries', async () => {
		const provider = registerFauxProvider({ api: 'agrt-verify-throw-retry' })
		try {
			const unverified = {
				...validArgs,
				summary: '未验证',
				characters: [{ ...validArgs.characters[0], name: '未验证角色' }],
			}
			provider.setResponses(
				[unverified, validArgs].map((args) =>
					fauxAssistantMessage(fauxToolCall('submit_preview', args), {
						stopReason: 'toolUse',
					}),
				),
			)
			const events: unknown[] = []
			const result = await runAgent(
				makeSpec({
					verify: (output) => {
						if (output.summary === unverified.summary)
							throw new Error('verification unavailable')
						return { accepted: output, rejected: [] }
					},
				}),
				{ chapter: 'ch01' },
				ctxFor(provider, {
					events: (event) => {
						if (event.kind === 'verify') events.push(event)
					},
				}),
			)
			expect(provider.state.callCount).toBe(2)
			expect(events).toMatchObject([
				{
					rejected: [
						{ pointer: '', reason: 'verify error: verification unavailable' },
					],
				},
				{ rejected: [] },
			])
			expect(result).toMatchObject({ status: 'ok', value: validArgs })
		} finally {
			provider.unregister()
		}
	})

	it('does not journal a partial result if every verification throws', async () => {
		const provider = registerFauxProvider({ api: 'agrt-verify-throw-exhaust' })
		const db = openDb(directory)
		try {
			seedWork(db)
			provider.setResponses(
				Array.from({ length: 3 }, () =>
					fauxAssistantMessage(fauxToolCall('submit_preview', validArgs), {
						stopReason: 'toolUse',
					}),
				),
			)
			const result = await runAgent(
				makeSpec({
					budget: { turns: 1, softAt: 1 },
					verify: () => {
						throw new Error('verification unavailable')
					},
				}),
				{ chapter: 'ch01' },
				ctxFor(provider, { db }),
			)
			expect(provider.state.callCount).toBe(3)
			expect(
				db
					.prepare(
						'SELECT status, result_json, unresolved_json FROM agent_run WHERE run_id = ?',
					)
					.get(result.runId),
			).toMatchObject({
				status: 'escalated',
				result_json: null,
				unresolved_json: JSON.stringify([
					{ pointer: '', reason: 'verify error: verification unavailable' },
				]),
			})
			expect(result.status).toBe('escalated')
		} finally {
			provider.unregister()
			db.close()
		}
	})

	it('allows accumulated results to exceed a per-submission array limit', async () => {
		const provider = registerFauxProvider({ api: 'agrt-merge-limit' })
		try {
			provider.setResponses(
				['首次提交', '再次提交'].map((summary) =>
					fauxAssistantMessage(
						fauxToolCall('submit_preview', { ...validArgs, summary }),
						{ stopReason: 'toolUse' },
					),
				),
			)
			const result = await runAgent(
				makeSpec({
					output: obj({
						summary: str(),
						characters: arr(characterSchema, { maxItems: 1 }),
					}),
					verify: (output) => ({
						accepted: output,
						rejected:
							output.summary === '首次提交'
								? [
										{
											item: output.summary,
											pointer: '/summary',
											reason: 'resubmit summary',
										},
									]
								: [],
					}),
				}),
				{ chapter: 'ch01' },
				ctxFor(provider),
			)
			expect(provider.state.callCount).toBe(2)
			expect(result).toMatchObject({
				status: 'ok',
				value: {
					summary: '再次提交',
					characters: [...validArgs.characters, ...validArgs.characters],
				},
			})
		} finally {
			provider.unregister()
		}
	})

	it('yields partial when the turn budget exhausts with an accepted item pending rejection', async () => {
		const provider = registerFauxProvider({ api: 'agrt-exhaust' })
		try {
			// Every finish call cites a nonexistent paragraph; verification always rejects.
			const bad: Output = {
				summary: '章节摘要',
				characters: [
					{
						name: '不存在',
						aliases: [],
						description: '幽灵',
						evidence: ['p9999'],
					},
				],
			}
			provider.setResponses(
				Array.from({ length: 12 }, () =>
					fauxAssistantMessage(fauxToolCall('submit_preview', bad), {
						stopReason: 'toolUse',
					}),
				),
			)
			const events: { kind: string }[] = []
			const result = await runAgent(
				makeSpec(),
				{ chapter: 'ch01' },
				{
					...ctxFor(provider),
					events: (event) => events.push(event),
				},
			)
			expect(['partial', 'escalated']).toContain(result.status)
			if (result.status === 'partial') {
				expect(result.unresolved.length).toBeGreaterThan(0)
			}
			expect(events.some((event) => event.kind === 'verify')).toBe(true)
		} finally {
			provider.unregister()
		}
	})

	it('forces finish after the turn budget via native tool choice', async () => {
		const provider = registerFauxProvider({ api: 'agrt-forced' })
		try {
			const seenToolChoices: unknown[] = []
			const factory: FauxResponseFactory = (_context, options) => {
				seenToolChoices.push(options?.toolChoice)
				// The model keeps replying prose past the turn budget; only the
				// kernel's forced tool choice can make it submit.
				if (options?.toolChoice === undefined)
					return fauxAssistantMessage('我还在思考……', { stopReason: 'stop' })
				return fauxAssistantMessage(fauxToolCall('submit_preview', validArgs), {
					stopReason: 'toolUse',
				})
			}
			provider.setResponses(Array.from({ length: 10 }, () => factory))
			const result = await runAgent(
				makeSpec({ budget: { turns: 3, softAt: 2 } }),
				{ chapter: 'ch01' },
				ctxFor(provider),
			)
			expect(result.status).toBe('ok')
			// At least one request carried a forced tool choice after the budget ran out.
			expect(seenToolChoices.some((choice) => choice !== undefined)).toBe(true)
		} finally {
			provider.unregister()
		}
	})

	it('reuses journal results for unchanged input and reruns when input changes', async () => {
		const db = openDb(directory)
		try {
			seedWork(db)
			const first = registerFauxProvider({ api: 'agrt-journal' })
			try {
				first.setResponses([
					fauxAssistantMessage(fauxToolCall('submit_preview', validArgs), {
						stopReason: 'toolUse',
					}),
				])
				const a = await runAgent(
					makeSpec(),
					{ chapter: 'ch01' },
					ctxFor(first, { db }),
				)
				expect(a.status).toBe('ok')
				expect(first.state.callCount).toBe(1)
			} finally {
				first.unregister()
			}
			// Same input: no model call at all.
			const second = registerFauxProvider({ api: 'agrt-journal' })
			try {
				second.setResponses([])
				const b = await runAgent(
					makeSpec(),
					{ chapter: 'ch01' },
					ctxFor(second, { db }),
				)
				expect(b.status).toBe('ok')
				expect(second.state.callCount).toBe(0)
				if (b.status === 'ok') expect(b.value).toEqual(validArgs)
			} finally {
				second.unregister()
			}
			// Changed input invalidates the journal entry.
			const third = registerFauxProvider({ api: 'agrt-journal' })
			try {
				third.setResponses([
					fauxAssistantMessage(fauxToolCall('submit_preview', validArgs), {
						stopReason: 'toolUse',
					}),
				])
				const c = await runAgent(
					makeSpec(),
					{ chapter: 'ch01-改' },
					ctxFor(third, { db }),
				)
				expect(c.status).toBe('ok')
				expect(third.state.callCount).toBe(1)
			} finally {
				third.unregister()
			}
		} finally {
			db.close()
		}
	})

	it.each([
		['cancelled', { signal: AbortSignal.abort() }],
		['timed_out', { policy: { deadlineMs: 0 } }],
	] as const)('rejects a journal hit when already %s', async (kind, stop) => {
		const db = openDb(directory)
		const provider = registerFauxProvider({ api: 'agrt-journal-stop' })
		try {
			seedWork(db)
			const verifyReadEvidence = vi.fn((output: Output) => ({
				accepted: output,
				rejected: [],
			}))
			const spec = makeSpec({ verifyReadEvidence })
			const input = { chapter: 'ch01' }
			const ctx = ctxFor(provider, { db })
			provider.setResponses([
				fauxAssistantMessage(fauxToolCall('submit_preview', validArgs), {
					stopReason: 'toolUse',
				}),
			])

			const first = await runAgent(spec, input, ctx)
			expect(first.status).toBe('ok')
			verifyReadEvidence.mockClear()
			expect(await runAgent(spec, input, ctx)).toMatchObject({
				status: 'ok',
				runId: first.runId,
			})
			expect(verifyReadEvidence).toHaveBeenCalledOnce()
			verifyReadEvidence.mockClear()

			await expect(
				runAgent(spec, input, { ...ctx, ...stop }),
			).rejects.toMatchObject({
				kind,
				code: kind,
			})
			expect(verifyReadEvidence).not.toHaveBeenCalled()
			expect(provider.state.callCount).toBe(1)
			expect(
				db
					.prepare('SELECT status, reason FROM agent_run WHERE reason = ?')
					.get(kind),
			).toMatchObject({ status: 'interrupted', reason: kind })
		} finally {
			provider.unregister()
			db.close()
		}
	})

	it('rejects a journal hit when the deadline expires during read verification', async () => {
		const db = openDb(directory)
		const provider = registerFauxProvider({ api: 'agrt-journal-read-deadline' })
		try {
			seedWork(db)
			const execute = vi.fn(
				async (callId: string, _args: unknown, _signal?: AbortSignal) => {
					if (callId.startsWith('reuse-check-')) {
						await vi.advanceTimersByTimeAsync(50)
					}
					return {
						content: [{ type: 'text' as const, text: 'unchanged' }],
						details: undefined,
					}
				},
			)
			const spec = makeSpec({
				verifyReadsOnReuse: true,
				tools: [
					{
						name: 'read_state',
						label: 'read_state',
						description: 'Read current state.',
						parameters: obj({}),
						execute,
					},
				],
			})
			const input = { chapter: 'ch01' }
			const ctx = ctxFor(provider, { db })
			provider.setResponses([
				fauxAssistantMessage(fauxToolCall('read_state', {}), {
					stopReason: 'toolUse',
				}),
				fauxAssistantMessage(fauxToolCall('submit_preview', validArgs), {
					stopReason: 'toolUse',
				}),
			])
			expect(await runAgent(spec, input, ctx)).toMatchObject({ status: 'ok' })

			vi.useFakeTimers()
			await expect(
				runAgent(spec, input, { ...ctx, policy: { deadlineMs: 50 } }),
			).rejects.toMatchObject({ kind: 'timed_out', code: 'timed_out' })
			expect(execute).toHaveBeenCalledTimes(2)
			expect(execute.mock.calls[1]?.[2]?.aborted).toBe(true)
			expect(provider.state.callCount).toBe(2)
		} finally {
			vi.useRealTimers()
			provider.unregister()
			db.close()
		}
	})

	it('reruns journal results when the same model switches endpoint routes', async () => {
		const db = openDb(directory)
		const provider = registerFauxProvider({ api: 'agrt-journal-endpoint' })
		try {
			seedWork(db)
			const ctx = ctxFor(provider, { db })
			const spec = makeSpec()
			const input = { chapter: 'ch01' }
			const runAt = (baseUrl: string) =>
				runStructured(spec, input, {
					...ctx,
					model: { ...ctx.model, baseUrl },
				})
			const first = 'https://first.invalid/v1'
			const second = 'https://second.invalid/v1'
			const third = 'https://second.invalid/other/v1'
			const routed = 'https://second.invalid/other/v1?route=fast'
			const responses = [first, second, third, routed, 'versioned'].map(
				(summary) =>
					fauxAssistantMessage(
						fauxToolCall('submit_preview', { ...validArgs, summary }),
						{ stopReason: 'toolUse' },
					),
			)
			provider.setResponses(responses)

			expect(await runAt(first)).toMatchObject({
				status: 'ok',
				value: { summary: first },
			})
			expect(await runAt(second)).toMatchObject({
				status: 'ok',
				value: { summary: second },
			})
			expect(await runAt(third)).toMatchObject({
				status: 'ok',
				value: { summary: third },
			})
			// Credential params never change the identity: same endpoint reuses.
			expect(
				await runAt('https://SECOND.invalid:443/other/v1?api_key=example'),
			).toMatchObject({ status: 'ok', value: { summary: third } })
			expect(provider.state.callCount).toBe(3)
			// Same origin+path but a routing query: a different endpoint,
			// so the run executes again instead of reusing the third result.
			expect(await runAt(routed)).toMatchObject({
				status: 'ok',
				value: { summary: routed },
			})
			expect(provider.state.callCount).toBe(4)
			// Canonicalization: reordered params, added credentials, and
			// fragment/userinfo noise still hit the same identity — no new call.
			expect(
				await runAt('https://second.invalid/other/v1?route=fast&key=rotated'),
			).toMatchObject({ status: 'ok', value: { summary: routed } })
			expect(provider.state.callCount).toBe(4)
			// A version query on top of the routing query is yet another endpoint.
			expect(
				await runAt(
					'https://second.invalid/other/v1?route=fast&version=2026-01',
				),
			).toMatchObject({ status: 'ok', value: { summary: 'versioned' } })
			expect(provider.state.callCount).toBe(5)
		} finally {
			provider.unregister()
			db.close()
		}
	})

	it('modelIdentity distinguishes query routes but ignores credentials and noise', () => {
		const model = { id: 'm', api: 'openai-completions' as never, baseUrl: '' }
		const identity = (baseUrl: string) =>
			journal.modelIdentity({ ...model, baseUrl })
		// Same origin+path, different query: different endpoints.
		expect(identity('https://relay.invalid/v1').endpoint).not.toBe(
			identity('https://relay.invalid/v1?route=fast').endpoint,
		)
		expect(identity('https://relay.invalid/v1?route=fast').endpoint).not.toBe(
			identity('https://relay.invalid/v1?route=slow').endpoint,
		)
		// Param order and credentials never change the identity.
		expect(identity('https://relay.invalid/v1?a=1&b=2').endpoint).toBe(
			identity('https://relay.invalid/v1?b=2&a=1').endpoint,
		)
		expect(identity('https://relay.invalid/v1?api_key=secret').endpoint).toBe(
			identity('https://relay.invalid/v1').endpoint,
		)
		expect(
			identity('https://relay.invalid/v1?route=fast&access_token=t&key=k')
				.endpoint,
		).toBe(identity('https://relay.invalid/v1?route=fast').endpoint)
		// Userinfo and fragment are noise, not identity.
		expect(identity('https://user:pw@relay.invalid/v1#frag').endpoint).toBe(
			identity('https://relay.invalid/v1').endpoint,
		)
		// The input hash follows the identity: query change → different hash,
		// credential-only change → same hash.
		const prompt = { id: 'p', version: 1 }
		const input = { chapter: 'ch01' }
		const hashAt = (baseUrl: string) =>
			journal.stableInputHash(prompt, { ...model, baseUrl }, input)
		expect(hashAt('https://relay.invalid/v1')).not.toBe(
			hashAt('https://relay.invalid/v1?route=fast'),
		)
		expect(hashAt('https://relay.invalid/v1?token=abc')).toBe(
			hashAt('https://relay.invalid/v1'),
		)
	})

	it('reuses journal results without replaying tools over run-local state', async () => {
		const db = openDb(directory)
		let staged = 'opening'
		const spec = makeSpec({
			tools: [
				{
					name: 'stage_state',
					label: 'stage_state',
					description: 'Stage built from directives submitted so far.',
					parameters: obj({}),
					execute: async () => ({
						content: [{ type: 'text' as const, text: staged }],
						details: undefined,
					}),
				},
			],
		})
		try {
			seedWork(db)
			const first = registerFauxProvider({ api: 'agrt-journal-local' })
			try {
				first.setResponses([
					fauxAssistantMessage(fauxToolCall('stage_state', {}), {
						stopReason: 'toolUse',
					}),
					fauxAssistantMessage(fauxToolCall('submit_preview', validArgs), {
						stopReason: 'toolUse',
					}),
				])
				const a = await runAgent(
					spec,
					{ chapter: 'ch01' },
					ctxFor(first, { db }),
				)
				expect(a.status).toBe('ok')
				expect(first.state.callCount).toBe(2)
			} finally {
				first.unregister()
			}
			// The run-local state the tool read has moved on; without
			// verifyReadsOnReuse the finished run is still reused verbatim.
			staged = 'after directives'
			const second = registerFauxProvider({ api: 'agrt-journal-local' })
			try {
				second.setResponses([])
				const b = await runAgent(
					spec,
					{ chapter: 'ch01' },
					ctxFor(second, { db }),
				)
				expect(b.status).toBe('ok')
				expect(second.state.callCount).toBe(0)
			} finally {
				second.unregister()
			}
		} finally {
			db.close()
		}
	})

	it('retries the whole turn after a stream interruption before any finish executed', async () => {
		const provider = registerFauxProvider({ api: 'agrt-interrupt' })
		try {
			provider.setResponses([
				fauxAssistantMessage('', {
					stopReason: 'error',
					errorMessage: 'network error: stream was interrupted',
				}),
				fauxAssistantMessage(fauxToolCall('submit_preview', validArgs), {
					stopReason: 'toolUse',
				}),
			])
			const events: { kind: string }[] = []
			const result = await runAgent(
				makeSpec(),
				{ chapter: 'ch01' },
				{
					...ctxFor(provider),
					events: (event) => events.push(event),
				},
			)
			expect(result.status).toBe('ok')
			expect(provider.state.callCount).toBe(2)
			expect(events.some((event) => event.kind === 'retry')).toBe(true)
		} finally {
			provider.unregister()
		}
	})

	it.each([1, 2])(
		'starts a kernel retry with fresh turns, tools and evidence (turn limit %i)',
		async (turns) => {
			const provider = registerFauxProvider({ api: 'agrt-retry-state' })
			try {
				const discardedPage = evidencePage('source', ['work', 'first'], 'first')
				const retryPage = evidencePage('source', ['work', 'second'], 'second')
				const readSource = vi.fn(
					async (_callId: string, params: { id: string }) =>
						params.id === 'first' ? discardedPage : retryPage,
				)
				const verifyReadEvidence = vi.fn((output: Output) => ({
					accepted: output,
					rejected: [],
				}))
				const read = (id: string) =>
					fauxAssistantMessage(fauxToolCall('read_source', { id }), {
						stopReason: 'toolUse',
					})
				const retryToolChoices: unknown[] = []
				provider.setResponses([
					read('first'),
					fauxAssistantMessage('', {
						stopReason: 'error',
						errorMessage: 'network error: stream was interrupted',
					}),
					(_context, options) => {
						retryToolChoices.push(options?.toolChoice)
						return read('second')
					},
					fauxAssistantMessage(fauxToolCall('submit_preview', validArgs), {
						stopReason: 'toolUse',
					}),
				])
				const result = await runAgent(
					makeSpec({
						budget: { turns, softAt: turns },
						tools: [
							{
								name: 'read_source',
								label: 'Read source',
								description: 'Read a source page',
								parameters: obj({ id: str() }),
								execute: (callId, params) =>
									readSource(callId, params as { id: string }),
							},
						],
						verifyReadEvidence,
					}),
					{ chapter: 'ch01' },
					ctxFor(provider, {
						policy: { retryOwner: 'kernel', maxToolCalls: 1 },
					}),
				)
				expect(result.status).toBe('ok')
				expect(retryToolChoices).toEqual([undefined])
				expect(readSource).toHaveBeenCalledTimes(2)
				expect(verifyReadEvidence).toHaveBeenCalledExactlyOnceWith(
					validArgs,
					new Set([retryPage.details.evidenceId]),
				)
			} finally {
				provider.unregister()
			}
		},
	)

	it('classifies moderation as policy_blocked without retrying', async () => {
		const provider = registerFauxProvider({ api: 'agrt-moderation' })
		try {
			provider.setResponses([
				fauxAssistantMessage('', {
					stopReason: 'error',
					errorMessage:
						'content_filter: the response was blocked by moderation',
				}),
			])
			const result = await runAgent(
				makeSpec(),
				{ chapter: 'ch01' },
				ctxFor(provider),
			)
			expect(result.status).toBe('policy_blocked')
			expect(provider.state.callCount).toBe(1)
			if (result.status === 'policy_blocked') {
				expect(result.at.stage).toBe('preview')
			}
		} finally {
			provider.unregister()
		}
	})

	it('runStructured forces the finish tool choice on the first request', async () => {
		const provider = registerFauxProvider({ api: 'agrt-structured' })
		try {
			const seenToolChoices: unknown[] = []
			const factory: FauxResponseFactory = (_context, options) => {
				seenToolChoices.push(options?.toolChoice)
				return fauxAssistantMessage(fauxToolCall('submit_preview', validArgs), {
					stopReason: 'toolUse',
				})
			}
			provider.setResponses([factory])
			const result = await runStructured(
				makeSpec({ budget: { turns: 2, softAt: 1 } }),
				{ chapter: 'ch01' },
				ctxFor(provider),
			)
			expect(result.status).toBe('ok')
			expect(seenToolChoices.length).toBe(1)
			expect(seenToolChoices[0]).not.toBeUndefined()
		} finally {
			provider.unregister()
		}
	})

	it.each([false, true])(
		'hashes structured input once (journal=%s)',
		async (useJournal) => {
			const db = useJournal ? openDb(directory) : undefined
			const provider = registerFauxProvider({ api: 'agrt-structured-hash' })
			const hash = vi.spyOn(journal, 'stableInputHash')
			try {
				if (db) seedWork(db)
				provider.setResponses([
					fauxAssistantMessage(fauxToolCall('submit_preview', validArgs), {
						stopReason: 'toolUse',
					}),
				])
				const result = await runStructured(
					makeSpec(),
					{ chapter: 'ch01' },
					ctxFor(provider, { db }),
				)
				expect(result.status).toBe('ok')
				expect(hash).toHaveBeenCalledTimes(1)
			} finally {
				hash.mockRestore()
				provider.unregister()
				db?.close()
			}
		},
	)

	it('interrupted journal runs are superseded and re-run from scratch', async () => {
		const db = openDb(directory)
		try {
			seedWork(db)
			// Simulate a crashed run: insert a running row by hand.
			db.prepare(
				`INSERT INTO agent_run
				 (run_id, work_id, stage, scope_key, prompt_id, prompt_version, role, model, api, input_hash, status, started_at)
				 VALUES ('crashed', 'w1', 'preview', 'preview:ch01', 'preview.chapter', 1, 'fast', 'm', 'api', 'hash-x', 'running', 1)`,
			).run()
			const provider = registerFauxProvider({ api: 'agrt-supersede' })
			try {
				provider.setResponses([
					fauxAssistantMessage(fauxToolCall('submit_preview', validArgs), {
						stopReason: 'toolUse',
					}),
				])
				const result = await runAgent(
					makeSpec(),
					{ chapter: 'ch01' },
					ctxFor(provider, { db }),
				)
				expect(result.status).toBe('ok')
				expect(provider.state.callCount).toBe(1)
				const crashed = db
					.prepare(`SELECT status FROM agent_run WHERE run_id = 'crashed'`)
					.get() as { status: string }
				expect(crashed.status).toBe('interrupted')
			} finally {
				provider.unregister()
			}
		} finally {
			db.close()
		}
	})

	it('isolates journal reuse and running-supersede by work_id for shared scope keys', async () => {
		const db = openDb(directory)
		try {
			seedWork(db, 'w1', 1, 'active')
			seedWork(db, 'w2', 2, 'queued')
			const provider = registerFauxProvider({ api: 'agrt-work-isolation' })
			try {
				provider.setResponses([
					fauxAssistantMessage(fauxToolCall('submit_preview', validArgs), {
						stopReason: 'toolUse',
					}),
					fauxAssistantMessage(fauxToolCall('submit_preview', validArgs), {
						stopReason: 'toolUse',
					}),
				])
				// Seed an active running row in w1 under the same scope key.
				db.prepare(
					`INSERT INTO agent_run
					 (run_id, work_id, stage, scope_key, prompt_id, prompt_version, role, model, api, input_hash, status, started_at)
					 VALUES ('w1-running', 'w1', 'draw', 'audit:shared:0', 'preview.chapter', 1, 'visual', 'm', 'api', 'h', 'running', 1)`,
				).run()
				// Running w2 on the shared scope key must NOT supersede w1's running row.
				const w2First = await runAgent(
					makeSpec({
						scope: { workId: 'w2', stage: 'draw', key: 'audit:shared:0' },
					}),
					{ chapter: 'ch01' },
					ctxFor(provider, { db }),
				)
				expect(w2First.status).toBe('ok')
				expect(
					db
						.prepare(`SELECT status FROM agent_run WHERE run_id = 'w1-running'`)
						.get(),
				).toEqual({ status: 'running' })
				// Running w1 supersedes only w1's own running row and must NOT reuse w2's ok run.
				const w1First = await runAgent(
					makeSpec({
						scope: { workId: 'w1', stage: 'draw', key: 'audit:shared:0' },
					}),
					{ chapter: 'ch01' },
					ctxFor(provider, { db }),
				)
				expect(w1First.status).toBe('ok')
				expect(w1First.runId).not.toBe(w2First.runId)
				expect(provider.state.callCount).toBe(2)
				expect(
					db
						.prepare(`SELECT status FROM agent_run WHERE run_id = 'w1-running'`)
						.get(),
				).toEqual({ status: 'interrupted' })
				// Re-running w2 reuses w2's own run.
				const w2Again = await runAgent(
					makeSpec({
						scope: { workId: 'w2', stage: 'draw', key: 'audit:shared:0' },
					}),
					{ chapter: 'ch01' },
					ctxFor(provider, { db }),
				)
				expect(w2Again.runId).toBe(w2First.runId)
				expect(provider.state.callCount).toBe(2)
			} finally {
				provider.unregister()
			}
		} finally {
			db.close()
		}
	})

	it('threads spec.cache to stream options and degrades long to short when compat lacks support', async () => {
		const provider = registerFauxProvider({ api: 'agrt-cache-tier' })
		try {
			const seenRetention: unknown[] = []
			const makeCtx = (compat?: Record<string, unknown>): AgentContext => {
				const base = ctxFor(provider)
				return {
					...base,
					model: { ...base.model, ...(compat ? { compat } : {}) },
					stream: (model, context, options) => {
						seenRetention.push(options?.cacheRetention)
						return base.stream(model, context, options)
					},
				}
			}
			provider.setResponses([
				fauxAssistantMessage(fauxToolCall('submit_preview', validArgs), {
					stopReason: 'toolUse',
				}),
				fauxAssistantMessage(fauxToolCall('submit_preview', validArgs), {
					stopReason: 'toolUse',
				}),
				fauxAssistantMessage(fauxToolCall('submit_preview', validArgs), {
					stopReason: 'toolUse',
				}),
			])
			await runStructured(
				makeSpec({ budget: { turns: 2, softAt: 1 } }),
				{ chapter: 'ch01' },
				makeCtx(),
			)
			await runStructured(
				makeSpec({ cache: 'long', budget: { turns: 2, softAt: 1 } }),
				{ chapter: 'ch02' },
				makeCtx({ supportsLongCacheRetention: true }),
			)
			await runStructured(
				makeSpec({ cache: 'long', budget: { turns: 2, softAt: 1 } }),
				{ chapter: 'ch03' },
				makeCtx({ supportsLongCacheRetention: false }),
			)
			expect(seenRetention).toEqual(['short', 'long', 'short'])
		} finally {
			provider.unregister()
		}
	})
	it('shares one cache session across chapters for non-ch-prefixed chapter ids', async () => {
		const provider = registerFauxProvider({ api: 'agrt-session' })
		try {
			const sessions: unknown[] = []
			const factory: FauxResponseFactory = (_context, options) => {
				sessions.push(
					(options as { sessionId?: unknown } | undefined)?.sessionId,
				)
				return fauxAssistantMessage(fauxToolCall('submit_preview', validArgs), {
					stopReason: 'toolUse',
				})
			}
			provider.setResponses([factory, factory, factory])
			// Chapter ids that defeat the old `:ch…` key-regex share the cache
			// session anyway: the discriminator comes from structured scope
			// fields, so any chapter id format hits the cross-chapter prefix.
			for (const chapterId of ['序章', 'interlude-α']) {
				const result = await runAgent(
					makeSpec({
						scope: {
							workId: 'w1',
							stage: 'preview',
							chapterId,
							key: `preview:${chapterId}:segment:0`,
						},
					}),
					{ chapter: chapterId },
					ctxFor(provider),
				)
				expect(result.status).toBe('ok')
			}
			expect(sessions).toHaveLength(2)
			expect(sessions[0]).toBe(sessions[1])
			expect(String(sessions[0])).toBe('w1:preview.chapter:preview')
			// `cacheScope: 'key'` pins work-wide units to their own cache
			// conversation instead of the shared chapter prefix.
			const result = await runAgent(
				makeSpec({
					cacheScope: 'key',
					scope: { workId: 'w1', stage: 'preview', key: 'preview-digest:v1' },
				}),
				{ chapter: 'ch01' },
				ctxFor(provider),
			)
			expect(result.status).toBe('ok')
			expect(String(sessions[2])).toBe('w1:preview.chapter:preview-digest:v1')
		} finally {
			provider.unregister()
		}
	})

	it('delivers softAt budget reminders on tool-calling turns and preserves tools during 2 forced turns', async () => {
		const provider = registerFauxProvider({ api: 'agrt-soft-tool' })
		try {
			const seenContexts: {
				toolsRemoved: boolean
				toolChoice: unknown
				reminders: string[]
			}[] = []
			const readNoteTool = {
				name: 'read_note',
				label: 'read_note',
				description: 'Read a note',
				parameters: obj({ id: str() }),
				execute: async () => ({
					content: [{ type: 'text' as const, text: 'note body' }],
					details: undefined,
				}),
			}
			const factory: FauxResponseFactory = (context, options) => {
				const reminders = context.messages
					.filter((m) => m.role === 'user')
					.map((m) =>
						typeof m.content === 'string'
							? m.content
							: m.content.map((p) => ('text' in p ? p.text : '')).join(''),
					)
					.filter((text) => text.includes('<system-reminder>'))
				const toolsRemoved = context.messages.some(
					(m) =>
						m.role === 'system' &&
						'toolsRemoved' in m &&
						Array.isArray(m.toolsRemoved) &&
						m.toolsRemoved.length > 0,
				)
				seenContexts.push({
					toolsRemoved,
					toolChoice: options?.toolChoice,
					reminders,
				})
				// Turns 1..3 (budget=3, softAt=2): always call read_note.
				// Turn 4 (first forced turn): submit an invalid finish to test that
				// a second forced turn runs instead of ending after 1 forced turn.
				// Turn 5 (second forced turn): submit valid output.
				if (seenContexts.length <= 3)
					return fauxAssistantMessage(
						fauxToolCall('read_note', { id: `n${seenContexts.length}` }),
						{ stopReason: 'toolUse' },
					)
				if (seenContexts.length === 4)
					return fauxAssistantMessage(
						fauxToolCall('submit_preview', {
							summary: '章节摘要',
							characters: [
								{
									name: '幽灵',
									aliases: [],
									description: 'd',
									evidence: ['p9999'],
								},
							],
						}),
						{ stopReason: 'toolUse' },
					)
				return fauxAssistantMessage(fauxToolCall('submit_preview', validArgs), {
					stopReason: 'toolUse',
				})
			}
			provider.setResponses(Array.from({ length: 6 }, () => factory))
			const events: { kind: string; remaining?: number }[] = []
			const result = await runAgent(
				makeSpec({
					tools: [readNoteTool],
					budget: { turns: 3, softAt: 2 },
				}),
				{ chapter: 'ch01' },
				{
					...ctxFor(provider),
					events: (event) =>
						events.push(event as { kind: string; remaining?: number }),
				},
			)
			expect(result.status).toBe('ok')
			expect(seenContexts).toHaveLength(5)
			// Soft reminder fired after turn 2 (when remaining = 1) even though turn 2 called read_note.
			expect(
				seenContexts[2].reminders.some((r) => r.includes('剩余 1 轮')),
			).toBe(true)
			expect(events.some((e) => e.kind === 'budget' && e.remaining === 1)).toBe(
				true,
			)
			// Forced turns 4 and 5 both received forced toolChoice AND never removed tools (no cache-busting shrink).
			expect(seenContexts[3].toolChoice).not.toBeUndefined()
			expect(seenContexts[4].toolChoice).not.toBeUndefined()
			expect(seenContexts.every((c) => !c.toolsRemoved)).toBe(true)
		} finally {
			provider.unregister()
		}
	})

	it('blocks non-finish tool calls without executing them during forced turns', async () => {
		const provider = registerFauxProvider({ api: 'agrt-forced-block' })
		try {
			let readNoteExecutions = 0
			const seenMessages: string[] = []
			const readNoteTool = {
				name: 'read_note',
				label: 'read_note',
				description: 'Read a note',
				parameters: obj({ id: str() }),
				execute: async () => {
					readNoteExecutions++
					return {
						content: [{ type: 'text' as const, text: 'note body' }],
						details: undefined,
					}
				},
			}
			let turn = 0
			const factory: FauxResponseFactory = (context) => {
				turn++
				seenMessages.push(JSON.stringify(context.messages))
				// Turns 1..2 (normal) and turn 3 (1st forced turn) all try to call read_note.
				// Turn 4 (2nd forced turn) finally submits valid output.
				if (turn <= 3)
					return fauxAssistantMessage(
						fauxToolCall('read_note', { id: `n${turn}` }),
						{ stopReason: 'toolUse' },
					)
				return fauxAssistantMessage(fauxToolCall('submit_preview', validArgs), {
					stopReason: 'toolUse',
				})
			}
			provider.setResponses(Array.from({ length: 5 }, () => factory))
			const result = await runAgent(
				makeSpec({
					tools: [readNoteTool],
					budget: { turns: 2, softAt: 1 },
				}),
				{ chapter: 'ch01' },
				ctxFor(provider),
			)
			expect(result.status).toBe('ok')
			expect(turn).toBe(4)
			// read_note ran only on the 2 normal turns; the 3rd (forced) call was blocked.
			expect(readNoteExecutions).toBe(2)
			expect(seenMessages[3]).toContain(
				'已达轮次上限：仅允许调用 submit_preview',
			)
			expect(seenMessages[3]).toContain('不要再调用其他工具')
		} finally {
			provider.unregister()
		}
	})
})

describe('context window management', () => {
	it('stubs old tool results past the threshold, keeping the newest two', () => {
		const big = 'x'.repeat(4000)
		const toolResult = (index: number) => ({
			role: 'toolResult' as const,
			toolCallId: `call-${index}`,
			toolName: 'read_chapter',
			content: [{ type: 'text' as const, text: big }],
			isError: false,
			timestamp: index,
			details: { args: { chapter: `ch${index}` } },
		})
		const messages = [
			{ role: 'user' as const, content: 'go', timestamp: 0 },
			...[0, 1, 2, 3, 4].map((index) => toolResult(index)),
		]
		// Tiny context window forces the transform to fire.
		const stubbed = stubOldToolResults(
			messages as never,
			{
				contextWindow: 500,
			},
			{ readOnlyTools: new Set(['read_chapter']) },
		)
		expect(stubbed).not.toBe(messages)
		const texts = (stubbed as { content?: { text: string }[] }[]).map(
			(message) => message.content?.[0]?.text ?? '',
		)
		// Oldest three replaced; newest two intact.
		expect(texts[1]).toContain('[cleared: read_chapter')
		expect(texts[1]).toContain('ch0')
		expect(texts[1]).toContain('call again to re-read')
		expect(texts[2]).toContain('[cleared:')
		expect(texts[3]).toContain('[cleared:')
		expect(texts[4]).toBe(big)
		expect(texts[5]).toBe(big)
		// Idempotent: a second pass changes nothing.
		expect(stubOldToolResults(stubbed as never, { contextWindow: 500 })).toBe(
			stubbed,
		)
	})

	it('triggers stubbing on the tokenizer estimate where the chars/3.5 estimate would pass', () => {
		// CJK text costs roughly one token per character under the tokenizer
		// but chars/3.5 would only charge it a fraction of that: this sequence
		// measures ≈567 under the deleted chars/3.5 estimator (below the 850
		// threshold of this 1000-token window, so the old code would not stub)
		// and ≈2490 under the repository tokenizer (well above it).
		const cjk = '章节内容描写各不相同。'.repeat(60)
		const toolResult = (index: number) => ({
			role: 'toolResult' as const,
			toolCallId: `call-${index}`,
			toolName: 'read_chapter',
			content: [{ type: 'text' as const, text: cjk }],
			isError: false,
			timestamp: index,
		})
		const messages = [
			{ role: 'user' as const, content: 'go', timestamp: 0 },
			...[0, 1, 2].map((index) => toolResult(index)),
		]
		const stubbed = stubOldToolResults(
			messages as never,
			{ contextWindow: 1000 },
			{ keep: 1, readOnlyTools: new Set(['read_chapter']) },
		)
		expect(stubbed).not.toBe(messages)
		const texts = (stubbed as { content?: { text: string }[] }[]).map(
			(message) => message.content?.[0]?.text ?? '',
		)
		expect(texts[1]).toContain('[cleared: read_chapter')
		expect(texts[2]).toContain('[cleared: read_chapter')
		// Newest result kept intact.
		expect(texts[3]).toBe(cjk)
	})

	it('does not stub when the tokenizer estimate stays below the threshold', () => {
		const cjk = '短段落。'.repeat(4)
		const messages = [
			{ role: 'user' as const, content: 'go', timestamp: 0 },
			{
				role: 'toolResult' as const,
				toolCallId: 'call-0',
				toolName: 'read_chapter',
				content: [{ type: 'text' as const, text: cjk }],
				isError: false,
				timestamp: 1,
			},
		]
		const result = stubOldToolResults(messages as never, {
			contextWindow: 128000,
		})
		expect(result).toBe(messages)
	})

	it('uses recall instead of suggesting another call for a large non-read result', () => {
		const messages = [
			{
				role: 'toolResult' as const,
				toolCallId: 'delegate-1',
				toolName: 'spawn_agent',
				content: [
					{
						type: 'text' as const,
						text: `Investigation finished. ${'detail '.repeat(500)}`,
					},
				],
				isError: false,
				timestamp: 0,
				details: undefined,
			},
		]
		const [result] = stubOldToolResults(
			messages,
			{ contextWindow: 500 },
			{
				keep: 0,
				recallTool: 'recall_history',
			},
		)
		expect(result).toMatchObject({
			toolCallId: 'delegate-1',
			content: [
				{
					text: expect.stringMatching(
						/result excerpt: Investigation finished\..*use recall_history/,
					),
				},
			],
		})
		expect(JSON.stringify(result)).not.toContain('call again to re-read')
		expect(JSON.stringify(result).length).toBeLessThan(
			JSON.stringify(messages[0]).length,
		)
	})

	it('leaves small contexts untouched', () => {
		const messages = [
			{ role: 'user' as const, content: 'hi', timestamp: 0 },
			{
				role: 'toolResult' as const,
				toolCallId: 'a',
				toolName: 't',
				content: [{ type: 'text' as const, text: 'short' }],
				isError: false,
				timestamp: 1,
			},
		]
		const result = stubOldToolResults(messages as never, {
			contextWindow: 128000,
		})
		expect(result).toBe(messages)
	})
})

describe('message token estimation memoization', () => {
	const cjkChapter = '章节内容描写各不相同，人物对话推动情节。'.repeat(100)
	const longHistory = () => [
		{ role: 'user' as const, content: '把这一章整理出来', timestamp: 0 },
		...[0, 1, 2, 3].map((index) => ({
			role: 'toolResult' as const,
			toolCallId: `call-${index}`,
			toolName: 'read_chapter',
			content: [{ type: 'text' as const, text: cjkChapter }],
			isError: false,
			timestamp: index + 1,
		})),
		{
			role: 'assistant' as const,
			content: [
				{ type: 'thinking' as const, thinking: '先梳理人物线索。'.repeat(80) },
				{ type: 'text' as const, text: '继续读下一章。' },
				{
					type: 'toolCall' as const,
					id: 'call-9',
					name: 'read_chapter',
					arguments: { chapter: 'ch09', page: 3 },
				},
			],
			api: 'test',
			provider: 'test',
			model: 'test',
			timestamp: 9,
		},
	]

	// The spy counts every text a scan still encodes: a message answered by
	// the memoized first scan never reaches the tokenizer.
	it('repeat scans of the same history re-encode nothing', () => {
		const spy = vi.spyOn(usage, 'estimateTokens')
		try {
			const messages = longHistory()
			const first = estimateMessagesTokens(messages as never)
			expect(spy.mock.calls.length).toBeGreaterThan(0)

			// A later request scans the same immutable transcript objects —
			// once in the stub check, once in the compaction trigger — and not
			// one already-measured text is encoded again.
			spy.mockClear()
			expect(estimateMessagesTokens(messages as never)).toBe(first)
			expect(estimateMessagesTokens(messages as never)).toBe(first)
			expect(spy.mock.calls.length).toBe(0)
		} finally {
			spy.mockRestore()
		}
	})

	it('only fresh messages are encoded when the scan list changes', () => {
		const spy = vi.spyOn(usage, 'estimateTokens')
		try {
			const messages = longHistory()
			estimateMessagesTokens(messages as never)
			spy.mockClear()

			// The compaction-trigger scan measures a transformed list: the same
			// immutable tail objects plus one freshly written summary message.
			// Only the fresh message's own segments are encoded.
			const folded = [
				messages[0],
				{ role: 'system' as const, content: '摘要一节', timestamp: 99 },
				...messages.slice(1),
			]
			estimateMessagesTokens(folded as never)
			// The fresh summary message is the only object never scanned before,
			// so the spy fires only for its segments: its own text plus the
			// empty tool-list serialization, which an earlier scan in this
			// suite may already have cached.
			const encoded = spy.mock.calls.map((call) => call[0])
			expect(encoded[0]).toBe('摘要一节')
			for (const segment of encoded.slice(1)) expect(segment).toBe('[]')
		} finally {
			spy.mockRestore()
		}
	})

	it('memoized estimates are byte-identical to measuring every text directly', () => {
		const messages = longHistory()
		const memoized = estimateMessagesTokens(messages as never)
		// Direct measurement of the same segments the estimator flattens —
		// fresh string identities throughout, so nothing can be answered from
		// the first scan's memoization.
		const direct = messages.reduce((total, message) => {
			if (message.role === 'user' && typeof message.content === 'string')
				return total + usage.estimateTokens(` ${message.content}`.slice(1))
			if (message.role === 'toolResult') {
				let sum = total
				for (const block of message.content)
					if (block.type === 'text')
						sum += usage.estimateTokens(` ${block.text}`.slice(1))
				return sum
			}
			if (message.role === 'assistant') {
				let sum = total
				for (const block of message.content) {
					if (block.type === 'text')
						sum += usage.estimateTokens(` ${block.text}`.slice(1))
					else if (block.type === 'thinking')
						sum += usage.estimateTokens(` ${block.thinking}`.slice(1))
					else
						sum +=
							usage.estimateTokens(` ${block.name}`.slice(1)) +
							usage.estimateTokens(
								` ${JSON.stringify(block.arguments)}`.slice(1),
							)
				}
				return sum
			}
			return total
		}, 0)
		expect(memoized).toBe(direct)
		expect(direct).toBeGreaterThan(0)
	})

	it('stubbing decisions are unchanged by the memoized scan', () => {
		const toolResult = (index: number) => ({
			role: 'toolResult' as const,
			toolCallId: `call-${index}`,
			toolName: 'read_chapter',
			content: [{ type: 'text' as const, text: cjkChapter }],
			isError: false,
			timestamp: index,
		})
		const messages = [
			{ role: 'user' as const, content: 'go', timestamp: 0 },
			...[0, 1, 2].map((index) => toolResult(index)),
		]
		const stubbed = stubOldToolResults(
			messages as never,
			{ contextWindow: 1000 },
			{ keep: 1, readOnlyTools: new Set(['read_chapter']) },
		)
		expect(stubbed).not.toBe(messages)
		const texts = (stubbed as { content?: { text: string }[] }[]).map(
			(message) => message.content?.[0]?.text ?? '',
		)
		expect(texts[1]).toContain('[cleared: read_chapter')
		expect(texts[2]).toContain('[cleared: read_chapter')
		expect(texts[3]).toBe(cjkChapter)
	})
})

describe('length truncation recovery', () => {
	it('steers resubmission after a truncated reply and still completes', async () => {
		const provider = registerFauxProvider({ api: 'agrt-truncate' })
		try {
			provider.setResponses([
				fauxAssistantMessage('输出到一半被截断', { stopReason: 'length' }),
				fauxAssistantMessage(fauxToolCall('submit_preview', validArgs), {
					stopReason: 'toolUse',
				}),
			])
			const events: string[] = []
			const result = await runAgent(
				makeSpec(),
				{ chapter: 'ch01' },
				ctxFor(provider, {
					events: (event) => events.push(event.kind),
				}),
			)
			expect(result.status).toBe('ok')
			expect(provider.state.callCount).toBe(2)
		} finally {
			provider.unregister()
		}
	})
})

describe('wire output cap determinism', () => {
	it('yields identical max_tokens for requests differing only in a volatile UUID', async () => {
		const volumeIds = [
			'joined-10713dca-c00d-4d90-a408-94fb02531583',
			'joined-ffffffff-0000-4d90-a408-000000000000',
			'joined-00000000-ffff-4d90-a408-ffffffffffff',
		]
		// Token counts of these equal-length identifiers legitimately differ
		// under BPE; the wire output cap must not.
		const provider = registerFauxProvider({ api: 'agrt-determinism' })
		try {
			const caps: (number | undefined)[] = []
			for (const volumeId of volumeIds) {
				provider.setResponses([
					(_context, options) => {
						caps.push(options?.maxTokens)
						return fauxAssistantMessage(
							fauxToolCall('submit_preview', validArgs),
							{ stopReason: 'toolUse' },
						)
					},
				])
				const result = await runStructured(
					makeSpec({
						context: () => [
							{
								type: 'text',
								text: `Chapter ${volumeId}-ch1, segment 1 of 1:\n[p0001] 正文。`,
							},
						],
					}),
					{ chapter: 'ch01' },
					ctxFor(provider),
				)
				expect(result.status).toBe('ok')
			}
			expect(caps).toHaveLength(volumeIds.length)
			expect(new Set(caps).size).toBe(1)
			expect(caps[0]).toBeGreaterThan(0)
		} finally {
			provider.unregister()
		}
	})
})

describe('project database migrations', () => {
	let directory: string
	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), 'agrt-migrate-'))
	})
	afterEach(async () => {
		await rm(directory, { recursive: true, force: true })
	})

	it('creates fresh databases at version 4 with agent tables', async () => {
		const db = openProjectDatabase(join(directory, 'fresh.db'), true)
		try {
			const version = db.prepare('PRAGMA user_version').get()?.user_version
			expect(version).toBe(projectDatabaseVersion)
			expect(
				db
					.prepare(
						`SELECT name FROM sqlite_master WHERE name IN ('agent_run','agent_event','source_paragraph') ORDER BY name`,
					)
					.all()
					.map((row) => (row as { name: string }).name),
			).toEqual(['agent_event', 'agent_run', 'source_paragraph'])
		} finally {
			db.close()
		}
	})

	it('migrates a version-1 database forward, preserving data', async () => {
		// Build a v1 database by hand: the baseline tables a genuine v1 project
		// had, including the asset table with its pre-v4 status CHECK.
		const path = join(directory, 'old.db')
		{
			const db = new DatabaseSync(path)
			db.exec(`CREATE TABLE work (
				work_id TEXT PRIMARY KEY, title TEXT NOT NULL, queue_pos INTEGER NOT NULL,
				status TEXT NOT NULL DEFAULT 'queued', pause_reason TEXT, awaiting_task TEXT,
				settings_rev INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
			) STRICT`)
			db.exec('CREATE TABLE run (run_id TEXT PRIMARY KEY) STRICT')
			db.exec('CREATE TABLE task (task_id TEXT PRIMARY KEY) STRICT')
			db.exec(`CREATE TABLE asset (
				work_id TEXT NOT NULL REFERENCES work(work_id),
				asset_key TEXT NOT NULL,
				kind TEXT NOT NULL CHECK (kind IN ('base','variant','cg')),
				base_key TEXT,
				status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','drawing','drawn','stale','placeholder','failed')),
				draw_count INTEGER NOT NULL DEFAULT 0,
				version INTEGER NOT NULL DEFAULT 0,
				chapter_id TEXT,
				PRIMARY KEY (work_id, asset_key)
			) STRICT`)
			db.exec(
				`INSERT INTO work (work_id, title, queue_pos, status, created_at) VALUES ('w9', '旧工程', 1, 'queued', 1)`,
			)
			db.exec('PRAGMA user_version = 1')
			db.close()
		}
		const db = openProjectDatabase(path, false)
		try {
			expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(
				projectDatabaseVersion,
			)
			expect(
				db.prepare(`SELECT title FROM work WHERE work_id = 'w9'`).get(),
			).toMatchObject({ title: '旧工程' })
			// The migrated tables accept writes.
			db.prepare(
				`INSERT INTO agent_run (run_id, work_id, stage, scope_key, prompt_id, prompt_version, role, model, api, input_hash, status, started_at)
				 VALUES ('r1', 'w9', 'preview', 'k', 'p', 1, 'fast', 'm', 'a', 'h', 'running', 1)`,
			).run()
		} finally {
			db.close()
		}
	})

	it('rejects databases newer than the supported version', async () => {
		const path = join(directory, 'future.db')
		{
			const db = new DatabaseSync(path)
			db.exec('PRAGMA user_version = 99')
			db.close()
		}
		expect(() => openProjectDatabase(path, false)).toThrow(/schema version/)
	})
})
