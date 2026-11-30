/**
 * Deterministic, offline orchestration failure evaluation suite (P2-8).
 *
 * Covers the seven high-signal failure classes wired into the CI gate under
 * `NL_REPLAY=strict`:
 *  1. Material update after an identical brief / scope (cache invalidation & force-retry)
 *  2. Resubmission and escalation after `verify` throws
 *  3. Concurrent dual-dispatch on the same scope
 *  4. Restart commit boundaries (journal crash recovery & ChapterScheduler resume)
 *  5. Stream interruption, caller cancellation, and chat replay gap isolation
 *  6. Partial specialist failure during parallel `spawn_agent` fan-out
 *  7. Turn budget exhaustion and explicit `RunBudget` (`SpendBudgetError`) caps
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import {
	registerFauxProvider,
	streamSimple,
} from '@earendil-works/pi-ai/compat'
import {
	fauxAssistantMessage,
	fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux'
import { arr, obj, str } from '@earendil-works/pi-schema'
import type { ImageQueueItem } from '@novelive/format/model'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
	type AgentContext,
	AgentRunError,
	type AgentSpec,
	runAgent,
} from '../../packages/creator/src/agent/index.js'
import { EventReplay } from '../../packages/creator/src/chat/events.js'
import {
	runSubagent,
	type SubagentDispatch,
	spawnTool,
} from '../../packages/creator/src/chat/subagent.js'
import type { EventEnvelope } from '../../packages/creator/src/contract/index.js'
import { openProjectDatabase } from '../../packages/creator/src/project/database.js'
import { Project } from '../../packages/creator/src/project/index.js'
import { ChapterScheduler } from '../../packages/creator/src/scheduler/chapter/index.js'
import {
	projectSpend,
	SpendBudgetError,
} from '../../packages/creator/src/usage/spend.js'
import { ref, series } from '../fixtures/project-schema/seed.js'
import { ScriptedWorker } from '../fixtures/scheduler/m1b/worker.js'

type PreviewOutput = {
	summary: string
	characters: { name: string; evidence: string[] }[]
}

const previewSchema = obj({
	summary: str(),
	characters: arr(obj({ name: str(), evidence: arr(str()) })),
})

type PreviewInput = { chapter: string; materialRevision: string }

function makePreviewSpec(
	overrides: Partial<AgentSpec<PreviewInput, PreviewOutput>> = {},
): AgentSpec<PreviewInput, PreviewOutput> {
	return {
		prompt: { id: 'eval.orchestration.preview', version: 1 },
		role: 'fast',
		finishTool: {
			name: 'submit_preview',
			description: 'Submit the chapter preview',
		},
		system: () => [{ title: 'role', body: 'Preview extractor.' }],
		context: (input) => [
			{ type: 'text', text: `rev=${input.materialRevision}` },
		],
		task: () => 'Submit preview.',
		tools: [],
		output: previewSchema,
		verifierVersion: '1',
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
		 VALUES (?, '评测作品', 1, 'active', 1)`,
	).run(workId)
}

const offlineConnection = {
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

function toolCallSse(id: string, name: string, args: unknown) {
	return sseResponse([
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
			usage: { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 },
		},
	])
}

function textSse(text: string) {
	return sseResponse([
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
			usage: { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 },
		},
	])
}

describe('orchestration failure evals', () => {
	let directory: string

	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), 'eval-orch-'))
	})

	afterEach(async () => {
		await rm(directory, { recursive: true, force: true })
	})

	describe('1. material update & cache invalidation / force-retry', () => {
		it('invalidates journal reuse when material revision changes and supports explicit force-retry over partial', async () => {
			using db = openProjectDatabase(join(directory, 'project.db'), true)
			seedWork(db)
			const provider = registerFauxProvider({ api: 'eval-orch-cache' })
			try {
				const rev1Out: PreviewOutput = {
					summary: 'v1 摘要',
					characters: [{ name: '甲', evidence: ['p0001'] }],
				}
				const rev2Out: PreviewOutput = {
					summary: 'v2 改稿后摘要',
					characters: [{ name: '乙', evidence: ['p0002'] }],
				}
				provider.setResponses([
					fauxAssistantMessage(fauxToolCall('submit_preview', rev1Out), {
						stopReason: 'toolUse',
					}),
					fauxAssistantMessage(fauxToolCall('submit_preview', rev2Out), {
						stopReason: 'toolUse',
					}),
				])

				const spec = makePreviewSpec()
				const first = await runAgent(
					spec,
					{ chapter: 'ch01', materialRevision: 'rev-1' },
					ctxFor(provider, { db }),
				)
				expect(first.status).toBe('ok')
				expect(provider.state.callCount).toBe(1)

				// Identical snapshot reuses journal without another model call.
				const reused = await runAgent(
					spec,
					{ chapter: 'ch01', materialRevision: 'rev-1' },
					ctxFor(provider, { db }),
				)
				expect(reused.status).toBe('ok')
				expect(reused.runId).toBe(first.runId)
				expect(provider.state.callCount).toBe(1)

				// Material revision update invalidates journal and produces fresh output.
				const updated = await runAgent(
					spec,
					{ chapter: 'ch01', materialRevision: 'rev-2' },
					ctxFor(provider, { db }),
				)
				expect(updated.status).toBe('ok')
				expect(updated.runId).not.toBe(first.runId)
				if (updated.status === 'ok') expect(updated.value).toEqual(rev2Out)
				expect(provider.state.callCount).toBe(2)

				// Explicit force-retry (reuse: false) bypasses an existing cached run
				// without disturbing sibling scopes.
				const forcedOut: PreviewOutput = {
					summary: '强制重试结果',
					characters: [{ name: '丙', evidence: ['p0003'] }],
				}
				provider.setResponses([
					fauxAssistantMessage(fauxToolCall('submit_preview', forcedOut), {
						stopReason: 'toolUse',
					}),
				])
				const retried = await runAgent(
					spec,
					{ chapter: 'ch01', materialRevision: 'rev-2' },
					ctxFor(provider, { db, reuse: false }),
				)
				expect(retried.status).toBe('ok')
				expect(retried.runId).not.toBe(updated.runId)
				if (retried.status === 'ok') expect(retried.value).toEqual(forcedOut)
			} finally {
				provider.unregister()
			}
		})
	})

	describe('2. verify throw and resubmission / escalation', () => {
		it('recovers cleanly when verify throws on attempt 1 and succeeds on resubmission', async () => {
			using db = openProjectDatabase(join(directory, 'project.db'), true)
			seedWork(db)
			const provider = registerFauxProvider({ api: 'eval-orch-verify-throw' })
			let verifyCalls = 0
			try {
				const cleanOutput: PreviewOutput = {
					summary: '修正后摘要',
					characters: [{ name: '张三', evidence: ['p0001'] }],
				}
				provider.setResponses([
					fauxAssistantMessage(
						fauxToolCall('submit_preview', {
							summary: '首次提交触发校验异常',
							characters: [],
						}),
						{ stopReason: 'toolUse' },
					),
					fauxAssistantMessage(fauxToolCall('submit_preview', cleanOutput), {
						stopReason: 'toolUse',
					}),
				])

				const spec = makePreviewSpec({
					verify: (output) => {
						verifyCalls += 1
						if (verifyCalls === 1) throw new Error('boom: unstable verifier')
						return { accepted: output, rejected: [] }
					},
				})
				const result = await runAgent(
					spec,
					{ chapter: 'ch01', materialRevision: 'rev-1' },
					ctxFor(provider, { db }),
				)
				expect(result.status).toBe('ok')
				if (result.status === 'ok') expect(result.value).toEqual(cleanOutput)
				expect(verifyCalls).toBe(2)

				const verifyEvents = db
					.prepare(
						`SELECT payload_json FROM agent_event WHERE run_id = ? AND kind = 'verify' ORDER BY seq`,
					)
					.all(result.runId) as { payload_json: string }[]
				expect(verifyEvents).toHaveLength(2)
				expect(
					JSON.parse(verifyEvents[0].payload_json).rejected[0].reason,
				).toContain('verify error: boom: unstable verifier')
				expect(JSON.parse(verifyEvents[1].payload_json).rejected).toEqual([])
			} finally {
				provider.unregister()
			}
		})

		it('escalates instead of returning ok when verify keeps throwing until turn exhaustion', async () => {
			using db = openProjectDatabase(join(directory, 'project.db'), true)
			seedWork(db)
			const provider = registerFauxProvider({
				api: 'eval-orch-verify-escalate',
			})
			try {
				const submission: PreviewOutput = {
					summary: '始终无法通过校验',
					characters: [],
				}
				provider.setResponses([
					fauxAssistantMessage(fauxToolCall('submit_preview', submission), {
						stopReason: 'toolUse',
					}),
					fauxAssistantMessage(fauxToolCall('submit_preview', submission), {
						stopReason: 'toolUse',
					}),
					fauxAssistantMessage(fauxToolCall('submit_preview', submission), {
						stopReason: 'toolUse',
					}),
					fauxAssistantMessage(fauxToolCall('submit_preview', submission), {
						stopReason: 'toolUse',
					}),
				])

				const spec = makePreviewSpec({
					budget: { turns: 1, softAt: 1 },
					onExhausted: 'escalate',
					verify: () => {
						throw new Error('persistent verifier failure')
					},
				})
				const result = await runAgent(
					spec,
					{ chapter: 'ch01', materialRevision: 'rev-1' },
					ctxFor(provider, { db }),
				)
				expect(result.status).toBe('escalated')
				const row = db
					.prepare('SELECT status FROM agent_run WHERE run_id = ?')
					.get(result.runId) as { status: string }
				expect(row.status).toBe('escalated')
			} finally {
				provider.unregister()
			}
		})
	})

	describe('3. concurrent dual-dispatch on the same scope', () => {
		it('handles two concurrent runs on the same scope without DB corruption and reuses the committed result afterwards', async () => {
			using db = openProjectDatabase(join(directory, 'project.db'), true)
			seedWork(db)
			const provider = registerFauxProvider({ api: 'eval-orch-dual' })
			try {
				const outA: PreviewOutput = {
					summary: '并发 A',
					characters: [{ name: '甲', evidence: ['p0001'] }],
				}
				const outB: PreviewOutput = {
					summary: '并发 B',
					characters: [{ name: '乙', evidence: ['p0002'] }],
				}
				provider.setResponses([
					fauxAssistantMessage(fauxToolCall('submit_preview', outA), {
						stopReason: 'toolUse',
					}),
					fauxAssistantMessage(fauxToolCall('submit_preview', outB), {
						stopReason: 'toolUse',
					}),
				])

				const spec = makePreviewSpec()
				const input: PreviewInput = {
					chapter: 'ch01',
					materialRevision: 'rev-dual',
				}
				const [resA, resB] = await Promise.all([
					runAgent(spec, input, ctxFor(provider, { db })),
					runAgent(spec, input, ctxFor(provider, { db })),
				])
				expect(resA.status).toBe('ok')
				expect(resB.status).toBe('ok')
				expect(resA.runId).not.toBe(resB.runId)

				const rows = db
					.prepare(
						`SELECT run_id, status FROM agent_run WHERE work_id = 'w1' AND scope_key = 'preview:ch01'`,
					)
					.all() as { run_id: string; status: string }[]
				expect(rows).toHaveLength(2)
				expect(rows.every((row) => row.status === 'ok')).toBe(true)

				// A third call on the same scope/input reuses the journal without another model call.
				const beforeThird = provider.state.callCount
				const resC = await runAgent(spec, input, ctxFor(provider, { db }))
				expect(resC.status).toBe('ok')
				expect(provider.state.callCount).toBe(beforeThird)
			} finally {
				provider.unregister()
			}
		})
	})

	describe('4. restart commit boundaries', () => {
		it('supersedes an unfinalized running journal row after a crash and commits fresh ok output', async () => {
			using db = openProjectDatabase(join(directory, 'project.db'), true)
			seedWork(db)
			db.prepare(
				`INSERT INTO agent_run
				 (run_id, work_id, stage, scope_key, prompt_id, prompt_version, role, model, api, input_hash, status, started_at)
				 VALUES ('crashed-run', 'w1', 'preview', 'preview:ch01', 'eval.orchestration.preview', 1, 'fast', 'faux', 'eval-orch-crash', 'stale-hash', 'running', 100)`,
			).run()

			const provider = registerFauxProvider({ api: 'eval-orch-crash' })
			try {
				const recoveredOut: PreviewOutput = {
					summary: '崩溃恢复后重新提交',
					characters: [{ name: '甲', evidence: ['p0001'] }],
				}
				provider.setResponses([
					fauxAssistantMessage(fauxToolCall('submit_preview', recoveredOut), {
						stopReason: 'toolUse',
					}),
				])

				const result = await runAgent(
					makePreviewSpec(),
					{ chapter: 'ch01', materialRevision: 'rev-1' },
					ctxFor(provider, { db }),
				)
				expect(result.status).toBe('ok')
				expect(result.runId).not.toBe('crashed-run')

				const crashed = db
					.prepare('SELECT status, ended_at FROM agent_run WHERE run_id = ?')
					.get('crashed-run') as { status: string; ended_at: number | null }
				expect(crashed.status).toBe('interrupted')
				expect(crashed.ended_at).not.toBeNull()
			} finally {
				provider.unregister()
			}
		})

		it('recovers an interrupted ChapterScheduler task on restart without re-running committed chapters', async () => {
			const root = join(directory, 'project')
			const project = await Project.create(root, series)
			const cg = (assetId: string): ImageQueueItem => ({ assetId, kind: 'cg' })
			let scheduler: ChapterScheduler | undefined
			try {
				project.tasks.registerWork({
					workId: ref.workId,
					title: series.title,
				})
				const firstWorker = new ScriptedWorker({
					ch1: [cg('cg-1')],
					ch2: [cg('cg-2')],
				})
				firstWorker.hold('write:ch2')
				scheduler = new ChapterScheduler(project.database, firstWorker)
				scheduler.start(ref.workId, ['ch1', 'ch2'])
				scheduler.confirmVisual(ref.workId)
				await scheduler.idle()
				expect(scheduler.snapshot(ref.workId)?.phase).toBe('confirm-first')

				// ch1 is committed (published). Start ch2 and simulate crash/dispose mid-flight.
				scheduler.continue(ref.workId)
				await vi.waitFor(() => {
					expect(firstWorker.calls).toContain('write:ch2')
				})
				scheduler.dispose()
				scheduler = undefined

				// Reopen scheduler on the same SQLite database with a fresh worker.
				const secondWorker = new ScriptedWorker({
					ch1: [cg('cg-1')],
					ch2: [cg('cg-2')],
				})
				scheduler = new ChapterScheduler(project.database, secondWorker)
				scheduler.continue(ref.workId)
				await scheduler.idle()

				expect(scheduler.snapshot(ref.workId)).toMatchObject({
					phase: 'done',
					chapters: [
						{ chapterId: 'ch1', status: 'published' },
						{ chapterId: 'ch2', status: 'published' },
					],
				})
				// ch1 was already committed before crash and must not be re-written or re-drawn.
				expect(secondWorker.calls).not.toContain('write:ch1')
				expect(secondWorker.calls).not.toContain('draw:cg-1')
				expect(secondWorker.calls).toContain('write:ch2')
			} finally {
				scheduler?.dispose()
				project.close()
			}
		})
	})

	describe('5. stream interruption, cancellation, and replay gap isolation', () => {
		it('retries a pre-finish stream interruption and records the retry event', async () => {
			using db = openProjectDatabase(join(directory, 'project.db'), true)
			seedWork(db)
			const provider = registerFauxProvider({ api: 'eval-orch-stream-retry' })
			try {
				const out: PreviewOutput = {
					summary: '流中断重试成功',
					characters: [{ name: '甲', evidence: ['p0001'] }],
				}
				provider.setResponses([
					fauxAssistantMessage('', {
						stopReason: 'error',
						errorMessage: 'network error: stream was interrupted',
					}),
					fauxAssistantMessage(fauxToolCall('submit_preview', out), {
						stopReason: 'toolUse',
					}),
				])

				const result = await runAgent(
					makePreviewSpec(),
					{ chapter: 'ch01', materialRevision: 'rev-1' },
					ctxFor(provider, { db }),
				)
				expect(result.status).toBe('ok')
				expect(provider.state.callCount).toBe(2)

				const retries = db
					.prepare(
						`SELECT COUNT(*) AS count FROM agent_event WHERE run_id = ? AND kind = 'retry'`,
					)
					.get(result.runId) as { count: number }
				expect(retries.count).toBe(1)
			} finally {
				provider.unregister()
			}
		})

		it('stops immediately on caller AbortSignal cancellation and finalizes the run as interrupted', async () => {
			using db = openProjectDatabase(join(directory, 'project.db'), true)
			seedWork(db)
			const provider = registerFauxProvider({ api: 'eval-orch-cancel' })
			const controller = new AbortController()
			try {
				provider.setResponses([
					fauxAssistantMessage('', {
						stopReason: 'aborted',
						errorMessage: 'aborted by caller',
					}),
				])
				controller.abort()

				await expect(
					runAgent(
						makePreviewSpec(),
						{ chapter: 'ch01', materialRevision: 'rev-1' },
						ctxFor(provider, { db, signal: controller.signal }),
					),
				).rejects.toSatisfy(
					(error: unknown) =>
						error instanceof AgentRunError && error.kind === 'cancelled',
				)

				const row = db
					.prepare(
						`SELECT status FROM agent_run WHERE work_id = 'w1' AND scope_key = 'preview:ch01'`,
					)
					.get() as { status: string }
				expect(row.status).toBe('interrupted')
				expect(provider.state.callCount).toBe(0)
			} finally {
				provider.unregister()
			}
		})

		it('flags replay gaps only for the evicted chat scope after stream interruption', () => {
			const replay = new EventReplay(2, 1024)
			const makeChatEvent = (seq: number, scopeId: string): EventEnvelope => ({
				scope: 'work',
				scopeId,
				seq,
				at: new Date(seq * 1000).toISOString(),
				event: {
					type: 'chat.message',
					payload: {
						workId: '1b4833c0-f854-4ca4-aec8-eea2752f030a',
						sessionId: 'session',
						headId: 'head',
						message: {
							id: `m-${seq}`,
							parentId: null,
							at: new Date(seq * 1000).toISOString(),
							kind: 'message',
							role: 'assistant',
							parts: [{ type: 'text', text: `chunk-${seq}` }],
						},
						status: 'streaming',
					},
				},
			})

			replay.append(makeChatEvent(1, 'w-overflow'))
			replay.append(makeChatEvent(2, 'w-healthy'))
			replay.append(makeChatEvent(3, 'w-overflow'))

			const overflowReplay = replay.list('w-overflow', 0, 'work')
			expect(overflowReplay.gap).toBe(true)
			expect(overflowReplay.events.map((item) => item.seq)).toEqual([3])

			const healthyReplay = replay.list('w-healthy', 0, 'work')
			expect(healthyReplay.gap).toBe(false)
			expect(healthyReplay.events.map((item) => item.seq)).toEqual([2])
		})
	})

	describe('6. partial specialist failure in parallel fan-out', () => {
		it('preserves done and partial specialist outcomes when a sibling specialist fails with HTTP 500', async () => {
			using db = openProjectDatabase(join(directory, 'project.db'), true)
			seedWork(db)

			const evidenceId =
				'ev:source/w1/ch0001/p0001/p0001@0123456789abcdef01234567:0-7'
			const readTool: AgentTool = {
				name: 'read_source',
				label: 'read_source',
				description: 'Read source text.',
				parameters: obj({ ids: str() }),
				async execute() {
					return {
						content: [
							{
								type: 'text' as const,
								text: `Evidence: ${evidenceId}\n\n芸娘出场。`,
							},
						],
						details: { evidenceId },
					}
				},
			}

			const fetchStub: typeof globalThis.fetch = async (input, init) => {
				const request = new Request(input, init)
				const body = (await request.json()) as {
					messages?: { role: string; content?: unknown }[]
				}
				const system = String(
					body.messages?.find((message) => message.role === 'system')
						?.content ?? '',
				)
				if (system.includes('investigator')) {
					if (!body.messages?.some(({ role }) => role === 'tool'))
						return toolCallSse('call-read', 'read_source', { ids: 'p0001' })
					return toolCallSse('call-inv', 'submit_findings', {
						claims: [
							{
								text: '第一章确有芸娘出场。',
								evidenceIds: [evidenceId],
								confidence: 'high',
							},
						],
						openQuestions: [],
					})
				}
				if (system.includes('continuity checker')) {
					// Never submits findings — exhausts turns into partial/incomplete.
					return textSse('仍在核对中，未调用提交工具。')
				}
				// bible_auditor fails with a transport error.
				return new Response('upstream failure', { status: 500 })
			}

			const [tool] = spawnTool(
				['investigator', 'continuity_checker', 'bible_auditor'],
				async (_toolCallId, dispatch: SubagentDispatch) =>
					runSubagent(offlineConnection, [readTool], dispatch, {
						workId: 'w1',
						language: 'zh-CN',
						fetch: fetchStub,
						db,
						parentRunId: 'parent-chat-run',
					}),
			)

			const result = await tool.execute('spawn-1', {
				delegations: [
					{ role: 'investigator', task: '核查芸娘首次出场' },
					{ role: 'continuity_checker', task: '核对前后称呼' },
					{ role: 'bible_auditor', task: '审计设定集条目' },
				],
			})
			const text = result.content
				.filter((part) => part.type === 'text')
				.map((part) => part.text)
				.join('\n')

			expect(text).toContain('[investigator] 核查芸娘首次出场')
			expect(text).toContain(`第一章确有芸娘出场。 [${evidenceId}]`)
			expect(text).toContain('[continuity_checker] 核对前后称呼 (incomplete)')
			expect(text).toContain(
				'[bible_auditor] 审计设定集条目\nDelegation failed:',
			)

			const childRuns = db
				.prepare(
					`SELECT scope_key, status FROM agent_run WHERE parent_run_id = 'parent-chat-run' ORDER BY scope_key`,
				)
				.all() as { scope_key: string; status: string }[]
			expect(childRuns.length).toBeGreaterThanOrEqual(2)
			expect(
				childRuns.some(
					(row) =>
						row.scope_key.includes('investigator') && row.status === 'ok',
				),
			).toBe(true)
		})
	})

	describe('7. budget exhaustion (turn budget & explicit RunBudget)', () => {
		it('blocks non-finish tools after turn budget exhaustion and returns partial with accepted items', async () => {
			using db = openProjectDatabase(join(directory, 'project.db'), true)
			seedWork(db)
			const provider = registerFauxProvider({ api: 'eval-orch-turn-budget' })
			let sideToolCalls = 0
			const lookupTool: AgentTool = {
				name: 'lookup_note',
				label: 'lookup_note',
				description: 'Look up a note.',
				parameters: obj({ id: str() }),
				async execute() {
					sideToolCalls += 1
					return {
						content: [{ type: 'text' as const, text: 'note content' }],
						details: undefined,
					}
				},
			}
			try {
				const partialIn: PreviewOutput = {
					summary: '部分有效',
					characters: [
						{ name: '有效角色', evidence: ['p0001'] },
						{ name: '无效引文角色', evidence: ['p9999'] },
					],
				}
				provider.setResponses([
					// Turn 1 (normal): submit partially invalid output.
					fauxAssistantMessage(fauxToolCall('submit_preview', partialIn), {
						stopReason: 'toolUse',
					}),
					// Turn 2 (forced): model tries to call non-finish tool -> must be blocked.
					fauxAssistantMessage(fauxToolCall('lookup_note', { id: 'n1' }), {
						stopReason: 'toolUse',
					}),
					// Turn 3 (forced): model still does not submit cleanly.
					fauxAssistantMessage('无法继续修正', { stopReason: 'stop' }),
				])

				const spec = makePreviewSpec({
					tools: [lookupTool],
					budget: { turns: 1, softAt: 1 },
					onExhausted: 'finalize',
					verify: (output) => ({
						accepted: {
							...output,
							characters: output.characters.filter((c) =>
								c.evidence.includes('p0001'),
							),
						},
						rejected: output.characters
							.filter((c) => !c.evidence.includes('p0001'))
							.map((item, idx) => ({
								item,
								pointer: `/characters/${idx}`,
								reason: 'unknown paragraph',
							})),
					}),
				})

				const result = await runAgent(
					spec,
					{ chapter: 'ch01', materialRevision: 'rev-1' },
					ctxFor(provider, { db }),
				)
				expect(sideToolCalls).toBe(0)
				expect(result.status).toBe('partial')
				if (result.status === 'partial') {
					expect(result.value.characters.map((c) => c.name)).toEqual([
						'有效角色',
					])
					expect(result.unresolved.length).toBeGreaterThan(0)
				}
			} finally {
				provider.unregister()
			}
		})

		it('enforces explicit RunBudget text token cap and image cap via SpendBudgetError before hitting upstream', async () => {
			using db = openProjectDatabase(join(directory, 'project.db'), true)
			seedWork(db)
			const textGuard = projectSpend(db, {
				runId: 'eval-budget-text',
				tokens: 20_000,
				images: 10,
				softFraction: 1,
				// Explicit declaration: the text model's reported usage overshoots
				// the requested output tokens, so reservations carry a factor of 5.
				modelBilling: { 'devin-swe-2-1': { outputOvershootFactor: 5 } },
			})
			const imageGuard = projectSpend(db, {
				runId: 'eval-budget-image',
				tokens: 200_000,
				images: 3,
				softFraction: 1,
				// Explicit declaration: the image slot model returns three
				// output candidates per requested image. usage/spend itself never
				// branches on the model id (spec §2).
				modelBilling: {
					'gpt-image-2.6-sunburst': {
						imageOutputsPerRequest: 3,
						imageMinTokensPerRequest: 31_000,
					},
				},
			})
			let textCalls = 0
			let imageCalls = 0

			const textReq = () =>
				new Request('https://relay.invalid/v1/chat/completions', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						model: 'devin-swe-2-1',
						max_tokens: 300,
						messages: [{ role: 'user', content: 'hello' }],
					}),
				})
			const imageReq = () =>
				new Request('https://relay.invalid/v1/images/generations', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						model: 'gpt-image-2.6-sunburst',
						prompt: 'test',
						n: 1,
					}),
				})

			// First text request fits within 20_000 token cap and reports 19_500 actual tokens.
			await textGuard(textReq(), async () => {
				textCalls += 1
				return new Response(
					JSON.stringify({
						usage: { prompt_tokens: 18_000, completion_tokens: 1_500 },
					}),
					{ headers: { 'content-type': 'application/json' } },
				)
			})
			expect(textCalls).toBe(1)

			// Second text request would exceed the 20_000 token cap -> SpendBudgetError, send never invoked.
			await expect(
				textGuard(textReq(), async () => {
					textCalls += 1
					return new Response('{}')
				}),
			).rejects.toThrow(SpendBudgetError)
			expect(textCalls).toBe(1)

			// First declared-3-outputs image (3 image units) fits within images=3; second throws SpendBudgetError before send.
			await imageGuard(imageReq(), async () => {
				imageCalls += 1
				return new Response(JSON.stringify({ data: [{ b64_json: 'AA==' }] }), {
					headers: { 'content-type': 'application/json' },
				})
			})
			expect(imageCalls).toBe(1)

			await expect(
				imageGuard(imageReq(), async () => {
					imageCalls += 1
					return new Response('{}')
				}),
			).rejects.toThrow(SpendBudgetError)
			expect(imageCalls).toBe(1)
		})
	})
})
