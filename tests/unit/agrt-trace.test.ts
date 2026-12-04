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
import { startAgentRun } from '../../packages/creator/src/agent/kernel.js'
import {
	agentRunStats,
	listAgentRunStages,
	listAgentRuns,
	listRunsCommand,
	readAgentRun,
	readRunCommand,
} from '../../packages/creator/src/agent/trace.js'
import { commands } from '../../packages/creator/src/contract/index.js'
import {
	buildTextModel,
	createTextStream,
} from '../../packages/creator/src/models/text/index.js'
import { openProjectDatabase } from '../../packages/creator/src/project/database.js'
import { ChapterScheduler } from '../../packages/creator/src/scheduler/chapter/index.js'
import { kernelSseTurn } from '../fixtures/kernel-sse.js'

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
		verifierVersion: '1',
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

	it('records a cache hit under its current parent without copying the cached result', async () => {
		const db = openDb(directory)
		const provider = registerFauxProvider({ api: 'agrt-trace-cache' })
		try {
			seedWork(db)
			provider.setResponses([
				fauxAssistantMessage(
					fauxToolCall('submit_preview', { summary: '摘要', evidence: [] }),
					{ stopReason: 'toolUse' },
				),
			])
			const spec = makeSpec()
			const input = { chapter: 'ch01' }
			const original = await runAgent(spec, input, ctxFor(provider, { db }))
			const parent = startAgentRun({
				prompt: { id: 'test.synthesis', version: 1 },
				role: 'fast',
				scope: { workId: 'w1', stage: 'synthesis', key: 'synthesis:ch01' },
				model: provider.getModel(),
				input,
				db,
			})
			const reused = await runAgent(
				spec,
				input,
				ctxFor(provider, { db, parentRunId: parent.runId }),
			)
			parent.finalize('ok')
			expect(reused).toEqual(original)
			expect(provider.state.callCount).toBe(1)
			const hits = listAgentRuns(db, { workId: 'w1' }).runs.filter(
				(run) => run.parentRunId === parent.runId,
			)
			expect(hits).toHaveLength(1)
			const hit = readAgentRun(db, 'w1', hits[0].runId, { detail: 'full' })
			expect(hit?.summary).toMatchObject({
				workflowId: parent.runId,
				reusedFromRunId: original.runId,
				stage: 'preview',
			})
			expect(hit?.result).toBeUndefined()
			expect(hit?.events).toMatchObject([
				{
					kind: 'cache',
					payload: { decision: 'hit', reason: 'matching_result' },
				},
			])
			expect(await runAgent(spec, input, ctxFor(provider, { db }))).toEqual(
				original,
			)
			expect(provider.state.callCount).toBe(1)
		} finally {
			provider.unregister()
			db.close()
		}
	})

	it('records unresolved issues when reusing a partial result without copying the result', async () => {
		const db = openDb(directory)
		const provider = registerFauxProvider({ api: 'agrt-trace-partial-cache' })
		try {
			seedWork(db)
			const issue = { pointer: '/evidence/0', reason: 'Evidence is missing' }
			provider.setResponses(
				Array.from({ length: 4 }, () =>
					fauxAssistantMessage(
						fauxToolCall('submit_preview', {
							summary: '摘要',
							evidence: ['p1'],
						}),
						{ stopReason: 'toolUse' },
					),
				),
			)
			const spec = makeSpec({
				verify: (output) => ({
					accepted: { ...output, evidence: [] },
					rejected: [{ ...issue, item: output.evidence[0] }],
				}),
			})
			const input = { chapter: 'ch01' }
			const original = await runAgent(spec, input, ctxFor(provider, { db }))
			expect(original).toMatchObject({ status: 'partial', unresolved: [issue] })
			const requests = provider.state.callCount
			expect(await runAgent(spec, input, ctxFor(provider, { db }))).toEqual(
				original,
			)
			expect(provider.state.callCount).toBe(requests)
			const hit = listAgentRuns(db, { workId: 'w1' }).runs.find(
				(run) => run.reusedFromRunId === original.runId,
			)
			expect(hit).toMatchObject({ status: 'partial', unresolvedCount: 1 })
			if (!hit) throw new Error('Missing cache hit')
			expect(
				readAgentRun(db, 'w1', hit.runId, { detail: 'full' }),
			).toMatchObject({
				result: undefined,
				unresolved: [issue],
			})
		} finally {
			provider.unregister()
			db.close()
		}
	})

	it('groups journal runs per step attempt: write and review carry their own step identity across a cached write and a streamed review with an HTTP retry', async () => {
		const db = openDb(directory)
		const provider = registerFauxProvider({ api: 'agrt-trace-workflow' })
		try {
			seedWork(db)
			const input = { chapter: 'ch01' }
			const write = makeSpec({
				scope: {
					workId: 'w1',
					stage: 'writing',
					chapterId: 'ch01',
					key: 'writing:ch01',
				},
			})
			provider.setResponses([
				fauxAssistantMessage(
					fauxToolCall('submit_preview', { summary: '摘要', evidence: [] }),
					{ stopReason: 'toolUse' },
				),
			])
			const original = await runAgent(write, input, ctxFor(provider, { db }))
			const model = buildTextModel({
				baseUrl: 'https://relay.invalid/v1',
				apiKey: 'offline-placeholder',
				format: 'openai-completions',
				model: 'devin-swe-2-1',
				contextWindow: 4096,
				compat: 'auto',
			})
			let calls = 0
			const stream = createTextStream({
				streaming: true,
				fetch: async () =>
					++calls === 1
						? new Response('', {
								status: 429,
								headers: { 'retry-after-ms': '1' },
							})
						: kernelSseTurn('not persisted as telemetry', [
								{
									name: 'submit_preview',
									args: { summary: '摘要', evidence: [] },
								},
							]),
			})
			const review = makeSpec({
				scope: {
					workId: 'w1',
					stage: 'review',
					chapterId: 'ch01',
					key: 'review:ch01',
				},
			})
			const reviewContext: AgentContext = {
				model,
				stream: (current, context, options) =>
					stream(current, context, {
						...options,
						apiKey: 'offline-placeholder',
					} as Parameters<typeof stream>[2]),
				db,
			}
			const queue = new ChapterScheduler(db, {
				async write({ signal }) {
					await runAgent(write, input, ctxFor(provider, { db, signal }))
				},
				async review({ signal }) {
					await runAgent(review, input, { ...reviewContext, signal })
				},
				async stage() {
					return []
				},
				async isDrawn() {
					return false
				},
				async draw() {
					throw new Error('Unexpected draw')
				},
				async pickAssetCandidate() {
					throw new Error('Unexpected pick')
				},
				async placeholder() {
					throw new Error('Unexpected placeholder')
				},
			})
			// IPC-09：workflow 身份按步骤尝试而非整个章节 run 聚合——写步骤的
			// journal 行共享写步骤的 stepId，审稿行共享审稿的 stepId；两者是
			// 不同的身份（见 run_step.step_id，也是 chapterRecord 事件的 runId）。
			let writeWorkflowId: string
			let reviewWorkflowId: string
			try {
				queue.start('w1', ['ch01'])
				queue.confirmVisual('w1')
				await queue.idle()
				const [workflow] = queue.runLog('w1')
				expect(workflow.steps.map((step) => step.status)).toEqual([
					'completed',
					'completed',
					'completed',
				])
				const writeStep = workflow.steps.find(
					(step) => step.purpose === 'write',
				)
				const reviewStep = workflow.steps.find(
					(step) => step.purpose === 'review',
				)
				writeWorkflowId = writeStep?.stepId ?? ''
				reviewWorkflowId = reviewStep?.stepId ?? ''
				expect(writeWorkflowId).toEqual(expect.any(String))
				expect(reviewWorkflowId).toEqual(expect.any(String))
				expect(writeWorkflowId).not.toBe(reviewWorkflowId)
			} finally {
				queue.dispose()
			}
			expect(provider.state.callCount).toBe(1)
			expect(calls).toBe(2)
			// 写步骤的 journal 行（缓存命中的记账行）归在写步骤身份下。
			const writeRuns = listRunsCommand(db, {
				workId: 'w1',
				workflowId: writeWorkflowId,
			}).runs
			expect(writeRuns).toContainEqual(
				expect.objectContaining({
					workflowId: writeWorkflowId,
					stage: 'writing',
					reusedFromRunId: original.runId,
				}),
			)
			// 审稿的 journal 行归在审稿步骤身份下——与写步骤互不混组。
			const workflowRuns = listRunsCommand(db, {
				workId: 'w1',
				workflowId: reviewWorkflowId,
			}).runs
			expect(workflowRuns.length).toBeGreaterThanOrEqual(1)
			const reviewRun = workflowRuns.find((run) => run.stage === 'review')
			expect(reviewRun?.status).toBe('ok')
			// IPC-09 接缝：agentTrace.chapterRecords 重建的审稿记录 runId 与
			// run_step.step_id（= chapterRecord 事件载荷 runId 的唯一来源）
			// 同值——journal 持久记录与实时事件按它对齐成同一张卡。
			const { listChapterStepRecords } = await import(
				'../../packages/creator/src/agent/trace.js'
			)
			const records = listChapterStepRecords(db, {
				workId: 'w1',
				chapterId: 'ch01',
			})
			const reviewRecord = records.find((record) => record.step === 'review')
			expect(reviewRecord?.runId).toBe(reviewWorkflowId)
			const detail = readAgentRun(db, 'w1', reviewRun?.runId ?? '')
			const events = detail?.events ?? []
			const attempts = events.filter((event) => event.kind === 'model_attempt')
			expect(attempts).toHaveLength(2)
			const call = events.find((event) => event.kind === 'request')
				?.payload as {
				modelCallId: string
			}
			expect(call.modelCallId).toEqual(expect.any(String))
			expect(attempts.map((event) => event.payload)).toMatchObject([
				{
					modelCallId: call.modelCallId,
					attempt: 1,
					status: 'http_error',
					httpStatus: 429,
				},
				{
					modelCallId: call.modelCallId,
					attempt: 2,
					status: 'completed',
					firstTokenMs: expect.any(Number),
					retryReason: 'transport',
					streamed: true,
				},
			])
			expect(attempts[0].payload).not.toMatchObject({
				modelAttemptId: (attempts[1].payload as { modelAttemptId: string })
					.modelAttemptId,
			})
			expect(
				events.find((event) => event.kind === 'tool_call')?.payload,
			).toMatchObject({
				modelCallId: call.modelCallId,
				toolCallId: 'call_fixture_0',
			})
			expect(detail?.stats.retries).toBe(1)
			expect(JSON.stringify(events)).not.toContain('not persisted as telemetry')
		} finally {
			provider.unregister()
			db.close()
		}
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
