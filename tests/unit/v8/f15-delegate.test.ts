import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectFiles } from '@novelive/format/model'
import { afterEach, expect, it } from 'vitest'
import { RoleSessionRuntime } from '../../../packages/creator/src/agent-runtime'
import { createCrewAppRuntime } from '../../../packages/creator/src/app'
import type {
	Command,
	CommandInput,
	CommandOutput,
} from '../../../packages/creator/src/contract'
import {
	assembleRoleSession,
	type CrewToolsetContext,
	ROLE_TOOL_NAMES,
} from '../../../packages/creator/src/crew'
import { writePreferences } from '../../../packages/creator/src/domain/settings'
import {
	indexImportedSource,
	SourceIndex,
} from '../../../packages/creator/src/domain/source'
import { createRegistry } from '../../../packages/creator/src/registry'
import { makeProject, volumeId } from '../../fixtures/crew-decisions'
import {
	type KernelRequest,
	kernelRequest,
	kernelSse,
	textSse,
} from '../../fixtures/kernel-sse'
import { workA as workId } from '../../fixtures/work-packages/series'
import { recorded, writerReply } from '../../fixtures/writer-runtime'

const model = {
	id: 'offline',
	name: 'offline',
	provider: 'custom',
	api: 'openai-completions' as const,
	baseUrl: 'https://offline.invalid/v1',
	input: ['text' as const],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	reasoning: false,
	contextWindow: 128000,
	maxTokens: 4096,
}
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close()
})
const address = {
	role: 'archivist',
	anchorKind: 'volume',
	anchorId: volumeId,
} as const
const tasks = Array.from({ length: 10 }, (_, i) => ({
	chapterId: `ch-${i + 1}`,
	task: '核对人物经历，保留出处',
	summary: `核读第${i + 1}章`,
}))
function offline(
	reply: (
		input: KernelRequest,
		signal: AbortSignal,
	) => Response | Promise<Response>,
): typeof fetch {
	return async (input, init) => {
		const request = new Request(input, init)
		return reply(kernelRequest(await request.json()), request.signal)
	}
}
async function book() {
	const root = await mkdtemp(join(tmpdir(), 'nl-f15-'))
	const project = await makeProject(join(root, 'book'), workId, 10)
	cleanup.push(async () => {
		project.close()
		await rm(root, { recursive: true, force: true })
	})
	const chapters = project.store
		.listChapters(workId)
		.map(({ chapterId, title }, i) => ({
			chapterId,
			title,
			paragraphs: Array.from({ length: i < 7 ? 326 : 325 }, (_, j) => ({
				id: `p${String(j + 1).padStart(4, '0')}`,
				text: `正文标记${chapterId}段落${j + 1}。`,
			})),
		}))
	indexImportedSource(project.database, [{ workId, volumeId, chapters }])
	return { root, project, chapters }
}
async function chat(transport: typeof fetch) {
	const { root, project, chapters } = await book()
	const settled = Promise.withResolvers<void>()
	const app = createCrewAppRuntime({
		cacheDir: join(root, 'cache'),
		resolveProjectDir: async () => project.root,
		publishEvent() {},
		onActiveChange: (_id, active) => {
			if (!active) settled.resolve()
		},
		resolveModel: async () => ({ model, apiKey: 'offline-fixture' }),
		fetch: transport,
		toolContextFactory: ({ project, workId, volumeId }) => ({
			project,
			workId,
			volumeId,
			sourceIndex: new SourceIndex(project.database),
			readTextConcurrency: async () => 2,
		}),
	})
	cleanup.push(() => app.shutdown())
	const registry = createRegistry()
	app.register(registry)
	const call = <K extends Command>(name: K, input: CommandInput<K>) =>
		registry.run(name, input, new AbortController().signal) as Promise<
			CommandOutput<K>
		>
	const { session } = await call('session.open', { workId, ...address })
	const sessionId = session.sessionId
	await call('session.send', {
		workId,
		sessionId,
		text: '仅父会话的委托：请通读本卷。',
	})
	return { sessionId, project, chapters, app, call, settled: settled.promise }
}

it('F15 直聊 · 10 章 3257 段按并发 2 核读，父按序收取带出处的结论并独立写入', async () => {
	const barrier = Promise.withResolvers<void>()
	const release = Promise.withResolvers<void>()
	const requests: KernelRequest[] = []
	const entered: string[] = []
	const finished: string[] = []
	const { call, sessionId, project, chapters, settled } = await chat(
		offline(async (request) => {
			requests.push(request)
			const { text, toolResults } = request
			const chapterId = /完整核读章节：(ch-\d+)/.exec(text)?.[1]
			if (!chapterId) {
				if (!toolResults) return kernelSse('source_read', {})
				if (toolResults === 1) return kernelSse('crew_delegate', { tasks })
				if (toolResults === 2)
					return kernelSse('bible_write', {
						collection: 'outline',
						entry: {
							overview: '十章通读后的大纲',
							chapters: tasks.map(({ chapterId }) => ({
								chapterId,
								progress: '在庭院与故人相逢。',
							})),
							summary: '雨停。',
						},
					})
				return textSse('已经按章汇总。')
			}
			if (!toolResults) {
				entered.push(chapterId)
				if (entered.length === 2) barrier.resolve()
				if (entered.length <= 2) await release.promise
			}
			if (toolResults < 7)
				return kernelSse('source_read', {
					chapterId,
					offset: toolResults * 50,
					limit: 50,
				})
			finished.push(chapterId)
			return textSse(`出处：${chapterId}/p0001，庭院相逢。`)
		}),
	)
	try {
		await barrier.promise
		expect(entered).toEqual(['ch-1', 'ch-2'])
		const live = await call('session.list', {
			workId,
			linkedSessionId: sessionId,
		})
		expect(live.sessions).toHaveLength(2)
		expect(live.sessions.every((s) => s.status === 'running')).toBe(true)
		await expect(
			call('session.send', {
				workId,
				sessionId: live.sessions[0].sessionId,
				mode: 'steer',
				text: '插话',
			}),
		).rejects.toBeDefined()
	} finally {
		release.resolve()
	}
	await settled
	const parent = requests.filter((r) => r.text.includes('仅父会话的委托'))
	const children = requests.filter((r) => !r.text.includes('仅父会话的委托'))
	expect(parent).toHaveLength(4)
	expect(parent[0].tools).toContain('crew_delegate')
	expect(parent[0].text).toContain('不以抽样冒充通读')
	expect(parent[2].text).not.toContain('正文标记')
	expect(parent[2].text.match(/已覆盖全章/g)).toHaveLength(10)
	expect(finished).toHaveLength(10)
	expect(children).toHaveLength(80)
	expect(
		children.every(
			(r) =>
				!r.tools.some((name) =>
					[
						'crew_delegate',
						'bible_write',
						'crew_sync_report',
						'rules_write',
						'source_edit_volumes',
					].includes(name),
				),
		),
	).toBe(true)
	const coverage = chapters.map(({ chapterId, paragraphs }) => {
		const last = children.find(
			(r) =>
				/完整核读章节：(ch-\d+)/.exec(r.text)?.[1] === chapterId &&
				r.toolResults === 7,
		)
		expect(last?.text).toContain(
			`正文标记${chapterId}段落${paragraphs.length}。`,
		)
		return new Set(last?.text.match(/正文标记ch-\d+段落\d+。/g)).size
	})
	expect(coverage.reduce((sum, n) => sum + n, 0)).toBe(3257)
	expect((await project.read(projectFiles.skeleton(volumeId))).overview).toBe(
		'十章通读后的大纲',
	)
	const list = await call('session.list', {
		workId,
		linkedSessionId: sessionId,
	})
	expect(list.sessions).toHaveLength(10)
	expect(new Set(list.sessions.map((s) => s.executionId)).size).toBe(10)
	expect(new Set(list.sessions.map((s) => s.taskId)).size).toBe(10)
	let previous = -1
	for (const task of tasks) {
		const pos = parent[2].text.indexOf(`出处：${task.chapterId}/p0001`)
		expect(pos).toBeGreaterThan(previous)
		previous = pos
		const child = list.sessions.find(
			(s) => s.delegation?.summary === task.summary,
		)
		expect(child).toMatchObject({
			role: 'archivist',
			linkedSessionId: sessionId,
			status: 'done',
			executionId: expect.any(String),
		})
	}
	const child = list.sessions[0]
	const detail = await call('session.get', {
		workId,
		sessionId: child.sessionId,
	})
	expect(detail.session.delegation).toEqual(child.delegation)
	expect(detail.entries.length).toBeGreaterThan(1)
	await expect(
		call('session.send', { workId, sessionId: child.sessionId, text: '继续' }),
	).rejects.toBeDefined()
	await expect(
		call('session.retry', {
			workId,
			sessionId: child.sessionId,
			tailEntryId: detail.entries.at(-1)?.entryId ?? 'test',
		}),
	).rejects.toBeDefined()
	expect(
		(await call('session.list', { workId, role: 'archivist' })).sessions.map(
			(s) => s.sessionId,
		),
	).toEqual([sessionId])
	expect(
		(await call('session.open', { ...address, workId })).session.sessionId,
	).toBe(sessionId)
	expect(
		project.store.findSessionByAnchor(
			workId,
			child.role,
			child.anchorKind,
			child.anchorId,
		),
	).toBeUndefined()
	expect(
		project.database
			.prepare('SELECT session_id,count(*) n FROM usage GROUP BY session_id')
			.all(),
	).toHaveLength(11)
	expect(
		project.database
			.prepare('SELECT count(DISTINCT execution_id) n FROM model_request')
			.get()?.n,
	).toBe(11)
}, 60000)

it.each(['session.abort', 'shutdown', 'evictWork'])(
	'F15 %s 同时撤销在途任务和待分派项，关库前写回中断',
	async (action) => {
		const barrier = Promise.withResolvers<void>()
		let started = 0
		let aborted = 0
		const { call, app, sessionId, project, settled } = await chat(
			offline(async ({ text }, signal) => {
				if (text.includes('仅父会话的委托'))
					return kernelSse('crew_delegate', { tasks })
				if (++started === 2) barrier.resolve()
				await new Promise<void>((resolve) =>
					signal.addEventListener(
						'abort',
						() => {
							aborted++
							resolve()
						},
						{ once: true },
					),
				)
				signal.throwIfAborted()
				throw new Error('未传播中止')
			}),
		)
		await barrier.promise
		if (action === 'session.abort')
			await call('session.abort', { workId, sessionId })
		else if (action === 'evictWork') await app.evictWork(workId)
		else await app.shutdown()
		await settled
		expect(started).toBe(2)
		expect(aborted).toBe(2)
		const children = project.store.sessions.page({
			workId,
			linkedSessionId: sessionId,
		}).sessions
		expect(children.map((c) => c.status)).toEqual([
			'interrupted',
			'interrupted',
		])
		expect(project.store.getSession(sessionId)?.status).toBe('interrupted')
		if (action === 'session.abort') {
			const { session } = await call('session.get', { workId, sessionId })
			expect(
				project.database
					.prepare('SELECT session_id FROM task_execution WHERE execution_id=?')
					.get(session.executionId ?? '')?.session_id,
			).toBe(sessionId)
		}
	},
)

it('F15 刷新权限 · 全局、作品和步骤取交集，撤权后已发请求也不可越权', async () => {
	const { project } = await book()
	const { sessionId } = project.store.createSession({
		...address,
		workId,
		title: '查阅资料',
		origin: 'pipeline',
	})
	const runtime = new RoleSessionRuntime({ project })
	const permissions: Record<string, boolean> = { source_search: false }
	const roleSettings = { archivist: { toolPermissions: permissions } }
	const context: Omit<CrewToolsetContext, 'role'> = {
		project,
		workId,
		volumeId,
		sessionId,
		roleSettings,
		readRoleSettings: async () => roleSettings,
		readTextConcurrency: async () => 1,
		sourceIndex: new SourceIndex(project.database),
	}
	writePreferences(project, workId, {
		roleOverrides: {
			archivist: {
				toolPermissions: {
					source_search: true,
					bible_read: false,
					crew_delegate: true,
				},
			},
		},
	})
	const allowedTools = [
		'crew_delegate',
		'source_read',
		'source_search',
		'bible_read',
		'rules_list',
		'bible_write',
		'crew_sync_report',
	]
	const assembly = () =>
		assembleRoleSession({ ...address, context, allowedTools })
	const assembled = assembly()
	const requests: KernelRequest[] = []
	const run = (sessionId: string) =>
		runtime.runSession({
			sessionId,
			model,
			apiKey: 'offline-fixture',
			systemPrompt: assembled.systemPrompt,
			tools: assembled.tools,
			prompt: '原始委托',
			refreshRole: assembled.refresh,
			fetch: offline((request) => {
				requests.push(request)
				if (request.text.includes('原始委托'))
					return request.toolResults
						? textSse('已核对')
						: kernelSse('crew_delegate', {
								tasks: [{ task: '查阅首章', summary: '核对庭院' }],
							})
				if (!request.toolResults) {
					permissions.source_read = false
					return kernelSse('source_read', { chapterId: 'ch-1' })
				}
				return textSse('读取权限已关闭。')
			}),
		})
	await run(sessionId)
	expect(requests).toHaveLength(4)
	expect(requests[1].tools.sort()).toEqual(['rules_list', 'source_read'])
	expect(requests[2].tools).toEqual(['rules_list'])
	expect(requests[2].text).toContain('当前查阅权限已关闭')
	expect(requests[2].text).not.toContain('正文标记')
	const child = project.store.sessions.page({
		workId,
		linkedSessionId: sessionId,
	}).sessions[0]
	await expect(run(child.sessionId)).rejects.toThrow('子助手会话只读')
	await expect(runtime.followUp(child.sessionId, '继续')).rejects.toThrow(
		'子助手会话只读',
	)
	permissions.crew_delegate = false
	expect((await assembled.refresh())?.tools.map((t) => t.name)).not.toContain(
		'crew_delegate',
	)
	expect(assembly().systemPrompt).not.toContain('crew_delegate')
	permissions.crew_delegate = true
	writePreferences(project, workId, {
		roleOverrides: { archivist: { toolPermissions: { crew_delegate: false } } },
	})
	expect(assembly().tools.map((t) => t.name)).not.toContain('crew_delegate')
	writePreferences(project, workId, { roleOverrides: {} })
	expect(
		assembleRoleSession({ ...address, context, allowedTools: [] }).tools,
	).toEqual([])
	expect(
		Object.values(ROLE_TOOL_NAMES).filter((names) =>
			names.includes('crew_delegate'),
		),
	).toHaveLength(7)
})

it.each([
	{ task: ' ', summary: '核对一章' },
	{ task: '核对第一章', summary: ' ' },
	{ task: '核对第一章' },
])('F15 缺项整批拒绝，不能先发前一项 %j', async (invalid) => {
	const { call, sessionId, settled } = await chat(
		offline((r) =>
			r.toolResults
				? textSse('重写任务')
				: kernelSse('crew_delegate', { tasks: [tasks[0], invalid] }),
		),
	)
	await settled
	expect(
		(await call('session.list', { workId, linkedSessionId: sessionId }))
			.sessions,
	).toHaveLength(0)
})

it('F15 抽样与失败不能冒充通读，完成较晚的第一项仍在前，独立子项出错可追溯', async () => {
	const first = Promise.withResolvers<void>()
	const completed: string[] = []
	let summary = ''
	const { call, sessionId, settled } = await chat(
		offline(async (request) => {
			const { toolResults, text } = request
			if (text.includes('仅父会话的委托')) {
				if (!toolResults)
					return kernelSse('crew_delegate', { tasks: tasks.slice(0, 2) })
				summary = text
				return textSse('尚有缺失。')
			}
			if (text.includes('完整核读章节：ch-1')) {
				if (!toolResults) {
					await first.promise
					return kernelSse('source_read', {
						chapterId: 'ch-1',
						offset: 300,
						limit: 50,
					})
				}
				completed.push('一')
				return textSse('第一章结论。')
			}
			completed.push('二')
			first.resolve()
			return new Response('模拟失败', { status: 401 })
		}),
	)
	await settled
	expect(completed).toEqual(['二', '一'])
	expect(summary).toContain('实读 26/326 段，未通读')
	expect(summary).toMatch(/核读第1章.+第一章结论。\n2. 核读第2章.+失败/)
	expect(
		(
			await call('session.list', { workId, linkedSessionId: sessionId })
		).sessions
			.map((s) => s.status)
			.sort(),
	).toEqual(['done', 'error'])
})

it('F15 工作流 · 真编剧备料委派，单并发无自锁，落笔仍零工具，录制后严格回放', () =>
	recorded(
		async ({ call, configure, start, requests }) => {
			await call('config.update', { production: { textConcurrency: 1 } })
			await configure()
			expect(await start()).toMatchObject({ state: 'done' })
			const replay = requests.map((r) => kernelRequest(r.body))
			const outline = replay.filter((r) => r.text.includes('Archivist'))
			expect(outline[0].tools).toContain('crew_delegate')
			expect(outline[0].text).toContain('不以抽样冒充通读')
			expect(outline[1].text).toContain('实读 1/1 段')
			const notes = replay.filter((r) => r.text.includes('Writer notes'))
			expect(notes[0].tools).toContain('crew_delegate')
			expect(notes[0].text).toContain('子助手不得落笔')
			expect(notes[1].text).toContain('石桥出处 p0001')
			const pen = replay.filter((r) => r.text.includes('# 编剧（Writer）'))
			expect(pen).toHaveLength(1)
			expect(pen[0].tools).toEqual([])
			expect(pen[0].text).not.toContain('crew_delegate')
		},
		(r) => {
			const { text, toolResults } = kernelRequest(r.body)
			if (text.includes('Archivist') && !toolResults)
				return kernelSse('crew_delegate', { tasks: tasks.slice(0, 1) })
			if (text.includes('完整核读章节：ch-1') && !toolResults)
				return kernelSse('source_read', { chapterId: 'ch-1' })
			if (text.includes('Writer notes') && !toolResults)
				return kernelSse('crew_delegate', {
					tasks: [{ task: '查对地点', summary: '核对场景原文' }],
				})
			if (text.includes('只读子助手')) return textSse('石桥出处 p0001')
			return writerReply(r)
		},
	))
