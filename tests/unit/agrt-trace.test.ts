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
import { arr, compile, obj, str } from '@earendil-works/pi-schema'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
	type AgentContext,
	type AgentSpec,
	runAgent,
} from '../../packages/creator/src/agent/index.js'
import {
	agentRunDigest,
	agentRunStats,
	listAgentRunStages,
	listAgentRuns,
	listRunsCommand,
	readAgentRun,
	readRunCommand,
} from '../../packages/creator/src/agent/trace.js'
import { commands } from '../../packages/creator/src/contract/index.js'
import { openProjectDatabase } from '../../packages/creator/src/project/database.js'

const outputSchema = obj({
	summary: str(),
	evidence: arr(str()),
})

function makeSpec(
	overrides: Partial<
		AgentSpec<{ chapter: string }, { summary: string; evidence: string[] }>
	> = {},
): AgentSpec<{ chapter: string }, { summary: string; evidence: string[] }> {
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
		budget: { turns: 2, softAt: 1 },
		onExhausted: 'finalize',
		scope: {
			workId: 'w1',
			stage: 'preview',
			chapterId: 'ch01',
			key: 'preview:ch01',
		},
		...overrides,
	}
}

function ctxFor(
	provider: ReturnType<typeof registerFauxProvider>,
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

function seedWork(db: DatabaseSync) {
	db.prepare(
		`INSERT INTO work (work_id, title, queue_pos, status, created_at)
		 VALUES ('w1', '测试作品', 1, 'active', 1)`,
	).run()
}

async function runOnce(
	db: DatabaseSync,
	api: string,
	spec: AgentSpec<
		{ chapter: string },
		{ summary: string; evidence: string[] }
	> = makeSpec(),
) {
	const provider = registerFauxProvider({ api })
	try {
		provider.setResponses([
			fauxAssistantMessage(
				fauxToolCall('submit_preview', { summary: '摘要', evidence: [] }),
				{ stopReason: 'toolUse' },
			),
		])
		const result = await runAgent(
			spec,
			{ chapter: 'ch01' },
			ctxFor(provider, { db }),
		)
		expect(result.status).toBe('ok')
		return result
	} finally {
		provider.unregister()
	}
}

describe('agent trace read model', () => {
	let directory: string
	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), 'agrt-trace-'))
	})
	afterEach(async () => {
		await rm(directory, { recursive: true, force: true })
	})

	it('lists journal runs newest-first with usage, prompt version and outcome', async () => {
		const db = openDb(directory)
		try {
			seedWork(db)
			const result = await runOnce(db, 'agrt-trace-list')
			const page = listAgentRuns(db, { workId: 'w1', chapterId: 'ch01' })
			expect(page.total).toBe(1)
			expect(page.hasMore).toBe(false)
			const [run] = page.runs
			expect(run.runId).toBe(result.runId)
			expect(run.stage).toBe('preview')
			expect(run.promptId).toBe('preview.chapter')
			expect(run.promptVersion).toBe(1)
			expect(run.status).toBe('ok')
			expect(run.usage).not.toBeNull()
			expect(run.usage?.input).toBeGreaterThanOrEqual(0)
			expect(run.unresolvedCount).toBe(0)
			// Filters: wrong chapter/stage yield nothing.
			expect(listAgentRuns(db, { workId: 'w1', chapterId: 'ch02' }).total).toBe(
				0,
			)
			expect(listAgentRuns(db, { workId: 'w1', stage: 'writing' }).total).toBe(
				0,
			)
			expect(listAgentRuns(db, { workId: 'w1', stage: 'preview' }).total).toBe(
				1,
			)
			expect(listAgentRunStages(db, 'w1')).toEqual(['preview'])
		} finally {
			db.close()
		}
	})

	it('paginates runs and reports totals across pages', async () => {
		const db = openDb(directory)
		try {
			seedWork(db)
			// Distinct scope keys so runs do not reuse one another.
			for (const index of [0, 1, 2]) {
				await runOnce(
					db,
					`agrt-trace-page-${index}`,
					makeSpec({
						scope: {
							workId: 'w1',
							stage: 'preview',
							chapterId: 'ch01',
							key: `preview:ch01:segment:${index}`,
						},
					}),
				)
			}
			const first = listRunsCommand(db, { workId: 'w1', page: 0, pageSize: 2 })
			expect(first.total).toBe(3)
			expect(first.runs).toHaveLength(2)
			expect(first.hasMore).toBe(true)
			expect(first.stages).toEqual(['preview'])
			const second = listRunsCommand(db, { workId: 'w1', page: 1, pageSize: 2 })
			expect(second.runs).toHaveLength(1)
			expect(second.hasMore).toBe(false)
			// Pages are disjoint.
			const ids = new Set(
				[...first.runs, ...second.runs].map((run) => run.runId),
			)
			expect(ids.size).toBe(3)
		} finally {
			db.close()
		}
	})

	it('expands one run with loop statistics and compact creator-facing events', async () => {
		const db = openDb(directory)
		try {
			seedWork(db)
			const result = await runOnce(db, 'agrt-trace-detail')
			const detail = readAgentRun(db, 'w1', result.runId)
			expect(detail).toBeDefined()
			expect(detail?.summary.runId).toBe(result.runId)
			expect(detail?.stats.turns).toBeGreaterThanOrEqual(1)
			expect(detail?.stats.verifyAttempts).toBeGreaterThanOrEqual(1)
			expect(detail?.stats.verifyRejections).toBe(0)
			const kinds = detail?.events.map((event) => event.kind) ?? []
			expect(kinds).toContain('request')
			expect(kinds).toContain('verify')
			// Summary payloads are compact scalars, never the raw stored objects.
			const request = detail?.events.find((event) => event.kind === 'request')
			expect(request?.payload).toMatchObject({
				input: expect.any(Number),
				output: expect.any(Number),
				cacheRead: expect.any(Number),
			})
			// Summary detail omits raw result/unresolved payloads.
			expect(detail?.result).toBeUndefined()
			expect(detail?.unresolved).toBeUndefined()
		} finally {
			db.close()
		}
	})

	it('exposes raw result payloads only at full detail for the collapsed section', async () => {
		const db = openDb(directory)
		try {
			seedWork(db)
			const result = await runOnce(db, 'agrt-trace-full')
			const full = readAgentRun(db, 'w1', result.runId, { detail: 'full' })
			expect(full?.result).toEqual({ summary: '摘要', evidence: [] })
			// The command facade shapes the contract union.
			const found = readRunCommand(db, {
				workId: 'w1',
				runId: result.runId,
				detail: 'full',
			})
			expect(found.found).toBe(true)
			if (found.found) {
				expect(found.result).toEqual({ summary: '摘要', evidence: [] })
			}
			const missing = readRunCommand(db, {
				workId: 'w1',
				runId: 'does-not-exist',
			})
			expect(missing.found).toBe(false)
		} finally {
			db.close()
		}
	})

	it('digests recent runs for the chat read_trace tool without payloads', async () => {
		const db = openDb(directory)
		try {
			seedWork(db)
			await runOnce(db, 'agrt-trace-digest')
			const digest = agentRunDigest(db, { workId: 'w1', chapterId: 'ch01' })
			expect(digest).toHaveLength(1)
			expect(digest[0].stats.turns).toBeGreaterThanOrEqual(1)
			expect('result' in digest[0]).toBe(false)
			expect(
				agentRunDigest(db, { workId: 'w1', chapterId: 'ch99' }),
			).toHaveLength(0)
		} finally {
			db.close()
		}
	})

	it('passes the command output schema validation both for the list and the detail', async () => {
		const db = openDb(directory)
		try {
			seedWork(db)
			const result = await runOnce(db, 'agrt-trace-schema')
			const listOut = compile(commands['agentTrace.runs'].output)
			const list = listRunsCommand(db, { workId: 'w1' })
			if (!listOut.check(list)) {
				expect.unreachable(
					'agentTrace.runs output fails its own contract schema',
				)
			}
			const detailOut = compile(commands['agentTrace.run'].output)
			for (const detail of ['summary', 'full'] as const) {
				const one = readRunCommand(db, {
					workId: 'w1',
					runId: result.runId,
					detail,
				})
				if (!detailOut.check(one)) {
					expect.unreachable(
						`agentTrace.run ${detail} output fails its contract schema`,
					)
				}
			}
			const missing = readRunCommand(db, { workId: 'w1', runId: 'nope' })
			if (!detailOut.check(missing)) {
				expect.unreachable(
					'agentTrace.run not-found output fails its contract schema',
				)
			}
			// Stats derive purely from the event stream.
			const stats = agentRunStats(db, result.runId)
			expect(stats.turns).toBeGreaterThanOrEqual(1)
		} finally {
			db.close()
		}
	})
})
