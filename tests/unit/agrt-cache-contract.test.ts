import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
	registerFauxProvider,
	streamSimple,
} from '@earendil-works/pi-ai/compat'
import {
	fauxAssistantMessage,
	fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux'
import { arr, obj, str } from '@earendil-works/pi-schema'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
	type AgentContext,
	type AgentSpec,
	runAgent,
} from '../../packages/creator/src/agent/index.js'
import { openProjectDatabase } from '../../packages/creator/src/project/database.js'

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

function seedWork(db: DatabaseSync, workId = 'w1') {
	db.prepare(
		`INSERT INTO work (work_id, title, queue_pos, status, created_at)
		 VALUES (?, '测试作品', 1, 'active', 1)`,
	).run(workId)
}

function respondOnce(provider: Faux) {
	provider.setResponses([
		fauxAssistantMessage(fauxToolCall('submit_preview', validArgs), {
			stopReason: 'toolUse',
		}),
	])
}

/** Enough identical responses for every turn of a run's budget. */
function respondRepeatedly(provider: Faux) {
	provider.setResponses(
		Array.from({ length: 8 }, () =>
			fauxAssistantMessage(fauxToolCall('submit_preview', validArgs), {
				stopReason: 'toolUse',
			}),
		),
	)
}

describe('journal cache output contract', () => {
	let directory: string
	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), 'agrt-contract-'))
	})
	afterEach(async () => {
		await rm(directory, { recursive: true, force: true })
	})

	function openDb(): DatabaseSync {
		return openProjectDatabase(join(directory, 'project.db'), true)
	}

	async function seedRun(
		db: DatabaseSync,
		spec: AgentSpec<{ chapter: string }, Output>,
	) {
		const first = registerFauxProvider({ api: 'agrt-contract' })
		try {
			respondOnce(first)
			const result = await runAgent(
				spec,
				{ chapter: 'ch01' },
				ctxFor(first, { db }),
			)
			expect(result.status).toBe('ok')
			expect(first.state.callCount).toBe(1)
		} finally {
			first.unregister()
		}
	}

	it('reuses the journaled result when schema and verifier are unchanged', async () => {
		const db = openDb()
		try {
			seedWork(db)
			await seedRun(db, makeSpec())
			const second = registerFauxProvider({ api: 'agrt-contract' })
			try {
				second.setResponses([])
				const hit = await runAgent(
					makeSpec(),
					{ chapter: 'ch01' },
					ctxFor(second, { db }),
				)
				expect(hit.status).toBe('ok')
				expect(second.state.callCount).toBe(0)
				if (hit.status === 'ok') expect(hit.value).toEqual(validArgs)
			} finally {
				second.unregister()
			}
		} finally {
			db.close()
		}
	})

	it('misses the journal when the output schema changes', async () => {
		const db = openDb()
		try {
			seedWork(db)
			await seedRun(db, makeSpec())
			const tighterSchema = obj({
				summary: str({ minLength: 2 }),
				characters: arr(characterSchema),
			})
			const second = registerFauxProvider({ api: 'agrt-contract' })
			try {
				respondOnce(second)
				const rerun = await runAgent(
					makeSpec({ output: tighterSchema as typeof outputSchema }),
					{ chapter: 'ch01' },
					ctxFor(second, { db }),
				)
				// The contract fingerprint changed the input hash, so the run
				// executes against the model instead of reusing the stored row.
				expect(second.state.callCount).toBe(1)
				expect(rerun.status).toBe('ok')
			} finally {
				second.unregister()
			}
		} finally {
			db.close()
		}
	})

	it('misses the journal when verifierVersion changes', async () => {
		const db = openDb()
		try {
			seedWork(db)
			await seedRun(db, makeSpec({ verifierVersion: 'v1' }))
			const second = registerFauxProvider({ api: 'agrt-contract' })
			try {
				respondOnce(second)
				const rerun = await runAgent(
					makeSpec({ verifierVersion: 'v2' }),
					{ chapter: 'ch01' },
					ctxFor(second, { db }),
				)
				expect(second.state.callCount).toBe(1)
				expect(rerun.status).toBe('ok')
			} finally {
				second.unregister()
			}
		} finally {
			db.close()
		}
	})

	it('does not invoke the submission verifier on the reuse path', async () => {
		const db = openDb()
		try {
			seedWork(db)
			await seedRun(db, makeSpec())
			// `verify` is a per-submission pipeline, not a total output
			// predicate: it never runs over a journaled hit. Verifier semantic
			// changes invalidate reuse through verifierVersion (covered above).
			const verify = vi.fn((output: Output) => ({
				accepted: output,
				rejected: [],
			}))
			const second = registerFauxProvider({ api: 'agrt-contract' })
			try {
				second.setResponses([])
				const hit = await runAgent(
					makeSpec({ verify }),
					{ chapter: 'ch01' },
					ctxFor(second, { db }),
				)
				expect(hit.status).toBe('ok')
				expect(second.state.callCount).toBe(0)
				expect(verify).not.toHaveBeenCalled()
			} finally {
				second.unregister()
			}
		} finally {
			db.close()
		}
	})

	it('misses when the stored output fails the current schema parse', async () => {
		const db = openDb()
		try {
			seedWork(db)
			await seedRun(db, makeSpec())
			// Poison the stored result so it no longer matches the schema: the
			// hit path must reject it instead of handing malformed data back.
			db.prepare(
				`UPDATE agent_run SET result_json = ? WHERE status = 'ok'`,
			).run(JSON.stringify({ summary: 42, characters: 'not-an-array' }))
			const second = registerFauxProvider({ api: 'agrt-contract' })
			try {
				respondOnce(second)
				const rerun = await runAgent(
					makeSpec(),
					{ chapter: 'ch01' },
					ctxFor(second, { db }),
				)
				expect(second.state.callCount).toBe(1)
				expect(rerun.status).toBe('ok')
			} finally {
				second.unregister()
			}
		} finally {
			db.close()
		}
	})

	it('propagates a verifyReadEvidence exception out of the reuse check', async () => {
		const db = openDb()
		try {
			seedWork(db)
			await seedRun(db, makeSpec())
			const throwing = makeSpec({
				verifyReadEvidence: () => {
					throw new Error('evidence verifier exploded')
				},
			})
			const second = registerFauxProvider({ api: 'agrt-contract' })
			try {
				second.setResponses([])
				await expect(
					runAgent(throwing, { chapter: 'ch01' }, ctxFor(second, { db })),
				).rejects.toThrow('evidence verifier exploded')
				expect(second.state.callCount).toBe(0)
			} finally {
				second.unregister()
			}
		} finally {
			db.close()
		}
	})

	it('misses when verifyReadEvidence rejects the stored output', async () => {
		const db = openDb()
		try {
			seedWork(db)
			await seedRun(db, makeSpec())
			const rejecting = makeSpec({
				verifyReadEvidence: (output) => ({
					accepted: output,
					rejected: [
						{
							item: output,
							pointer: '',
							reason: 'evidence no longer sufficient',
						},
					],
				}),
			})
			const second = registerFauxProvider({ api: 'agrt-contract' })
			try {
				respondRepeatedly(second)
				await runAgent(
					rejecting,
					{ chapter: 'ch01' },
					ctxFor(second, { db }),
				)
				expect(second.state.callCount).toBeGreaterThan(0)
			} finally {
				second.unregister()
			}
		} finally {
			db.close()
		}
	})

	it('does not reuse across differing verifierVersion presence', async () => {
		const db = openDb()
		try {
			seedWork(db)
			await seedRun(db, makeSpec({ verifierVersion: 'v1' }))
			const second = registerFauxProvider({ api: 'agrt-contract' })
			try {
				respondOnce(second)
				// Same everything except the version key disappears entirely.
				const rerun = await runAgent(
					makeSpec(),
					{ chapter: 'ch01' },
					ctxFor(second, { db }),
				)
				expect(second.state.callCount).toBe(1)
				expect(rerun.status).toBe('ok')
			} finally {
				second.unregister()
			}
		} finally {
			db.close()
		}
	})

	it('revalidates the hit against the current evidence verifier', async () => {
		const db = openDb()
		try {
			seedWork(db)
			await seedRun(db, makeSpec({ verifierVersion: 'v1' }))
			const verifyReadEvidence = vi.fn((output: Output) => ({
				accepted: output,
				rejected: [],
			}))
			const second = registerFauxProvider({ api: 'agrt-contract' })
			try {
				second.setResponses([])
				const hit = await runAgent(
					makeSpec({ verifierVersion: 'v1', verifyReadEvidence }),
					{ chapter: 'ch01' },
					ctxFor(second, { db }),
				)
				expect(hit.status).toBe('ok')
				expect(second.state.callCount).toBe(0)
				// The hit revalidated under the current evidence verifier even
				// though nothing was sent to the model.
				expect(verifyReadEvidence).toHaveBeenCalled()
			} finally {
				second.unregister()
			}
		} finally {
			db.close()
		}
	})

	it('propagates a tool exception thrown during read replay', async () => {
		const db = openDb()
		try {
			seedWork(db)
			const page = {
				content: [{ type: 'text' as const, text: 'page text' }],
				details: {},
			}
			const toolSpec = (
				execute: (id: string, params: { id: string }) => Promise<typeof page>,
			) =>
				makeSpec({
					verifyReadsOnReuse: true,
					tools: [
						{
							name: 'read_source',
							label: 'Read source',
							description: 'Read a source page',
							parameters: obj({ id: str() }),
							execute: (callId, params) => execute(callId, params as { id: string }),
						},
					],
				})
			const first = registerFauxProvider({ api: 'agrt-contract' })
			try {
				first.setResponses([
					fauxAssistantMessage(fauxToolCall('read_source', { id: 'p1' }), {
						stopReason: 'toolUse',
					}),
					fauxAssistantMessage(fauxToolCall('submit_preview', validArgs), {
						stopReason: 'toolUse',
					}),
				])
				const result = await runAgent(
					toolSpec(async () => page),
					{ chapter: 'ch01' },
					ctxFor(first, { db }),
				)
				expect(result.status).toBe('ok')
			} finally {
				first.unregister()
			}
			// On reuse, replaying the read throws: a failing tool is a real error,
			// not a cache miss — it must propagate out of the run.
			const second = registerFauxProvider({ api: 'agrt-contract' })
			try {
				second.setResponses([])
				await expect(
					runAgent(
						toolSpec(async () => {
							throw new Error('read backend exploded')
						}),
						{ chapter: 'ch01' },
						ctxFor(second, { db }),
					),
				).rejects.toThrow('read backend exploded')
				expect(second.state.callCount).toBe(0)
			} finally {
				second.unregister()
			}
		} finally {
			db.close()
		}
	})
})
