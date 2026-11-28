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
import { arr, obj, str } from '@earendil-works/pi-schema'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
	type AgentContext,
	type AgentSpec,
	runAgent,
	runStructured,
	stubOldToolResults,
} from '../../packages/creator/src/agent/index.js'
import {
	openProjectDatabase,
	projectDatabaseVersion,
} from '../../packages/creator/src/project/database.js'

type Output = {
	summary: string
	characters: {
		name: string
		aliases: string[]
		description: string
		evidence: string[]
	}[]
}

const outputSchema = obj({
	summary: str(),
	characters: arr(
		obj({
			name: str(),
			aliases: arr(str()),
			description: str(),
			evidence: arr(str()),
		}),
	),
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

function openDb(directory: string): DatabaseSync {
	return openProjectDatabase(join(directory, 'project.db'), true)
}

function seedWork(db: DatabaseSync) {
	db.prepare(
		`INSERT INTO work (work_id, title, queue_pos, status, created_at)
		 VALUES ('w1', '测试作品', 1, 'active', 1)`,
	).run()
}

describe('agent kernel', () => {
	let directory: string
	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), 'agrt-agent-'))
	})
	afterEach(async () => {
		await rm(directory, { recursive: true, force: true })
	})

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
		const stubbed = stubOldToolResults(messages as never, {
			contextWindow: 500,
		})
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
