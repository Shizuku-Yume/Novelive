import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type Model,
	type Usage,
} from '@earendil-works/pi-ai'
import { formatVersion, projectFiles } from '@novelive/format/model'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
	persistUiCard,
	presentRuntimeErrorCard,
	RoleSessionRuntime,
} from '../../packages/creator/src/agent-runtime'
import {
	type CrewCommandHandlers,
	createCrewAppRuntime,
} from '../../packages/creator/src/app'
import type { EventEnvelope } from '../../packages/creator/src/contract'
import type { CrewConfigLike } from '../../packages/creator/src/crew'
import type { DomainProject } from '../../packages/creator/src/domain'
import { bootstrapCrewProject } from '../../packages/creator/src/import/bootstrap'
import { prepareVisualResult, proposalInput } from '../fixtures/crew-decisions'
import { type Jsonish, scanDtoForLeaks } from './leak-scan'

const SAMPLE_TXT = `第一章 雨夜初遇

夜色沉沉，细雨敲打着旧校舍的玻璃窗。

第二章 天台告别

清晨的风吹过天台，两个人影倚着栏杆。
`

const FIXED_WORK_ID = '11111111-2222-4333-8444-555555555555'

/** 内部流程措辞与剧本原文标记：与 leak-scan.ts 的禁止表同义，供逐字段断言。 */
const INTERNAL_WORDING_RE = /门禁|步骤表|流程调度|触发原因|无需人工干预|放行/u
const NVS_MARKER_RE =
	/^\s*scene\s+\S[^\n]*\n\s*source\s+\S|^\s*source\s+p\d{3,}|^\s*@[a-z]+(?:\s|$)|#\d{4}\b/mu

function makeReadyCrewConfig(): CrewConfigLike {
	return {
		providers: [
			{
				id: 'p-main',
				name: 'Main Relay',
				baseUrl: 'https://relay.invalid/v1',
				format: 'openai-completions',
				compat: 'openai',
				models: [
					{ id: 'text-main', name: 'Text Main', kind: 'text', vision: true },
					{ id: 'img-gen', name: 'Image Gen', kind: 'image' },
				],
			},
		],
		assignments: {
			main: { providerId: 'p-main', modelId: 'text-main' },
			image: { providerId: 'p-main', modelId: 'img-gen' },
		},
	}
}

function makeModel(
	id = 'copy-test-model',
	provider = 'custom',
): Model<'openai-completions'> {
	return {
		id,
		name: id,
		api: 'openai-completions',
		provider,
		baseUrl: 'https://relay.invalid/v1',
		input: ['text', 'image'],
		cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
		reasoning: false,
		contextWindow: 128_000,
		maxTokens: 4096,
	}
}

function makeUsage(input = 24, output = 12): Usage {
	return {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	}
}

function makePendingMessage(
	model: Model<'openai-completions'>,
	content: AssistantMessage['content'] = [],
): AssistantMessage {
	return {
		role: 'assistant',
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: makeUsage(0, 0),
		stopReason: 'pending',
		timestamp: Date.now(),
	}
}

function emitTextTurn(model: Model<'openai-completions'>, text: string) {
	const stream = createAssistantMessageEventStream()
	const finalMessage: AssistantMessage = {
		role: 'assistant',
		content: [{ type: 'text', text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: makeUsage(25, 12),
		stopReason: 'stop',
		timestamp: Date.now(),
	}
	queueMicrotask(() => {
		stream.push({ type: 'start', partial: makePendingMessage(model) })
		stream.push({
			type: 'text_start',
			contentIndex: 0,
			partial: makePendingMessage(model, [{ type: 'text', text: '' }]),
		})
		stream.push({
			type: 'text_delta',
			contentIndex: 0,
			delta: text,
			partial: makePendingMessage(model, [{ type: 'text', text }]),
		})
		stream.push({
			type: 'text_end',
			contentIndex: 0,
			content: text,
			partial: makePendingMessage(model, [{ type: 'text', text }]),
		})
		stream.push({ type: 'done', reason: 'stop', message: finalMessage })
	})
	return stream
}

function scanAll(name: string, dtos: readonly unknown[]): void {
	const leaks = dtos.flatMap((dto) => scanDtoForLeaks(dto as Jsonish))
	expect(leaks, `${name} 泄漏：${leaks.join(' | ')}`).toEqual([])
}

describe('agent-crew 创作者文案：确认卡/时间线/预览不含内部措辞与原文', () => {
	let scratchDir = ''
	const openProjects: DomainProject[] = []

	beforeEach(async () => {
		vi.stubEnv('NL_REPLAY', '')
		scratchDir = await mkdtemp(join(tmpdir(), 'ac21-noleak-copy-'))
	})

	afterEach(async () => {
		for (const project of openProjects.splice(0, openProjects.length)) {
			try {
				project.close()
			} catch {
				// 已关闭的工程忽略
			}
		}
		vi.unstubAllEnvs()
		vi.unstubAllGlobals()
		if (scratchDir) {
			await rm(scratchDir, { recursive: true, force: true })
		}
	})

	async function bootstrap(name: string, title: string) {
		const sourcePath = join(scratchDir, `${name}.txt`)
		await writeFile(sourcePath, SAMPLE_TXT, 'utf8')
		const res = await bootstrapCrewProject({
			sourcePath,
			folder: join(scratchDir, `${name}-projects`),
			projectDirName: name,
			title,
			workId: FIXED_WORK_ID,
			preset: 'default',
			config: makeReadyCrewConfig(),
		})
		if (!res.ok) throw new Error(`bootstrap 失败：${res.userMessage}`)
		openProjects.push(res.project)
		return res
	}

	it('W2 离线实跑到确认卡：门禁卡摘要/派发条目/会话预览/告警全量为创作者可读中文', async () => {
		const boot = await bootstrap('gate-copy', '测试作品确认卡文案')
		// 预置已交付的分卷大纲，让流水线直接停在目录确认卡。
		await boot.project.write(projectFiles.skeleton(boot.volumeId), {
			formatVersion,
			volumeId: boot.volumeId,
			overview: '雨夜初遇后两人天台告别。',
			chapters: [
				{ chapterId: 'ch0001', progress: '雨夜走廊初遇' },
				{ chapterId: 'ch0002', progress: '天台告别启程' },
			],
		})
		await boot.project.write(projectFiles.digest(boot.volumeId), {
			formatVersion,
			volumeId: boot.volumeId,
			summary: '两人在雨夜相遇，随后在天台告别。',
		})
		await prepareVisualResult(boot)
		const projectDir = boot.project.root
		boot.project.close()
		openProjects.length = 0

		const streamFn: StreamFn = (model) =>
			emitTextTurn(model as Model<'openai-completions'>, '已完成当前处理。')
		const seenEvents: EventEnvelope['event'][] = []
		const eventListeners = new Set<(event: EventEnvelope['event']) => void>()
		const app = createCrewAppRuntime({
			cacheDir: join(scratchDir, 'gate-cache'),
			resolveProjectDir: async (id) =>
				id === FIXED_WORK_ID ? projectDir : null,
			publishEvent: (envelope) => {
				seenEvents.push(envelope.event)
				for (const listener of eventListeners) listener(envelope.event)
			},
			resolveModel: async () => ({
				model: makeModel(),
				apiKey: 'offline-test-key',
			}),
			streamFn,
		})
		const handlers: CrewCommandHandlers = app.getHandlers()
		const call = async <K extends keyof CrewCommandHandlers>(
			name: K,
			input: Parameters<CrewCommandHandlers[K]>[0],
		): Promise<Awaited<ReturnType<CrewCommandHandlers[K]>>> =>
			(await handlers[name](
				input as never,
				new AbortController().signal,
			)) as never
		const waitForEvent = (
			predicate: (event: EventEnvelope['event']) => boolean,
			fromIndex = 0,
		): Promise<EventEnvelope['event']> => {
			const already = seenEvents.slice(fromIndex).find(predicate)
			if (already) return Promise.resolve(already)
			const deferred = Promise.withResolvers<EventEnvelope['event']>()
			const listener = (event: EventEnvelope['event']) => {
				if (predicate(event)) {
					eventListeners.delete(listener)
					deferred.resolve(event)
				}
			}
			eventListeners.add(listener)
			return deferred.promise
		}

		try {
			await call('crew.start', { workId: FIXED_WORK_ID, autoStart: true })
			const alert = await waitForEvent(
				(event) =>
					event.type === 'crew.alert' && event.payload.kind === 'confirm',
			)
			if (alert.type !== 'crew.alert') throw new Error('missing alert')

			// 告警（制卡贴片）：创作者可读中文，不出现内部流程措辞
			expect(alert.payload.title).toContain('请确认')
			expect(alert.payload.title).not.toMatch(INTERNAL_WORDING_RE)
			expect(alert.payload.summary).toContain('资料员')
			expect(alert.payload.summary).toContain('大纲')
			expect(alert.payload.summary).toContain('画布')
			expect(alert.payload.summary).not.toMatch(INTERNAL_WORDING_RE)
			scanAll('确认告警', [alert.payload])

			// 提案 DTO：确认卡标题/摘要/字段同样只有创作者可读文案
			const overview = await call('crew.overview', {
				workId: FIXED_WORK_ID,
			})
			const producerId = overview.roles.find(
				(role) => role.role === 'producer',
			)?.activeSessionId
			if (!producerId) throw new Error('没有找到待确认门禁的制片会话。')
			const gateProp = (
				await call('session.get', {
					workId: FIXED_WORK_ID,
					sessionId: producerId,
				})
			).relatedProposals.find(
				(p) =>
					p.actionKind === 'workflow.gate_approve' && p.targetId === 'outline',
			)
			expect(gateProp).toBeTruthy()
			if (!gateProp) {
				throw new Error('缺少目录确认提案')
			}
			expect(gateProp.title).toContain('请确认')
			expect(gateProp.title).not.toMatch(INTERNAL_WORDING_RE)
			expect(gateProp.summary).toContain('资料员')
			expect(gateProp.summary).toContain('大纲')
			expect(gateProp.summary).not.toMatch(INTERNAL_WORDING_RE)
			for (const field of gateProp.fields ?? []) {
				expect(field.label).not.toMatch(INTERNAL_WORDING_RE)
				expect(field.value).not.toMatch(INTERNAL_WORDING_RE)
			}
			// 整份提案 DTO 过泄漏扫描（机器句柄字段白名单豁免）
			scanAll('目录确认提案', [gateProp])

			// 制片会话里的确认卡条目：与告警同一份创作者文案
			const sessions = await call('session.list', {
				workId: FIXED_WORK_ID,
			})
			const producer = sessions.sessions.find((s) => s.role === 'producer')
			const archivist = sessions.sessions.find((s) => s.role === 'archivist')
			expect(producer).toBeTruthy()
			expect(archivist).toBeTruthy()
			if (!producer || !archivist) {
				throw new Error('缺少制片或资料员会话')
			}
			const producerGet = await call('session.get', {
				workId: FIXED_WORK_ID,
				sessionId: producer.sessionId,
			})
			const confirmCard = producerGet.entries.find(
				(entry) => entry.card?.kind === 'proposal',
			)
			expect(confirmCard).toBeTruthy()
			expect(confirmCard?.card?.summary).toContain('资料员')
			expect(confirmCard?.card?.summary).toContain('大纲')
			expect(JSON.stringify(confirmCard?.card)).not.toMatch(INTERNAL_WORDING_RE)

			// 资料员会话的派发条目：时间线只见中文摘要，模型指令原文留在持久层
			const archivistGet = await call('session.get', {
				workId: FIXED_WORK_ID,
				sessionId: archivist.sessionId,
			})
			const dispatch = archivistGet.entries.find(
				(entry) => entry.displaySummary !== undefined,
			)
			expect(dispatch).toBeTruthy()
			expect(dispatch?.text).toBe(dispatch?.displaySummary)
			expect(dispatch?.text).not.toContain('按初次导入流程')
			expect(dispatch?.text).not.toContain(FIXED_WORK_ID)
			expect(dispatch?.text).not.toMatch(/vol-\d/)
			expect(dispatch?.text).not.toMatch(INTERNAL_WORDING_RE)

			// 会话卡预览不带内部措辞
			for (const session of sessions.sessions) {
				expect(session.lastTextPreview ?? '').not.toMatch(INTERNAL_WORDING_RE)
				expect(session.lastTextPreview ?? '').not.toMatch(NVS_MARKER_RE)
			}

			// 全量 DTO 扫描（含中文禁止表与 NVS 标记）
			const canvasDtos = await Promise.all(
				(['outline', 'illustrations', 'bible', 'visual_finalize'] as const).map(
					(kind) => call('canvas.get', { workId: FIXED_WORK_ID, kind }),
				),
			)
			scanAll('门禁暂停时', [
				alert.payload,
				overview,
				sessions,
				producerGet,
				archivistGet,
				...canvasDtos,
			])

			// 批准后继续推进：下一道确认卡同样为创作者文案
			const cursor = seenEvents.length
			await call(
				'session.proposal.resolve',
				await proposalInput(projectDir, FIXED_WORK_ID, gateProp.proposalId),
			)
			const nextAlert = await waitForEvent(
				(event) =>
					event.type === 'crew.alert' && event.payload.kind === 'confirm',
				cursor,
			)
			if (nextAlert.type !== 'crew.alert') throw new Error('missing alert')
			expect(nextAlert.payload.summary).not.toMatch(INTERNAL_WORDING_RE)
			expect(nextAlert.payload.title).not.toMatch(INTERNAL_WORDING_RE)

			// 面向模型的确认注记：时间线只显示「已确认」摘要，不显示括号注记原文
			const producerAfter = await call('session.get', {
				workId: FIXED_WORK_ID,
				sessionId: producer.sessionId,
			})
			const noteEntry = producerAfter.entries
				.filter((entry) => entry.messageRole === 'user')
				.at(-1)
			expect(noteEntry?.text).toContain('已确认')
			expect(noteEntry?.text).not.toContain('[创作者已确认')
			const sessionsAfter = await call('session.list', {
				workId: FIXED_WORK_ID,
			})
			const overviewAfter = await call('crew.overview', {
				workId: FIXED_WORK_ID,
			})
			scanAll('确认放行后', [
				nextAlert.payload,
				overviewAfter,
				sessionsAfter,
				producerAfter,
			])
		} finally {
			await app.shutdown()
		}
	})

	it('会话条目 DTO：派发只显摘要、原始剧本换摘要、插话只见创作者原文、错误卡零外泄', async () => {
		const boot = await bootstrap('entry-copy', '测试条目文案')
		const project = boot.project
		const chapter = project.store.listChapters(FIXED_WORK_ID)[0]
		expect(chapter).toBeTruthy()

		const session = project.store.createSession({
			workId: FIXED_WORK_ID,
			role: 'writer',
			anchorKind: 'chapter',
			anchorId: chapter.chapterId,
			title: `编剧 · 第 ${chapter.seq} 章「${chapter.title}」`,
			origin: 'pipeline',
		})

		// 派发条目：模型指令原文含工具名/章节号/设定集段落标题，只显摘要
		project.store.appendSessionEntry({
			sessionId: session.sessionId,
			kind: 'message',
			actor: 'user',
			focus: null,
			content: {
				format: 'pi-message-v1',
				displaySummary: `创作第 ${chapter.seq} 章「${chapter.title}」剧本`,
				message: {
					role: 'user',
					content: [
						{
							type: 'text',
							text: `请为章节「${chapter.title}」（\`${chapter.chapterId}\`）编写完整 .nvs 剧本初稿。\n\n### 已揭示设定集摘要\n#### 术语表\n请调用 art_paint 工具绘制主视觉。\n\n### 输出格式提醒\n请直接输出纯文本 .nvs 剧本（不要包裹在 JSON 或 Markdown 代码块中）。`,
						},
					],
					timestamp: Date.now(),
				},
			},
		})

		// 编剧流式产出：原始 .nvs 正文留在模型历史，界面换创作者可读摘要
		const nvsText = [
			'scene 雨夜走廊',
			'source p0001-p0002',
			'',
			'@bg room/dusk fade 1.5',
			'@show traveler/coat/calm left',
			'alice: “你终于来了。” #0001',
			': 夜色降临，走廊尽头亮起一点微光。 #0002',
		].join('\n')
		project.store.appendSessionEntry({
			sessionId: session.sessionId,
			kind: 'message',
			actor: 'assistant',
			focus: null,
			content: {
				format: 'pi-message-v1',
				message: {
					role: 'assistant',
					content: [{ type: 'text', text: nvsText }],
					timestamp: Date.now(),
				},
			},
		})

		// 错误卡：原始错误经运行时呈现后只剩中文可读文案
		persistUiCard(
			project,
			session.sessionId,
			presentRuntimeErrorCard(
				new Error('ENOENT: no such file or directory, open /tmp/x'),
			),
			{ actor: 'system' },
		)
		// 带定位焦点的插话：焦点上下文只给模型，时间线只显创作者原文
		const roleRuntime = new RoleSessionRuntime({ project })
		await roleRuntime.steer(session.sessionId, {
			text: '[定位焦点] 类型：章节｜目标：雨夜初遇（ch0001）\n\n请把这一章写得更有悬念。',
			focus: {
				kind: 'chapter',
				id: chapter.chapterId,
				chapterId: chapter.chapterId,
				label: `聚焦 ${chapter.chapterId}`,
			},
			displaySummary: '请把这一章写得更有悬念。',
		})

		const app = createCrewAppRuntime({
			cacheDir: join(scratchDir, 'entry-cache'),
			resolveProjectDir: async (id) =>
				id === FIXED_WORK_ID ? boot.projectRoot : null,
			publishEvent: (_envelope: EventEnvelope) => {},
		})
		const handlers: CrewCommandHandlers = app.getHandlers()
		const call = async <K extends keyof CrewCommandHandlers>(
			name: K,
			input: Parameters<CrewCommandHandlers[K]>[0],
		): Promise<Awaited<ReturnType<CrewCommandHandlers[K]>>> =>
			(await handlers[name](
				input as never,
				new AbortController().signal,
			)) as never

		const sessionGet = await call('session.get', {
			workId: FIXED_WORK_ID,
			sessionId: session.sessionId,
		})

		const dispatchEntry = sessionGet.entries.find(
			(entry) => entry.displaySummary !== undefined,
		)
		expect(dispatchEntry).toBeTruthy()
		expect(dispatchEntry?.text).toBe(dispatchEntry?.displaySummary)
		expect(dispatchEntry?.text).not.toContain('art_paint')
		expect(dispatchEntry?.text).not.toContain(chapter.chapterId)
		expect(dispatchEntry?.text).not.toContain('已揭示设定集')
		expect(dispatchEntry?.text).not.toContain('请为章节')

		const nvsEntry = sessionGet.entries.find(
			(entry) => entry.kind === 'message' && entry.actor === 'assistant',
		)
		expect(nvsEntry).toBeTruthy()
		expect(nvsEntry?.text).toBe('剧本草稿已提交，等待校验与落盘。')
		expect(nvsEntry?.text).not.toMatch(NVS_MARKER_RE)
		expect(nvsEntry?.text).not.toContain('traveler/coat/calm')
		expect(nvsEntry?.text).not.toContain('scene')

		const steerEntry = sessionGet.entries
			.filter((entry) => entry.messageRole === 'user')
			.at(-1)
		expect(steerEntry?.text).toBe('请把这一章写得更有悬念。')
		expect(steerEntry?.text).not.toContain('定位焦点')
		expect(steerEntry?.text).not.toContain(chapter.chapterId)

		const errorCard = sessionGet.entries.find(
			(entry) => entry.card?.kind === 'error',
		)
		expect(errorCard).toBeTruthy()
		expect(JSON.stringify(errorCard?.card)).not.toContain('ENOENT')

		// 会话卡预览：最后一条可读正文是插话摘要，不回落到剧本原文
		const sessions = await call('session.list', {
			workId: FIXED_WORK_ID,
		})
		const writerSummary = sessions.sessions.find(
			(s) => s.sessionId === session.sessionId,
		)
		expect(writerSummary?.lastTextPreview).toBe('请把这一章写得更有悬念。')

		// 模型指令与剧本原文仍完整留在持久层（loadSessionTimeline 原样可取）
		const rawEntries = project.store.listSessionEntries(session.sessionId)
		const rawText = JSON.stringify(rawEntries)
		expect(rawText).toContain('art_paint')
		expect(rawText).toContain('scene 雨夜走廊')

		scanAll('会话条目', [sessionGet, sessions])
	})
})
