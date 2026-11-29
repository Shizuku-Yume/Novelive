import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ChatService } from '../../packages/creator/src/chat'
import {
	draftRulesFromEdits,
	draftRulesTool,
	generateSessionTitle,
} from '../../packages/creator/src/chat/organizer'
import { projectChat } from '../../packages/creator/src/chat/project'
import { createConfigStore } from '../../packages/creator/src/config'
import type { TextConnection } from '../../packages/creator/src/models/text'
import { Project } from '../../packages/creator/src/project'
import {
	openProjectDatabase,
	ProjectTasks,
} from '../../packages/creator/src/project/database'
import { ref, seed } from '../fixtures/project-schema/seed'
import { createTestCipher } from '../fixtures/test-cipher'

/**
 * Organizer abilities (slice E): session titles and rule drafting both run one
 * structured pass on the fast slot through the agent kernel. These tests drive
 * the real `createTextStream` transport against a synthetic OpenAI-completions
 * SSE endpoint — no cassette, no provider — so they cover the wire shape the
 * kernel emits (forced tool choice on the first turn) as well as the outputs.
 */

const connection: TextConnection = {
	baseUrl: 'https://relay.invalid/v1',
	apiKey: 'offline-placeholder',
	format: 'openai-completions',
	model: 'deepseek-v4.1-flash',
	contextWindow: 32_768,
	compat: 'auto',
}

function sse(events: unknown[]) {
	return new Response(
		`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`,
		{ headers: { 'content-type': 'text/event-stream' } },
	)
}

function toolCallEvents(name: string, args: unknown) {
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
								id: 'call_1',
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
			usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
		},
	]
}

function fetchReturning(events: unknown[], seen?: unknown[]) {
	return async (input: unknown, init?: RequestInit) => {
		if (seen) {
			const body = await new Request(input as RequestInfo, init).json()
			seen.push(body)
		}
		return sse(events)
	}
}

describe('organizer abilities', () => {
	let directory: string
	let db: DatabaseSync
	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), 'agrt-organizer-'))
		db = openProjectDatabase(join(directory, 'project.db'), true)
		new ProjectTasks(db).registerWork({ workId: 'w1', title: '纸船' })
	})
	afterEach(async () => {
		db.close()
		await rm(directory, { recursive: true, force: true })
	})

	it('generates a session title through the finish tool on the first turn', async () => {
		const seen: unknown[] = []
		const title = await generateSessionTitle(
			connection,
			{
				language: 'zh-CN',
				exchange:
					'creator: 把第三章的台词改得更口语\nassistant: 好的，我来定位场景',
			},
			{
				workId: 'w1',
				sessionId: 'session-1',
				db,
				fetch: fetchReturning(
					toolCallEvents('submit_title', { title: '第三章台词口语化' }),
					seen,
				) as typeof globalThis.fetch,
			},
		)
		expect(title).toBe('第三章台词口语化')
		// Structured runs force the finish tool on the first request (spec §2.1).
		const request = seen[0] as { tool_choice?: unknown }
		expect(JSON.stringify(request.tool_choice)).toContain('submit_title')
	})

	it('returns undefined instead of throwing when the title run escalates', async () => {
		// The model answers prose despite the forced tool choice; the run
		// escalates and the caller falls back to the placeholder title.
		const prose = [
			{
				choices: [
					{
						index: 0,
						delta: { role: 'assistant', content: '我想想……' },
						finish_reason: 'stop',
					},
				],
			},
			{
				choices: [],
				usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
			},
		]
		const title = await generateSessionTitle(
			connection,
			{ language: 'zh-CN', exchange: 'creator: 你好\nassistant: 你好' },
			{
				workId: 'w1',
				sessionId: 'session-prose',
				db,
				fetch: fetchReturning(prose) as typeof globalThis.fetch,
			},
		)
		expect(title).toBeUndefined()
	})

	it('distills rule drafts and verifies chapter scope against real chapters', async () => {
		const drafts = await draftRulesFromEdits(
			connection,
			{
				language: 'zh-CN',
				edits: [
					{
						chapterId: 'ch0001',
						sceneId: 'aabbcc11',
						previous: '凛说：“你难道不知道吗？”',
						next: '凛说：“你不知道。”',
					},
					{
						chapterId: 'ch0001',
						sceneId: 'aabbcc11',
						previous: '凛反问：“这有什么用？”',
						next: '凛说：“这没用。”',
					},
				],
				workRules: [],
				chapterRules: {},
				chapterIds: ['ch0001', 'ch0002'],
			},
			{
				workId: 'w1',
				passKey: 'test-pass',
				db,
				fetch: fetchReturning(
					toolCallEvents('submit_rule_drafts', {
						rules: [
							{
								text: '凛的台词不使用反问句',
								scope: 'chapter',
								chapterId: 'ch0001',
								evidence: '创作者两次把凛的反问句改成陈述句',
							},
							{
								text: '幻觉规则：不存在的章节',
								scope: 'chapter',
								chapterId: 'ch9999',
								evidence: '模型编造',
							},
						],
					}),
				) as typeof globalThis.fetch,
			},
		)
		// The hallucinated chapter id is rejected per-item; the valid draft survives.
		expect(drafts).toEqual([
			{
				text: '凛的台词不使用反问句',
				scope: 'chapter',
				chapterId: 'ch0001',
				evidence: '创作者两次把凛的反问句改成陈述句',
			},
		])
	})

	it('rejects drafts that restate existing rules verbatim', async () => {
		const drafts = await draftRulesFromEdits(
			connection,
			{
				language: 'zh-CN',
				edits: [
					{
						chapterId: 'ch0001',
						previous: '旧句',
						next: '新句',
					},
				],
				workRules: ['对白不使用反问句'],
				chapterRules: {},
				chapterIds: ['ch0001'],
			},
			{
				workId: 'w1',
				passKey: 'dedupe-pass',
				db,
				fetch: fetchReturning(
					toolCallEvents('submit_rule_drafts', {
						rules: [
							{
								text: '对白不使用反问句',
								scope: 'work',
								chapterId: null,
								evidence: '与已有规则重复',
							},
						],
					}),
				) as typeof globalThis.fetch,
			},
		)
		expect(drafts).toEqual([])
	})

	it('reuses the journal instead of re-calling the model for an identical pass', async () => {
		let calls = 0
		const countingFetch = (async (input: unknown, init?: RequestInit) => {
			calls++
			return fetchReturning(
				toolCallEvents('submit_title', { title: '日志复用' }),
			)(input, init)
		}) as typeof globalThis.fetch
		const input = {
			language: 'zh-CN',
			exchange: 'creator: 重写第五章\nassistant: 好的',
		}
		const first = await generateSessionTitle(connection, input, {
			workId: 'w1',
			sessionId: 'session-reuse',
			db,
			fetch: countingFetch,
		})
		const second = await generateSessionTitle(connection, input, {
			workId: 'w1',
			sessionId: 'session-reuse',
			db,
			fetch: countingFetch,
		})
		expect(first).toBe('日志复用')
		expect(second).toBe('日志复用')
		expect(calls).toBe(1)
	})

	it('draft_rules tool surfaces drafts as data and changes nothing by itself', async () => {
		const tool = draftRulesTool({
			workId: 'w1',
			db,
			model: () => connection,
			fetch: fetchReturning(
				toolCallEvents('submit_rule_drafts', {
					rules: [
						{
							text: '对白避免反问句',
							scope: 'work',
							chapterId: null,
							evidence: '反复把反问改为陈述',
						},
					],
				}),
			) as typeof globalThis.fetch,
			source: async () => ({
				language: 'zh-CN',
				edits: [
					{
						chapterId: 'ch0001',
						previous: '“难道你不懂？”',
						next: '“你不懂。”',
					},
				],
				workRules: [],
				chapterRules: {},
				chapterIds: ['ch0001'],
			}),
		})
		expect(tool.name).toBe('draft_rules')
		const result = await tool.execute('call-draft', {}, undefined)
		const text = result.content
			.flatMap((part) => (part.type === 'text' ? [part.text] : []))
			.join('')
		expect(text).toContain('对白避免反问句')
		expect(text).toContain('[work]')
		// The tool output points the controller at propose_rule for confirmation.
		expect(text).toContain('propose_rule')
	})

	it('draft_rules tool reports when there is nothing to distill', async () => {
		const tool = draftRulesTool({
			workId: 'w1',
			db,
			model: () => connection,
			source: async () => ({
				language: 'zh-CN',
				edits: [],
				workRules: [],
				chapterRules: {},
				chapterIds: [],
			}),
		})
		const result = await tool.execute('call-x', {}, undefined)
		const text = result.content
			.flatMap((part) => (part.type === 'text' ? [part.text] : []))
			.join('')
		expect(text).toContain('nothing to distill')
	})
})

describe('session title generation through projectChat', () => {
	let directory: string
	let project: Project
	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), 'agrt-organizer-chat-'))
		await seed(join(directory, 'project'))
		project = await Project.open(join(directory, 'project'))
	})
	afterEach(async () => {
		project.close()
		await rm(directory, { recursive: true, force: true })
	})

	function textEvents(text: string) {
		return [
			{
				choices: [
					{
						index: 0,
						delta: { role: 'assistant', content: text },
						finish_reason: 'stop',
					},
				],
			},
			{
				choices: [],
				usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
			},
		]
	}

	async function openChatHarness(titleResponse: string) {
		const config = createConfigStore(
			join(directory, 'profile'),
			createTestCipher(),
			true,
		)
		await config.update({
			models: {
				fast: connection,
				main: { ...connection, inheritFast: false },
			},
		})
		const requests: { system: string; toolChoice: unknown }[] = []
		const fetch = async (input: unknown, init?: RequestInit) => {
			const body = (await new Request(input as RequestInfo, init).json()) as {
				messages?: { role: string; content?: unknown }[]
				tool_choice?: unknown
			}
			const system = (body.messages ?? [])
				.filter((message) => message.role === 'system')
				.map((message) =>
					typeof message.content === 'string'
						? message.content
						: JSON.stringify(message.content),
				)
				.join('\n')
			requests.push({ system, toolChoice: body.tool_choice })
			// The title run carries the submit_title tool; the main loop never does.
			if (JSON.stringify(body.tool_choice ?? '').includes('submit_title'))
				return sse(toolCallEvents('submit_title', { title: titleResponse }))
			return sse(textEvents('好的，我来处理。'))
		}
		const completion = Promise.withResolvers<void>()
		const events: { status: string; title?: string }[] = []
		const chat = await projectChat(
			project,
			ref.workId,
			config,
			directory,
			{ mode: 'replay', directory: join(directory, 'empty'), fetch },
			(event) => {
				events.push({
					status: event.payload.status,
					title: event.payload.title,
				})
				// The final (non-streaming) emit comes after retitle resolves inside
				// generate(), so awaiting it is a deterministic barrier for the rename.
				if (event.payload.status !== 'streaming') completion.resolve()
			},
		)
		return { chat, requests, events, completed: completion.promise }
	}

	function sendFirst(chat: ChatService, sessionId: string, text: string) {
		chat.send(
			{
				workId: ref.workId,
				sessionId,
				expectedHeadId: null,
				parentId: null,
				content: { text, attachmentIds: [] },
			},
			new AbortController().signal,
		)
	}

	it('renames an untitled session after the first exchange', async () => {
		const { chat, requests, events, completed } =
			await openChatHarness('第一章台词润色')
		try {
			const { session } = chat.create()
			expect(session.title).toBe('新会话')
			sendFirst(chat, session.sessionId, '把第一章的台词润色一下')
			await completed
			expect(chat.get(session.sessionId).session.title).toBe('第一章台词润色')
			// The terminal event carries the generated title so the panel can
			// refresh its session list live.
			expect(events.at(-1)?.title).toBe('第一章台词润色')
			// Exactly one structured title request, forced onto submit_title.
			const titleRequests = requests.filter((request) =>
				JSON.stringify(request.toolChoice ?? '').includes('submit_title'),
			)
			expect(titleRequests).toHaveLength(1)
			const runs = project.database
				.prepare(
					'SELECT prompt_id, workflow_id FROM agent_run WHERE work_id = ? ORDER BY prompt_id',
				)
				.all(ref.workId)
			expect(runs).toHaveLength(2)
			expect(runs[0].workflow_id).toEqual(expect.any(String))
			expect(runs[1].workflow_id).toBe(runs[0].workflow_id)
		} finally {
			await chat.close()
		}
	})

	it('never overwrites a title the creator typed', async () => {
		const { chat, requests, completed } = await openChatHarness('生成的标题')
		try {
			const { session } = chat.create('我的标题')
			sendFirst(chat, session.sessionId, '随便聊聊')
			await completed
			expect(chat.get(session.sessionId).session.title).toBe('我的标题')
			// Retitle exits before any model call when the session is already named.
			expect(
				requests.filter((request) =>
					JSON.stringify(request.toolChoice ?? '').includes('submit_title'),
				),
			).toHaveLength(0)
		} finally {
			await chat.close()
		}
	})

	it('titles only the first turn, never a resumed or follow-up turn', async () => {
		const { chat, requests, completed } = await openChatHarness('首轮标题')
		try {
			const { session } = chat.create()
			sendFirst(chat, session.sessionId, '第一句话')
			await completed
			expect(chat.get(session.sessionId).session.title).toBe('首轮标题')
			const headId = chat.get(session.sessionId).headId
			const followup = Promise.withResolvers<void>()
			const second = await projectChat(
				project,
				ref.workId,
				createConfigStore(join(directory, 'profile'), createTestCipher(), true),
				directory,
				{
					mode: 'replay',
					directory: join(directory, 'empty'),
					fetch: async () => sse(textEvents('好的。')),
				},
				(event) => {
					if (event.payload.status !== 'streaming') followup.resolve()
				},
			)
			try {
				second.send(
					{
						workId: ref.workId,
						sessionId: session.sessionId,
						expectedHeadId: headId,
						parentId: headId,
						content: { text: '第二句话', attachmentIds: [] },
					},
					new AbortController().signal,
				)
				await followup.promise
				// The title was generated on turn one; turn two must not retitle.
				expect(second.get(session.sessionId).session.title).toBe('首轮标题')
			} finally {
				await second.close()
			}
			expect(
				requests.filter((request) =>
					JSON.stringify(request.toolChoice ?? '').includes('submit_title'),
				),
			).toHaveLength(1)
		} finally {
			await chat.close()
		}
	})
})
