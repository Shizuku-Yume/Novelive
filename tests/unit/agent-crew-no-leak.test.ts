import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import {
	type AssistantMessage,
	type AssistantMessageEventStream,
	createAssistantMessageEventStream,
	type Model,
	type ToolCall,
	type Usage,
} from '@earendil-works/pi-ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
	AgentRuntimeError,
	crewToolDisplayLabel,
	RoleSessionRuntime,
} from '../../packages/creator/src/agent-runtime'
import {
	type CrewCommandHandlers,
	createCrewAppRuntime,
} from '../../packages/creator/src/app'
import type { EventEnvelope } from '../../packages/creator/src/contract'
import {
	ALL_CREW_TOOL_NAMES,
	assembleRoleTools,
	type CrewConfigLike,
} from '../../packages/creator/src/crew'
import {
	createDisplayTextResolver,
	type DomainProject,
} from '../../packages/creator/src/domain'
import { bootstrapCrewProject } from '../../packages/creator/src/import/bootstrap'
import { collectDtoStrings, type Jsonish, scanDtoForLeaks } from './leak-scan'

const SAMPLE_TXT = `第一章 雨夜初遇

夜色沉沉，细雨敲打着旧校舍的玻璃窗。

第二章 天台告别

清晨的风吹过天台，两个人影倚着栏杆。

第三章 归途

夕阳把回家的路染成了橘色。
`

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

const FIXED_WORK_ID = '11111111-2222-4333-8444-555555555555'

describe('agent-crew 零外泄合约：会话/卡片/提案 DTO 只含创作者可读中文', () => {
	let scratchDir = ''
	let project: DomainProject | undefined

	beforeEach(async () => {
		vi.stubEnv('NL_REPLAY', '')
		scratchDir = await mkdtemp(join(tmpdir(), 'ac21-noleak-'))
	})

	afterEach(async () => {
		project?.close()
		project = undefined
		vi.unstubAllEnvs()
		vi.unstubAllGlobals()
		if (scratchDir) {
			await rm(scratchDir, { recursive: true, force: true })
		}
	})

	it('脚本化中文模型输出下：会话/概览/画布/提案/卡片 DTO 除机器句柄字段外零外泄', async () => {
		const sourcePath = join(scratchDir, 'story.txt')
		await writeFile(sourcePath, SAMPLE_TXT, 'utf8')
		const res = await bootstrapCrewProject({
			sourcePath,
			folder: join(scratchDir, 'projects'),
			projectDirName: 'story',
			title: '测试作品',
			workId: FIXED_WORK_ID,
			preset: 'default',
			config: makeReadyCrewConfig(),
		})
		if (!res.ok) throw new Error(res.userMessage)
		project = res.project
		const projectDir = res.projectRoot

		const chapter = project.store.listChapters(FIXED_WORK_ID)[0]
		expect(chapter).toBeTruthy()
		const chapterId = chapter.chapterId // ch0001

		project.store.upsertAsset({
			workId: FIXED_WORK_ID,
			assetId: 'traveler/coat/calm',
			kind: 'expression',
			scopeLevel: 'work',
			scopeId: FIXED_WORK_ID,
			filePath: 'assets/traveler_coat_calm.webp',
		})

		project.store.upsertAsset({
			workId: FIXED_WORK_ID,
			assetId: 'heroine/look',
			kind: 'character',
			scopeLevel: 'work',
			scopeId: FIXED_WORK_ID,
			filePath: 'assets/heroine_look.webp',
		})

		const session = project.store.createSession({
			workId: FIXED_WORK_ID,
			role: 'writer',
			anchorKind: 'chapter',
			anchorId: chapterId,
			title: `编剧 · 第 ${chapter.seq} 章「${chapter.title}」`,
			origin: 'pipeline',
		})

		const instructionText =
			'调用 source_read 与 script_read_chapter 读取 ch0001 的 p0001 ~ p0009，' +
			'对照原文后用 script_write 落盘；asset traveler/coat/calm 已就绪。'
		project.store.appendSessionEntry({
			sessionId: session.sessionId,
			kind: 'message',
			actor: 'user',
			focus: null,
			content: {
				format: 'pi-message-v1',
				displaySummary: `编剧撰写第 ${chapter.seq} 章「${chapter.title}」剧本。`,
				message: {
					role: 'user',
					content: [{ type: 'text', text: instructionText }],
					timestamp: Date.now(),
				},
			},
		})

		project.store.appendSessionEntry({
			sessionId: session.sessionId,
			kind: 'message',
			actor: 'writer',
			focus: {
				kind: 'chapter',
				id: chapterId,
				chapterId,
				label: `聚焦 ${chapterId}`,
			},
			content: {
				format: 'pi-message-v1',
				thinkingDurationMs: 1234,
				message: {
					role: 'assistant',
					content: [
						{ type: 'thinking', thinking: 'secret plan leaked here' },
						{
							type: 'text',
							text: `已读取 ${chapterId} 与段落 p0001，资产 traveler/coat/calm 待绘制。`,
						},
					],
					timestamp: Date.now(),
				},
			},
		})

		project.store.appendSessionEntry({
			sessionId: session.sessionId,
			kind: 'tool',
			actor: 'writer',
			focus: null,
			content: {
				format: 'pi-message-v1',
				message: {
					role: 'toolResult',
					toolCallId: 'call-0001',
					toolName: 'script_read_chapter',
					content: [
						{
							type: 'text',
							text: `工具原文输出：${chapterId} p0001 ~ p0009 traveler/coat/calm`,
						},
					],
					isError: false,
					timestamp: Date.now(),
				},
			},
		})

		project.store.appendSessionEntry({
			sessionId: session.sessionId,
			kind: 'card',
			actor: 'writer',
			focus: null,
			content: {
				card: {
					kind: 'tool_result',
					status: 'success',
					title: `读取章节（${chapterId}）`,
					summary: `共 9 段（p0001 ~ p0009），关联 traveler/coat/calm`,
					fields: [
						{ label: '章节', value: chapterId },
						{ label: '返回段数', value: 'p0001 ~ p0009' },
						{ label: '资产', value: 'traveler/coat/calm' },
					],
					assetIds: ['traveler/coat/calm'],
					actions: [
						{
							id: 'confirm',
							label: '确认',
							kind: 'primary',
							actionType: 'approve_proposal',
							payload: {
								proposalId: 'f47ac10b-58cc-4372-a567-0e02b2c3d479',
							},
						},
					],
				},
			},
		})

		project.store.appendSessionEntry({
			sessionId: session.sessionId,
			kind: 'sync',
			actor: 'writer',
			focus: null,
			content: {
				kind: 'sync',
				title: `章节 ${chapterId} 更新`,
				summary: `章节 ${chapterId} 剧本已同步至下游`,
			},
		})

		project.store.appendSessionEntry({
			sessionId: session.sessionId,
			kind: 'compaction',
			actor: 'system',
			focus: null,
			content: {
				format: 'compaction-v1',
				summary: [
					`- 用户：请对照 ${chapterId} 与 traveler/coat/calm 续写`,
					'- 助手：已读取章节 | 调用工具：读取章节剧本',
					'- 工具结果（读取章节剧本）：成功',
				].join('\n'),
				compactedUpToSeq: 2,
				droppedCount: 5,
			},
		})

		project.store.createProposal({
			workId: FIXED_WORK_ID,
			sessionId: session.sessionId,
			actionKind: 'edit_scene:replace_lines',
			targetKind: 'chapter',
			targetId: chapterId,
			targetRevision: 1,
			summary: { summary: `请确认对 ${chapterId} 的场景精修。` },
		})

		const runtime = createCrewAppRuntime({
			cacheDir: join(scratchDir, 'cache'),
			resolveProjectDir: async (id) =>
				id === FIXED_WORK_ID ? projectDir : null,
			publishEvent: (_envelope: EventEnvelope) => {},
		})
		const handlers: CrewCommandHandlers = runtime.getHandlers()
		const call = async <K extends keyof CrewCommandHandlers>(
			name: K,
			input: Parameters<CrewCommandHandlers[K]>[0],
		): Promise<Awaited<ReturnType<CrewCommandHandlers[K]>>> =>
			(await handlers[name](
				input as never,
				new AbortController().signal,
			)) as never

		const overview = await call('crew.overview', { workId: FIXED_WORK_ID })
		const sessionList = await call('session.list', { workId: FIXED_WORK_ID })
		const sessionGet = await call('session.get', {
			workId: FIXED_WORK_ID,
			sessionId: session.sessionId,
		})

		const canvasOutline = await call('canvas.get', {
			workId: FIXED_WORK_ID,
			kind: 'outline',
		})
		const canvasIllustrations = await call('canvas.get', {
			workId: FIXED_WORK_ID,
			kind: 'illustrations',
		})
		const canvasBible = await call('canvas.get', {
			workId: FIXED_WORK_ID,
			kind: 'bible',
		})
		const canvasVisualFinalize = await call('canvas.get', {
			workId: FIXED_WORK_ID,
			kind: 'visual_finalize',
		})

		// 派发条目：界面只见摘要，指令原文（含工具名与编号）不下发
		const dispatchEntry = sessionGet.entries.find(
			(entry) => entry.displaySummary !== undefined,
		)
		expect(dispatchEntry).toBeTruthy()
		expect(dispatchEntry?.text).toBe(dispatchEntry?.displaySummary)
		expect(dispatchEntry?.text).not.toContain('source_read')
		expect(dispatchEntry?.text).not.toContain(chapterId)

		// 模型推理：DTO 只带耗时，不带原文
		const assistantEntry = sessionGet.entries.find(
			(entry) => entry.thinkingDurationMs !== undefined,
		)
		expect(assistantEntry).toBeTruthy()
		expect(assistantEntry && 'thinking' in assistantEntry).toBe(false)
		expect(JSON.stringify(assistantEntry)).not.toContain('secret plan')

		// 兜底净化：写入端漏掉的编号在 DTO 出口被替换为展示名
		const resolvedEntry = sessionGet.entries.find((entry) =>
			entry.text?.includes('已读取'),
		)
		expect(resolvedEntry?.text).toContain(`第 ${chapter.seq} 章`)
		expect(resolvedEntry?.text).not.toContain(chapterId)
		expect(resolvedEntry?.text).not.toContain('p0001')

		const cardEntry = sessionGet.entries.find((entry) => entry.card)
		expect(cardEntry?.card?.title).toContain(`第 ${chapter.seq} 章`)
		const fieldValues = (cardEntry?.card?.fields ?? []).map((f) => f.value)
		expect(fieldValues.some((v) => v.includes(chapterId))).toBe(false)
		expect(fieldValues.some((v) => v.includes('p0001'))).toBe(false)
		expect(fieldValues.some((v) => v.includes('traveler/coat/calm'))).toBe(
			false,
		)

		const syncEntry = sessionGet.entries.find((entry) => entry.syncSummary)
		expect(syncEntry?.syncSummary).not.toContain(chapterId)

		// 压缩摘要：内部编号/资产键已投影为展示名，工具只留中文名
		const compactionEntry = sessionGet.entries.find(
			(entry) => entry.compactionSummary !== undefined,
		)
		expect(compactionEntry).toBeTruthy()
		expect(compactionEntry?.compactionSummary).toContain(`第 ${chapter.seq} 章`)
		expect(compactionEntry?.compactionSummary).not.toContain(chapterId)
		expect(compactionEntry?.compactionSummary).not.toContain('traveler/coat')
		expect(compactionEntry?.compactionSummary).not.toContain(
			'script_read_chapter',
		)
		expect(compactionEntry?.compactionSummary).toContain('读取章节剧本')

		// 工具条目：结果原文不下发，工具名/调用号仅作机器句柄字段
		const toolEntry = sessionGet.entries.find((entry) => entry.kind === 'tool')
		expect(toolEntry).toBeTruthy()
		expect(toolEntry?.text).toBeUndefined()

		// 提案标题回退为中文动作名而非 actionKind
		expect(sessionGet.proposals.length).toBeGreaterThan(0)
		expect(sessionGet.proposals[0]?.title).toBe('场景精修')
		expect(sessionGet.proposals[0]?.summary).toContain(`第 ${chapter.seq} 章`)

		// 全量 DTO 扫描：除机器句柄白名单字段外，所有字符串零泄漏
		const scanned = [
			overview,
			sessionList,
			sessionGet,
			canvasOutline,
			canvasIllustrations,
			canvasBible,
			canvasVisualFinalize,
		].flatMap((dto) => collectDtoStrings(dto as unknown as Jsonish))
		expect(scanned.length).toBeGreaterThan(0)
		const leaks = [
			overview,
			sessionList,
			sessionGet,
			canvasOutline,
			canvasIllustrations,
			canvasBible,
			canvasVisualFinalize,
		].flatMap((dto) => scanDtoForLeaks(dto as unknown as Jsonish))
		expect(leaks).toEqual([])
	})

	function makeModel(
		id = 'test-model',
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
			contextWindow: 100_000,
			maxTokens: 4096,
		}
	}

	function makeUsage(input = 20, output = 10): Usage {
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

	function emitToolCallTurn(
		model: Model<'openai-completions'>,
		calls: Array<{
			id: string
			name: string
			arguments: Record<string, unknown>
		}>,
	) {
		const stream = createAssistantMessageEventStream()
		const blocks: ToolCall[] = calls.map((call) => ({
			type: 'toolCall',
			id: call.id,
			name: call.name,
			arguments: call.arguments as ToolCall['arguments'],
		}))
		const finalMessage: AssistantMessage = {
			role: 'assistant',
			content: blocks,
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: makeUsage(30, 15),
			stopReason: 'toolUse',
			timestamp: Date.now(),
		}
		queueMicrotask(() => {
			stream.push({ type: 'start', partial: makePendingMessage(model) })
			for (let i = 0; i < blocks.length; i += 1) {
				stream.push({
					type: 'toolcall_start',
					contentIndex: i,
					partial: makePendingMessage(model, blocks.slice(0, i + 1)),
				})
				stream.push({
					type: 'toolcall_end',
					contentIndex: i,
					toolCall: blocks[i],
					partial: makePendingMessage(model, blocks.slice(0, i + 1)),
				})
			}
			stream.push({ type: 'done', reason: 'toolUse', message: finalMessage })
		})
		return stream
	}

	function emitDeltaTurn(
		model: Model<'openai-completions'>,
		deltas: readonly string[],
	) {
		const stream = createAssistantMessageEventStream()
		const full = deltas.join('')
		const finalMessage: AssistantMessage = {
			role: 'assistant',
			content: [{ type: 'text', text: full }],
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
			let acc = ''
			for (const delta of deltas) {
				acc += delta
				stream.push({
					type: 'text_delta',
					contentIndex: 0,
					delta,
					partial: makePendingMessage(model, [{ type: 'text', text: acc }]),
				})
			}
			stream.push({
				type: 'text_end',
				contentIndex: 0,
				content: full,
				partial: makePendingMessage(model, [{ type: 'text', text: full }]),
			})
			stream.push({ type: 'done', reason: 'stop', message: finalMessage })
		})
		return stream
	}

	it('真实工具循环卡死：中止错误与持久化错误卡只含中文展示名', async () => {
		const sourcePath = join(scratchDir, 'story.txt')
		await writeFile(sourcePath, SAMPLE_TXT, 'utf8')
		const res = await bootstrapCrewProject({
			sourcePath,
			folder: join(scratchDir, 'projects'),
			projectDirName: 'story-stall',
			title: '测试作品',
			workId: FIXED_WORK_ID,
			preset: 'default',
			config: makeReadyCrewConfig(),
		})
		if (!res.ok) throw new Error(res.userMessage)
		project = res.project
		const chapter = project.store.listChapters(FIXED_WORK_ID)[0]
		expect(chapter).toBeTruthy()

		const session = project.store.createSession({
			workId: FIXED_WORK_ID,
			role: 'archivist',
			anchorKind: 'work',
			anchorId: FIXED_WORK_ID,
			title: '资料员 · 循环卡死复现',
			origin: 'user',
		})

		const tools = assembleRoleTools('archivist', {
			project,
			workId: FIXED_WORK_ID,
			volumeId: res.volumeId,
			sessionId: session.sessionId,
		})

		const runtime = new RoleSessionRuntime({ project })
		let turn = 0
		const streamFn: StreamFn = (m) => {
			turn += 1
			return emitToolCallTurn(m as Model<'openai-completions'>, [
				{
					id: `call_dup_${turn}`,
					name: 'source_read',
					arguments: { chapterId: chapter.chapterId },
				},
			])
		}

		let caught: unknown
		try {
			await runtime.runSession({
				sessionId: session.sessionId,
				model: makeModel(),
				systemPrompt: '测试循环卡死。',
				prompt: '请读取原文。',
				tools,
				streamFn,
			})
		} catch (err) {
			caught = err
		}

		expect(caught).toBeInstanceOf(AgentRuntimeError)
		const err = caught as AgentRuntimeError
		expect(err.code).toBe('tool_loop_stall')
		// 已注册 crew 工具 → 错误卡透出中文展示名，不透出原始工具名
		expect(err.message).toContain('读取章节原文或章节清单')
		expect(err.message).not.toContain('source_read')
		expect(err.structured.details?.toolName).toBe('source_read')

		// 持久化的错误卡经 session.get 投影后同样零工具名
		const app = createCrewAppRuntime({
			cacheDir: join(scratchDir, 'cache'),
			resolveProjectDir: async (id) =>
				id === FIXED_WORK_ID ? res.projectRoot : null,
			publishEvent: (_envelope: EventEnvelope) => {},
		})
		const handlers: CrewCommandHandlers = app.getHandlers()
		const sessionGet = await handlers['session.get'](
			{ workId: FIXED_WORK_ID, sessionId: session.sessionId },
			new AbortController().signal,
		)

		const errorCard = sessionGet.entries.find(
			(entry) => entry.card?.kind === 'error',
		)
		expect(errorCard).toBeTruthy()
		expect(JSON.stringify(errorCard?.card)).not.toContain('source_read')
		expect(JSON.stringify(errorCard?.card)).toContain('读取章节原文或章节清单')
		expect(scanDtoForLeaks(sessionGet as unknown as Jsonish)).toEqual([])
	})

	it('文本增量跨片工具名：实时 delta 与持久化正文共用展示边界，创作正文不动', async () => {
		const sourcePath = join(scratchDir, 'story.txt')
		await writeFile(sourcePath, SAMPLE_TXT, 'utf8')
		const res = await bootstrapCrewProject({
			sourcePath,
			folder: join(scratchDir, 'projects'),
			projectDirName: 'story-delta',
			title: '测试作品',
			workId: FIXED_WORK_ID,
			preset: 'default',
			config: makeReadyCrewConfig(),
		})
		if (!res.ok) throw new Error(res.userMessage)
		project = res.project
		const chapter = project.store.listChapters(FIXED_WORK_ID)[0]
		expect(chapter).toBeTruthy()

		// 「sour」与「ce_read」分处两个 delta，跨片也要替换为展示名
		const deltas = [
			'调用 sour',
			'ce_read 读取原文后，用 bible_write 落设定；',
			'其余按既定节奏推进。',
		]
		const events: EventEnvelope[] = []
		// session.send 立即返回；回合完成由 done 增量事件驱动，不轮询
		const { promise: turnDone, resolve: markDone } =
			Promise.withResolvers<void>()
		const app = createCrewAppRuntime({
			cacheDir: join(scratchDir, 'cache'),
			resolveProjectDir: async (id) =>
				id === FIXED_WORK_ID ? res.projectRoot : null,
			publishEvent: (envelope) => {
				events.push(envelope)
				if (
					envelope.event.type === 'session.delta' &&
					envelope.event.payload.done === true
				) {
					markDone()
				}
			},
			resolveModel: async () => ({ model: makeModel() }),
			streamFn: (m) => emitDeltaTurn(m as Model<'openai-completions'>, deltas),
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

		const opened = await call('session.open', {
			workId: FIXED_WORK_ID,
			role: 'writer',
			anchorKind: 'chapter',
			anchorId: chapter.chapterId,
		})
		const sessionId = opened.session.sessionId
		await call('session.subscribe', { workId: FIXED_WORK_ID, sessionId })
		const sent = await call('session.send', {
			workId: FIXED_WORK_ID,
			sessionId,
			text: '请读取原文后继续。',
		})
		expect(sent.mode).toBe('started')
		await turnDone
		const sessionGet = await call('session.get', {
			workId: FIXED_WORK_ID,
			sessionId,
		})

		// 实时 delta：工具名跨片也替换为中文展示名；普通路径文本不动
		const liveText = events
			.filter(
				(envelope) =>
					envelope.event.type === 'session.delta' &&
					envelope.event.payload.sessionId === sessionId &&
					typeof envelope.event.payload.textDelta === 'string',
			)
			.map((envelope) =>
				envelope.event.type === 'session.delta'
					? (envelope.event.payload.textDelta ?? '')
					: '',
			)
			.join('')
		expect(liveText).toContain('读取章节原文或章节清单')
		expect(liveText).toContain('写入或更新设定集')
		expect(liveText).not.toContain('source_read')
		expect(liveText).not.toContain('bible_write')
		expect(liveText).toContain('其余按既定节奏推进')

		// 持久化助手正文：与实时输出同一边界投影
		const assistantEntry = sessionGet.entries.find(
			(entry) => entry.kind === 'message' && entry.actor === 'assistant',
		)
		expect(assistantEntry?.text).toContain('读取章节原文或章节清单')
		expect(assistantEntry?.text).toContain('写入或更新设定集')
		expect(assistantEntry?.text).not.toContain('source_read')
		expect(assistantEntry?.text).not.toContain('bible_write')
		expect(assistantEntry?.text).toContain('其余按既定节奏推进')

		expect(scanDtoForLeaks(sessionGet as unknown as Jsonish)).toEqual([])
	})

	// 合帧窗口由总线自持的 50ms 计时驱动；等待「下一帧已投递」这一真实
	// 信号，而不是猜测固定时长

	async function startLiveRun(projectDirName: string) {
		const sourcePath = join(scratchDir, `story-${projectDirName}.txt`)
		await writeFile(sourcePath, SAMPLE_TXT, 'utf8')
		const res = await bootstrapCrewProject({
			sourcePath,
			folder: join(scratchDir, 'projects'),
			projectDirName,
			title: '测试作品',
			workId: FIXED_WORK_ID,
			preset: 'default',
			config: makeReadyCrewConfig(),
		})
		if (!res.ok) throw new Error(res.userMessage)
		project = res.project
		const chapter = project.store.listChapters(FIXED_WORK_ID)[0]
		if (!chapter) throw new Error('缺少章节')

		const events: EventEnvelope[] = []
		const { promise: turnDone, resolve: markDone } =
			Promise.withResolvers<void>()
		const firstTurnInactive = Promise.withResolvers<void>()
		const streamReady = Promise.withResolvers<{
			stream: AssistantMessageEventStream
			model: Model<'openai-completions'>
		}>()
		const textDeltaWaiters: Array<() => void> = []
		const nextTextDelta = () => {
			const { promise, resolve } = Promise.withResolvers<void>()
			textDeltaWaiters.push(resolve)
			return promise
		}
		let streamCalls = 0
		const app = createCrewAppRuntime({
			cacheDir: join(scratchDir, `cache-${projectDirName}`),
			resolveProjectDir: async (id) =>
				id === FIXED_WORK_ID ? res.projectRoot : null,
			onActiveChange: (_workId, active) => {
				if (!active) firstTurnInactive.resolve()
			},
			publishEvent: (envelope) => {
				events.push(envelope)
				if (envelope.event.type === 'session.delta') {
					if (envelope.event.payload.done === true) {
						markDone()
					}
					if (envelope.event.payload.textDelta !== undefined) {
						for (const waiter of textDeltaWaiters.splice(0)) {
							waiter()
						}
					}
				}
			},
			resolveModel: async () => ({ model: makeModel() }),
			streamFn: (m, _context, options) => {
				streamCalls += 1
				if (streamCalls === 1) {
					const model = m as Model<'openai-completions'>
					const stream = createAssistantMessageEventStream()
					// 与真实 provider 一致：中止信号到达时以 aborted 错误事件收尾，
					// 否则消费端会一直等不到终止事件
					options?.signal?.addEventListener('abort', () => {
						stream.push({
							type: 'error',
							reason: 'aborted',
							error: {
								role: 'assistant',
								content: [],
								api: model.api,
								provider: model.provider,
								model: model.id,
								usage: makeUsage(0, 0),
								stopReason: 'aborted',
								timestamp: Date.now(),
							},
						})
					})
					streamReady.resolve({ stream, model })
					return stream
				}
				// 插话/追问触发的后续模型调用直接完结，返回固定收尾文本
				return emitDeltaTurn(m as Model<'openai-completions'>, ['收到。'])
			},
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

		const opened = await call('session.open', {
			workId: FIXED_WORK_ID,
			role: 'writer',
			anchorKind: 'chapter',
			anchorId: chapter.chapterId,
		})
		const sessionId = opened.session.sessionId
		await call('session.subscribe', { workId: FIXED_WORK_ID, sessionId })
		const sent = await call('session.send', {
			workId: FIXED_WORK_ID,
			sessionId,
			text: '请读取原文。',
		})
		if (sent.mode !== 'started') throw new Error('会话未启动')

		const liveText = () =>
			events
				.filter(
					(envelope) =>
						envelope.event.type === 'session.delta' &&
						envelope.event.payload.sessionId === sessionId &&
						typeof envelope.event.payload.textDelta === 'string',
				)
				.map((envelope) =>
					envelope.event.type === 'session.delta'
						? (envelope.event.payload.textDelta ?? '')
						: '',
				)
				.join('')

		return {
			app,
			call,
			firstTurnInactive: firstTurnInactive.promise,
			events,
			liveText,
			nextTextDelta,
			sessionId,
			streamReady,
			turnDone,
		}
	}

	function beginAssistantText(
		stream: AssistantMessageEventStream,
		model: Model<'openai-completions'>,
	) {
		stream.push({ type: 'start', partial: makePendingMessage(model) })
		stream.push({
			type: 'text_start',
			contentIndex: 0,
			partial: makePendingMessage(model, [{ type: 'text', text: '' }]),
		})
	}

	function pushAssistantText(
		stream: AssistantMessageEventStream,
		model: Model<'openai-completions'>,
		fullText: string,
		delta: string,
	) {
		stream.push({
			type: 'text_delta',
			contentIndex: 0,
			delta,
			partial: makePendingMessage(model, [{ type: 'text', text: fullText }]),
		})
	}

	function endAssistantText(
		stream: AssistantMessageEventStream,
		model: Model<'openai-completions'>,
		fullText: string,
	) {
		stream.push({
			type: 'text_end',
			contentIndex: 0,
			content: fullText,
			partial: makePendingMessage(model, [{ type: 'text', text: fullText }]),
		})
		stream.push({
			type: 'done',
			reason: 'stop',
			message: {
				role: 'assistant',
				content: [{ type: 'text', text: fullText }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: makeUsage(25, 12),
				stopReason: 'stop',
				timestamp: Date.now(),
			},
		})
	}

	it('工具名片段与同帧 entrySeq 合并：不再提前下发原始片段', async () => {
		const { call, liveText, nextTextDelta, sessionId, streamReady, turnDone } =
			await startLiveRun('story-split-seq')
		const { stream, model } = await streamReady.promise

		beginAssistantText(stream, model)
		const firstFrame = nextTextDelta()
		pushAssistantText(stream, model, '调用 sour', '调用 sour')

		// 运行中的插话在产生端立刻发布 entrySeq，与「调用 sour」落入同一个
		// 50ms 合帧窗口——该 entrySeq 与正文无关，不得当作文本边界冲刷尾部。
		const steered = await call('session.send', {
			workId: FIXED_WORK_ID,
			sessionId,
			text: '顺带记录。',
		})
		expect(steered.mode).toBe('steered')

		// 等合并帧投递后再发续片：旧实现会在这一帧把「sour」原样下发
		await firstFrame
		const full = '调用 source_read 读取原文。'
		pushAssistantText(stream, model, full, 'ce_read 读取原文。')
		endAssistantText(stream, model, full)
		await turnDone

		expect(liveText()).toContain('调用 ')
		expect(liveText()).toContain('读取章节原文或章节清单')
		expect(liveText()).toContain('读取原文。')
		expect(liveText()).not.toContain('source_read')
		expect(liveText()).not.toContain('sour')
		expect(liveText()).not.toContain('ce_read')
	})

	it('正文尾部在消息收尾与中止时完整下发，不丢文本', async () => {
		// 场景一：正文以未拼完的标识前缀收尾，消息结束时尾部应随边界下发
		const ended = await startLiveRun('story-tail-end')
		const first = await ended.streamReady.promise
		beginAssistantText(first.stream, first.model)
		pushAssistantText(
			first.stream,
			first.model,
			'已写入 bible_wri',
			'已写入 bible_wri',
		)
		// 先让该帧投递，「bible_wri」作为未拼完前缀留在尾部
		await ended.nextTextDelta()
		endAssistantText(first.stream, first.model, '已写入 bible_wri')
		await ended.turnDone
		expect(ended.liveText()).toBe('已写入 bible_wri')

		// 场景二：中止时尾部同样冲刷，不丢中止前的最后片段
		const aborted = await startLiveRun('story-tail-abort')
		const second = await aborted.streamReady.promise
		beginAssistantText(second.stream, second.model)
		pushAssistantText(
			second.stream,
			second.model,
			'记录到 bible_wri',
			'记录到 bible_wri',
		)
		await aborted.nextTextDelta()
		const abortRes = await aborted.call('session.abort', {
			workId: FIXED_WORK_ID,
			sessionId: aborted.sessionId,
		})
		expect(abortRes.aborted).toBe(true)
		await aborted.turnDone
		expect(aborted.liveText()).toBe('记录到 bible_wri')
		expect(
			aborted.events.some(
				(envelope) =>
					envelope.event.type === 'session.delta' &&
					envelope.event.payload.status === 'interrupted' &&
					envelope.event.payload.done === true,
			),
		).toBe(true)
	})

	it('退订与替换订阅清空尾部：旧片段不再拼到后续输出前', async () => {
		const { call, liveText, nextTextDelta, sessionId, streamReady, turnDone } =
			await startLiveRun('story-tail-unsub')
		const { stream, model } = await streamReady.promise

		beginAssistantText(stream, model)
		pushAssistantText(stream, model, '调用 sour', '调用 sour')
		await nextTextDelta()

		// 退订清空尾部；重订阅后的「ce_read」不得与旧「sour」拼成 source_read
		await call('session.unsubscribe', { workId: FIXED_WORK_ID, sessionId })
		await call('session.subscribe', { workId: FIXED_WORK_ID, sessionId })
		pushAssistantText(
			stream,
			model,
			'调用 source_read 读取原文。',
			'ce_read 读取原文。',
		)
		await nextTextDelta()

		// 重复订阅替换监听同样清尾部；「write」不得与旧「bible_」拼成 bible_write
		pushAssistantText(
			stream,
			model,
			'调用 source_read 读取原文。 再写 bible_',
			' 再写 bible_',
		)
		await nextTextDelta()
		await call('session.subscribe', { workId: FIXED_WORK_ID, sessionId })
		pushAssistantText(
			stream,
			model,
			'调用 source_read 读取原文。 再写 bible_write 落盘。',
			'write 落盘。',
		)
		endAssistantText(
			stream,
			model,
			'调用 source_read 读取原文。 再写 bible_write 落盘。',
		)
		await turnDone

		expect(liveText()).toContain('ce_read 读取原文。')
		expect(liveText()).toContain('write 落盘。')
		expect(liveText()).not.toContain('source_read')
		expect(liveText()).not.toContain('bible_write')
		// 若旧尾部拼接成功，工具名会被替换成展示名——两者都不应出现
		expect(liveText()).not.toContain('读取章节原文或章节清单')
		expect(liveText()).not.toContain('写入或更新设定集')
	})

	it('释放作品时丢弃已订阅会话的未拼完尾部', async () => {
		const {
			app,
			call,
			firstTurnInactive,
			liveText,
			sessionId,
			streamReady,
			nextTextDelta,
			turnDone,
		} = await startLiveRun('story-tail-evict')
		try {
			const { stream, model } = await streamReady.promise
			beginAssistantText(stream, model)
			pushAssistantText(stream, model, '调用 sour', '调用 sour')
			await nextTextDelta()
			expect(liveText()).toBe('调用 ')

			await app.evictWork(FIXED_WORK_ID)
			await firstTurnInactive
			await call('session.subscribe', { workId: FIXED_WORK_ID, sessionId })
			await call('session.send', {
				workId: FIXED_WORK_ID,
				sessionId,
				text: '重新整理。',
			})
			await turnDone
			expect(liveText()).toBe('调用 收到。')
		} finally {
			await app.shutdown()
		}
	})

	it('展示净化器边界：每个 crew 工具名都有中文展示名，创作正文原样保留', async () => {
		const sourcePath = join(scratchDir, 'story.txt')
		await writeFile(sourcePath, SAMPLE_TXT, 'utf8')
		const res = await bootstrapCrewProject({
			sourcePath,
			folder: join(scratchDir, 'projects'),
			projectDirName: 'story-resolver',
			title: '测试作品',
			workId: FIXED_WORK_ID,
			preset: 'default',
			config: makeReadyCrewConfig(),
		})
		if (!res.ok) throw new Error(res.userMessage)
		project = res.project

		const resolve = createDisplayTextResolver(project, FIXED_WORK_ID, {
			toolNames: ALL_CREW_TOOL_NAMES,
			toolLabel: crewToolDisplayLabel,
		})
		for (const name of ALL_CREW_TOOL_NAMES) {
			const label = crewToolDisplayLabel(name)
			expect(label, `工具 ${name} 缺少中文展示名`).toBeTruthy()
			expect(resolve(`下一步调用 ${name} 处理。`)).toBe(
				`下一步调用 「${label}」 处理。`,
			)
		}

		// 合法多语言创作正文不被误伤：英文单词、未登记路径键原样保留
		const prose = '她轻声说 "see you tomorrow"，转身走向 trav/eler 站台。'
		expect(resolve(prose)).toBe(prose)
	})
})
