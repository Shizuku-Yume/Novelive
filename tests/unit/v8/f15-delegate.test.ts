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
import { upsertItem } from '../../../packages/creator/src/domain/items'
import { writePreferences } from '../../../packages/creator/src/domain/settings'
import {
	indexImportedSource,
	originalAnchorIds,
	remap,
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
async function book(count = 10, length?: number, padding = '') {
	const root = await mkdtemp(join(tmpdir(), 'nl-f15-'))
	const project = await makeProject(join(root, 'book'), workId, count)
	cleanup.push(async () => {
		project.close()
		await rm(root, { recursive: true, force: true })
	})
	const chapters = project.store
		.listChapters(workId)
		.map(({ chapterId, title }, i) => ({
			chapterId,
			title,
			paragraphs: Array.from(
				{ length: length ?? (i < 7 ? 326 : 325) },
				(_, j) => ({
					id: `p${String(j + 1).padStart(4, '0')}`,
					text: `正文标记${chapterId}段落${j + 1}。${padding}`,
				}),
			),
		}))
	indexImportedSource(project.database, [{ workId, volumeId, chapters }])
	return { root, project, chapters }
}
function openChat(
	transport: typeof fetch,
	root: string,
	project: Awaited<ReturnType<typeof book>>['project'],
) {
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
	return { app, call, settled: settled.promise }
}

async function chat(transport: typeof fetch, ...size: Parameters<typeof book>) {
	const { root, project, chapters } = await book(...size)
	if (size.length)
		await rm(join(project.root, projectFiles.skeleton(volumeId).path))
	const { app, call, settled } = openChat(transport, root, project)
	const { session } = await call('session.open', { workId, ...address })
	const sessionId = session.sessionId
	await call('session.send', {
		workId,
		sessionId,
		text: '仅父会话的委托：请通读本卷。',
	})
	return { root, sessionId, project, chapters, app, call, settled }
}

it('长卷分批核读：一批写进大纲再读下一批，读过的结论归档后不撑满上下文', async () => {
	const all = Array.from({ length: 40 }, (_, i) => ({
		chapterId: `ch-${i + 1}`,
		task: '核对人物经历',
		summary: `核读第${i + 1}章`,
	}))
	const outline = (part: typeof all, rest = {}) =>
		kernelSse('bible_write', {
			collection: 'outline',
			entry: {
				...rest,
				chapters: part.map(({ chapterId }) => ({
					chapterId,
					progress: '相逢。',
				})),
			},
		})
	const parent: string[] = []
	let read = 0
	const { project, settled } = await chat(
		offline(({ text, toolResults }) => {
			if (!text.includes('仅父会话的委托')) {
				read++
				expect(text).toContain('[p0001] 正文标记')
				return textSse(
					Array.from({ length: 400 }, (_, i) => `本章结论第${i}条。`).join(
						'\n',
					),
				)
			}
			parent.push(text)
			if (toolResults === 0) return kernelSse('crew_delegate', { tasks: all })
			if (toolResults === 1) return outline(all.slice(0, 30))
			if (toolResults === 2)
				return kernelSse('crew_delegate', { tasks: all.slice(30) })
			if (toolResults === 3)
				return outline(all.slice(30), { overview: '全卷', summary: '雨停。' })
			return textSse('大纲已写完。')
		}),
		40,
		1,
	)
	await settled
	expect(read).toBe(40)
	expect(parent[1]).toContain('再从「核读第31章」起委派余下的 10 项')
	expect(parent[2]).toContain('大纲还差 10 章，从「雨中庭院 31」起')
	expect(parent[2]).toContain('已归档的较早工具结果')
	expect(parent[2]).not.toContain('本章结论')
	expect(
		(await project.read(projectFiles.skeleton(volumeId))).chapters.map(
			({ chapterId }) => chapterId,
		),
	).toEqual(all.map(({ chapterId }) => chapterId))
}, 60_000)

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
			finished.push(chapterId)
			return textSse(`出处：${chapterId}/p0001，庭院相逢。`)
		}),
	)
	try {
		await barrier.promise
		expect(entered.toSorted()).toEqual(['ch-1', 'ch-2'])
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
	expect(parent[2].text).toContain(
		'正在办的要求（之前的都已经答过）：仅父会话的委托',
	)
	expect(parent[2].text.match(/已覆盖全章/g)).toHaveLength(10)
	expect(finished).toHaveLength(10)
	expect(children).toHaveLength(10)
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
				r.toolResults === 0,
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
								tasks: [{ task: '查阅首章', summary: '核对庭院' }, tasks[0]],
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
	expect(requests[3].text).toContain('当前没有读取章节原文的权限')
	expect(requests[3].text).not.toContain('正文标记')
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

it('F15 预载和续读沿用可见段号，跳过已移出目录的原段，复用时仍核对全章', async () => {
	const { root, project } = await book(1, 5, '雨'.repeat(15000))
	const anchors = originalAnchorIds(project.database, [workId])
	project.database.exec('BEGIN')
	remap(
		project.database,
		[workId],
		[
			{
				workId,
				volumeId,
				chapterId: 'ch-1',
				chapterTitle: '庭院',
				chapterSeq: 1,
				paragraphs: [0, 2, 3, 4].map((i) => ({
					anchorId: anchors[i],
					id: `p000${i + 1}`,
				})),
			},
		],
	)
	project.database.exec('COMMIT')
	const child: KernelRequest[] = []
	const parent: string[] = []
	const { call, settled } = openChat(
		offline((request) => {
			const { text, toolResults } = request
			if (text.includes('仅父会话的委托')) {
				parent.push(text)
				if (toolResults < 2)
					return kernelSse('crew_delegate', {
						tasks: [
							{ task: '核查雨声', summary: '查雨声', chapterIds: ['ch-1'] },
						],
					})
				return textSse('两次核查完成。')
			}
			child.push(request)
			if (!toolResults)
				return kernelSse('source_read', {
					chapterId: 'ch-1',
					offset: Number(/下一页 offset=(\d+)/.exec(text)?.[1]),
				})
			if (toolResults === 1)
				return kernelSse('source_search', { query: '正文标记ch-1段落2' })
			return textSse('庭院雨声，出处 ch-1/p0005。')
		}),
		root,
		project,
	)
	const { session } = await call('session.open', { workId, ...address })
	await call('session.send', {
		workId,
		sessionId: session.sessionId,
		text: '仅父会话的委托',
	})
	await settled
	expect(child).toHaveLength(3)
	expect(child[0].text).toContain('下一页 offset=2')
	expect(child[0].text.match(/\[p\d+\]/g)).toEqual(['[p0001]', '[p0003]'])
	expect(child[1].text.match(/\[p\d+\]/g)).toEqual([
		'[p0001]',
		'[p0003]',
		'[p0004]',
		'[p0005]',
	])
	expect(child[1].text).toContain('已读至章末')
	expect(child[1].text).not.toContain('正在办的要求')
	expect(child[1].tools).toContain('source_search')
	expect(child[2].text).not.toContain('正文标记ch-1段落2。')
	expect(child[2].text).not.toContain('[p0002]')
	expect(parent[2].match(/实读 4\/4 段，已覆盖全章/g)).toHaveLength(2)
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
						offset: 4,
					})
				}
				completed.push('一')
				return textSse('第一章结论。')
			}
			completed.push('二')
			first.resolve()
			return new Response('模拟失败', { status: 401 })
		}),
		2,
		5,
		'雨'.repeat(15000),
	)
	await settled
	expect(completed).toEqual(['二', '一'])
	expect(summary).toContain('实读 3/5 段，未通读')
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
			if (text.includes('Writer notes') && !toolResults)
				return kernelSse('crew_delegate', {
					tasks: [{ task: '查对地点', summary: '核对场景原文' }],
				})
			if (text.includes('只读子助手')) return textSse('石桥出处 p0001')
			return writerReply(r)
		},
	))

it('接续 R02 · 重开工程后只续资料员尾轮，已完成的委派和写入只执行一次', async () => {
	const conclusion = '核查到真实出处。'
	const requests = {
		delegate: 0,
		read: 0,
		child: 0,
		write: 0,
		failure: 0,
		continuation: 0,
	}
	let ready = false
	const transport = offline(({ text, toolResults }) => {
		if (!text.includes('仅父会话的委托')) {
			if (toolResults === 0) {
				requests.read++
				return kernelSse('source_read', {
					chapterId: 'ch-1',
					offset: 0,
					limit: 50,
				})
			}
			requests.child++
			return textSse(conclusion)
		}
		if (!toolResults) {
			requests.delegate++
			return kernelSse('crew_delegate', {
				tasks: [{ task: '核对开头线索', summary: '核对开头' }],
			})
		}
		expect(text).toContain(conclusion)
		if (toolResults === 1) {
			requests.write++
			return kernelSse('bible_write', {
				collection: 'outline',
				entry: {
					overview: '只写入一次',
					chapters: [{ chapterId: 'ch-1', progress: '出现线索。' }],
					summary: '核对后的原文线索',
				},
			})
		}
		expect(toolResults).toBe(2)
		if (!ready) {
			requests.failure++
			return new Response(
				JSON.stringify({ error: { message: 'temporary failure' } }),
				{
					status: 503,
					headers: { 'content-type': 'application/json', 'retry-after': '0' },
				},
			)
		}
		requests.continuation++
		return textSse('从原来核读与写入之后接续。')
	})
	const started = await chat(transport)
	await started.settled
	const route = { workId, sessionId: started.sessionId }
	const prior = (await started.call('session.get', route)).session
	expect(prior.status).toBe('error')
	if (!prior.tailEntryId || !prior.executionId) throw new Error('未记录原执行')
	expect(requests).toMatchObject({
		delegate: 1,
		read: 1,
		child: 1,
		write: 1,
		continuation: 0,
	})
	expect(requests.failure).toBeGreaterThan(0)
	await started.app.shutdown()

	ready = true
	const reopened = openChat(transport, started.root, started.project)
	const request = started.project.database
		.prepare(`SELECT request_key FROM model_request
		WHERE execution_id=? AND state='unknown' ORDER BY rowid DESC LIMIT 1`)
		.get(prior.executionId)
	if (!request) throw new Error('缺少旧未知文本请求')
	const itemId = String(request.request_key)
	upsertItem(started.project, {
		workId,
		sessionId: started.sessionId,
		itemId,
		sourceKind: 'request',
		sourceId: itemId,
		status: 'open',
		priority: 2,
		createdAt: Date.now(),
		blockingScope: 'none',
		blockedIds: [],
		target: { kind: 'execution', id: prior.executionId, revision: 1 },
		reason: '旧文本未核实',
		impact: '只续原会话',
		ownerRoute: { workId, view: 'session', sessionId: started.sessionId },
		actions: ['retry'],
	})
	const retry = { workId, executionId: prior.executionId, requestKey: itemId }
	await reopened.call('crew.request.retry', retry)
	await reopened.settled
	expect(
		started.project.database
			.prepare('SELECT status FROM crew_item WHERE work_id=? AND item_id=?')
			.get(workId, itemId)?.status,
	).toBe('resolved')
	await expect(reopened.call('crew.request.retry', retry)).rejects.toThrow()
	const final = await reopened.call('session.get', route)
	expect(final.session.status).toBe('done')
	expect(
		final.entries.filter(
			(entry) => entry.text === '仅父会话的委托：请通读本卷。',
		),
	).toHaveLength(1)
	expect(
		final.entries.filter(
			(entry) => entry.text === '从原来核读与写入之后接续。',
		),
	).toHaveLength(1)
	expect(requests).toMatchObject({
		delegate: 1,
		read: 1,
		child: 1,
		write: 1,
		continuation: 1,
	})
	expect(
		(
			await reopened.call('session.list', {
				workId,
				linkedSessionId: started.sessionId,
			})
		).sessions,
	).toHaveLength(1)
})

it('接续 R02 · 混合委派重开后沿用交付，只请求缺失那一项', async () => {
	const submitted = [
		{ task: '查第一项线索', summary: '第一项' },
		{ task: '查第二项线索', summary: '第二项' },
	]
	const count = [0, 0]
	let recovered = false
	const transport = offline(({ text, toolResults }) => {
		if (!text.includes('仅父会话的委托')) {
			const n = submitted.findIndex(({ task }) => text.includes(task))
			if (n < 0) throw new Error('不是本次委派任务')
			count[n]++
			if (n === 1 && !recovered)
				return new Response('暂时失败', { status: 503 })
			return textSse(n === 0 ? '第一项已核查。' : '第二项已核查。')
		}
		if (!toolResults || (recovered && toolResults === 1))
			return kernelSse('crew_delegate', { tasks: submitted })
		if (!recovered) return new Response('暂时失败', { status: 503 })
		expect(text).toContain('第一项已核查。')
		expect(text).toContain('第二项已核查。')
		return textSse('两项真实结论齐全。')
	})
	const started = await chat(transport)
	await started.settled
	const route = { workId, sessionId: started.sessionId }
	const failure = (await started.call('session.get', route)).session
	expect(failure.status).toBe('error')
	if (!failure.tailEntryId || !failure.executionId)
		throw new Error('未记录原执行')
	expect(count[0]).toBe(1)
	const failedAttempts = count[1]
	expect(failedAttempts).toBeGreaterThan(0)
	await started.app.shutdown()

	recovered = true
	const reopened = openChat(transport, started.root, started.project)
	await reopened.call('session.retry', {
		...route,
		tailEntryId: failure.tailEntryId,
		interruptedExecutionId: failure.executionId,
	})
	await reopened.settled
	const done = await reopened.call('session.get', route)
	expect(done.session.status).toBe('done')
	expect(
		done.entries.some((entry) => entry.text === '两项真实结论齐全。'),
	).toBe(true)
	expect(count).toEqual([1, failedAttempts + 1])
})

it('R02c：同一未接续的父执行重调混合委派，只重新请求失败项', async () => {
	const tasks = [
		{ task: '核查北门线索', summary: '北门' },
		{ task: '核查南门线索', summary: '南门' },
	]
	const count = { north: 0, south: 0 }
	let secondBatch = false
	const started = await chat(
		offline(({ text, toolResults, body }) => {
			if (!text.includes('仅父会话的委托')) {
				if (text.includes(tasks[0].task)) {
					count.north++
					return textSse('北门已核查。')
				}
				expect(text).toContain(tasks[1].task)
				count.south++
				if (!secondBatch) return new Response('未受理', { status: 401 })
				return textSse('南门已核查。')
			}
			if (toolResults === 0) return kernelSse('crew_delegate', { tasks })
			if (toolResults === 1) {
				expect(text).toContain('北门已核查。')
				expect(text).not.toContain('南门已核查。')
				secondBatch = true
				return kernelSse('crew_delegate', { tasks })
			}
			const second = body.messages?.filter(({ role }) => role === 'tool').at(-1)
			expect(JSON.stringify(second?.content)).toContain('北门已核查。')
			expect(JSON.stringify(second?.content)).toContain('南门已核查。')
			return textSse('同轮检查完毕。')
		}),
	)
	await started.settled
	const done = await started.call('session.get', {
		workId,
		sessionId: started.sessionId,
	})
	expect(done.entries.at(-1)?.text).toBe('同轮检查完毕。')
	expect(count).toEqual({ north: 1, south: 2 })
	expect(
		started.project.database
			.prepare(
				'SELECT resumes_execution_id FROM task_execution WHERE session_id=?',
			)
			.all(started.sessionId),
	).toEqual([{ resumes_execution_id: null }])
})
