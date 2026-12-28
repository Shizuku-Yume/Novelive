import { once } from 'node:events'
import { access, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as nextTick } from 'node:timers/promises'
import type { AgentMessage, StreamFn } from '@earendil-works/pi-agent-core'
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type ImageContent,
	type Model,
	normalizeContext,
	type TextContent,
	type ToolCall,
	type ToolResultMessage,
	type Usage,
} from '@earendil-works/pi-ai'
import { int, obj, str } from '@earendil-works/pi-schema'
import { formatVersion, type Series } from '@novelive/format/model'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
	AgentRuntimeError,
	approvePendingProposal,
	bindQueuedInput,
	CrewStreamBus,
	createEmptyRoleSummaries,
	createProposalTool,
	createRoleContextTransform,
	createWriterScriptFinishTurnHook,
	defineCrewTool,
	type GlobalCrewSummaryEvent,
	LARGE_TEXT_REF_THRESHOLD,
	LiveSessionRegistry,
	loadSessionMessages,
	loadSessionTimeline,
	persistAgentMessage,
	persistUiCard,
	presentCrewToolCall,
	RoleSessionRuntime,
	rejectPendingProposal,
	runCoreAgent,
	runStructuredOutput,
	type SessionDeltaPayload,
	sanitizeCardText,
	setNetworkOnline,
	type UiCard,
} from '../../packages/creator/src/agent-runtime'
import { wrapStreamWithStallGuard } from '../../packages/creator/src/agent-runtime/stall-guard'
import { planRecovery } from '../../packages/creator/src/agent-runtime/text-recovery-plan'
import { createCrewAppRuntime } from '../../packages/creator/src/app'
import { toCrewCommandError } from '../../packages/creator/src/app/command-errors'
import { createProducerVoice } from '../../packages/creator/src/app/services/producer-voice'
import { tell } from '../../packages/creator/src/app/services/story-teller'
import {
	type AnchorKind,
	type CrewRole,
	DomainProject,
} from '../../packages/creator/src/domain'
import { registerPainterCandidate } from '../../packages/creator/src/domain/assets'
import {
	ExecutionStore,
	startModelRequest,
} from '../../packages/creator/src/domain/execution'
import { createReplayFetch } from '../../packages/creator/src/replay'
import { runClassify } from '../../packages/creator/src/style-library/analysis/classify'
import { runDescribe } from '../../packages/creator/src/style-library/analysis/describe'
import { createStyleLibraryStore } from '../../packages/creator/src/style-library/store'
import type { StepContext } from '../../packages/creator/src/style-library/types'
import { formatDescriptionWire } from '../fixtures/cassettes/style-library/fixture'
import { referencePng } from '../fixtures/cassettes/style-library/images'
import {
	scriptedDescription,
	syntheticProvider,
	visionFor,
} from '../fixtures/cassettes/style-library/provider'
import { kernelSse, textSse } from '../fixtures/kernel-sse'

const VOLUME_ID = 'v1'
const WORK_ID = '2c5944d1-f965-4db5-bfd9-ffb3863f041b'
const CHAPTER_ID = 'ch1'

const baseSeries: Series = {
	formatVersion,
	seriesId: 'agent-crew-runtime-series',
	title: 'Agent Crew Runtime Test Series',
	volumeIds: [VOLUME_ID],
}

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
		cost: {
			input: 1,
			output: 2,
			cacheRead: 0.1,
			cacheWrite: 0.2,
		},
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
		cost: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0,
		},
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

function toolExchange(
	name: string,
	args: ToolCall['arguments'],
	text: string,
	details: ToolResultMessage['details'],
	id = 'reused',
): [AssistantMessage, ToolResultMessage] {
	return [
		{
			...makePendingMessage(makeModel(), [
				{ type: 'toolCall', name, arguments: args, id },
			]),
			stopReason: 'toolUse',
		},
		{
			role: 'toolResult',
			toolName: name,
			toolCallId: id,
			isError: false,
			content: [{ type: 'text', text }],
			details,
			timestamp: 1,
		},
	]
}

function overflowRedo(messages: AgentMessage[]) {
	return planRecovery(
		new AgentRuntimeError({
			code: 'context_overflow',
			title: '上下文过长',
			message: '上下文过长',
			suggestion: '缩短',
			retryable: true,
			actions: ['none'],
		}),
		normalizeContext({ messages }),
		makePendingMessage(makeModel()),
		false,
	)
}

function finishedExchange(): AgentMessage[] {
	return [
		{ role: 'user', content: '上一轮要求', timestamp: 0 },
		{
			...makePendingMessage(makeModel(), [
				{ type: 'text', text: '上一轮已完成' },
			]),
			stopReason: 'stop',
		},
	]
}

function emitTextTurn(
	model: Model<'openai-completions'>,
	text: string,
	usage = makeUsage(25, 12),
) {
	const stream = createAssistantMessageEventStream()
	const finalMessage: AssistantMessage = {
		role: 'assistant',
		content: [{ type: 'text', text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage,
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

function emitToolCallTurn(
	model: Model<'openai-completions'>,
	calls: Array<{
		id: string
		name: string
		arguments: Record<string, unknown>
	}>,
	usage = makeUsage(30, 15),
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
		usage,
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

async function createPngBuffer(
	r: number,
	g: number,
	b: number,
): Promise<Buffer> {
	return sharp({
		create: {
			width: 8,
			height: 8,
			channels: 3,
			background: { r, g, b },
		},
	})
		.png()
		.toBuffer()
}

async function collectFileNamesRecursive(dir: string): Promise<string[]> {
	const entries = await readdir(dir, { withFileTypes: true })
	const names: string[] = []
	for (const entry of entries) {
		const fullPath = join(dir, entry.name)
		if (entry.isDirectory()) {
			names.push(...(await collectFileNamesRecursive(fullPath)))
		} else {
			names.push(entry.name)
		}
	}
	return names
}

function getSystemPromptText(
	messages: readonly { role: string; content: unknown }[],
): string {
	const sys = messages.find((m) => m.role === 'system')
	if (!sys) return ''
	if (typeof sys.content === 'string') return sys.content
	if (Array.isArray(sys.content)) {
		return sys.content
			.filter(
				(block): block is { type: string; text: string } =>
					typeof block === 'object' &&
					block !== null &&
					'type' in block &&
					block.type === 'text' &&
					'text' in block &&
					typeof block.text === 'string',
			)
			.map((block) => block.text)
			.join('\n')
	}
	return ''
}

describe('agent-crew runtime layer', () => {
	let scratchDir = ''
	const openProjects: DomainProject[] = []

	async function createProject(name = 'proj'): Promise<{
		project: DomainProject
		root: string
	}> {
		const root = join(scratchDir, name)
		const project = await DomainProject.create(root, baseSeries)
		openProjects.push(project)
		project.store.upsertWork({
			workId: WORK_ID,
			volumeId: VOLUME_ID,
			title: '测试作品',
		})
		return { project, root }
	}

	async function reopenProject(root: string): Promise<DomainProject> {
		const project = await DomainProject.open(root)
		openProjects.push(project)
		return project
	}

	function createSession(
		project: DomainProject,
		role: CrewRole,
		options?: {
			sessionId?: string
			workId?: string
			anchorKind?: AnchorKind
			anchorId?: string
			status?:
				| 'idle'
				| 'running'
				| 'waiting_confirm'
				| 'done'
				| 'interrupted'
				| 'error'
			origin?: 'pipeline' | 'producer' | 'user'
			inputHash?: string | null
			steered?: boolean
		},
	) {
		return project.store.createSession({
			sessionId: options?.sessionId,
			workId: options?.workId ?? WORK_ID,
			role,
			anchorKind: options?.anchorKind ?? 'work',
			anchorId: options?.anchorId ?? WORK_ID,
			title: `${role} 会话`,
			status: options?.status ?? 'idle',
			origin: options?.origin ?? 'user',
			inputHash: options?.inputHash ?? null,
			steered: options?.steered ?? false,
		})
	}

	beforeEach(async () => {
		scratchDir = await mkdtemp(join(tmpdir(), 'novelive-agent-crew-runtime-'))
	})

	afterEach(async () => {
		vi.useRealTimers()
		vi.unstubAllEnvs()
		vi.unstubAllGlobals()
		while (openProjects.length > 0) {
			const proj = openProjects.pop()
			proj?.close()
		}
		if (scratchDir) {
			await rm(scratchDir, { recursive: true, force: true })
		}
	})

	describe('1. stateless core runner + native replay fetch', () => {
		it('records runCoreAgent and runStructuredOutput once without project.db and replays in strict offline mode', async () => {
			const cassetteDir = join(scratchDir, 'cassettes')
			const model = makeModel('replay-model')

			let upstreamCalls = 0
			const upstreamFetch: typeof globalThis.fetch = async (input, init) => {
				upstreamCalls += 1
				const req = new Request(input, init)
				const body = (await req.json()) as {
					tools?: Array<{ function?: { name?: string } }>
				}
				const hasSubmit = body.tools?.some(
					(t) => t.function?.name === 'submit_outline',
				)
				if (hasSubmit) {
					return kernelSse(
						'submit_outline',
						{ title: '第一章：雪夜' },
						{ prompt_tokens: 40, completion_tokens: 15, total_tokens: 55 },
					)
				}
				return textSse('无状态核心运行器响应完成。')
			}

			const recordFetch = createReplayFetch({
				mode: 'record',
				directory: cassetteDir,
				fetch: upstreamFetch,
			})

			const coreRecorded = await runCoreAgent({
				model,
				systemPrompt: '你是测试助手。',
				prompt: '请回复一句话。',
				fetch: recordFetch,
				apiKey: 'offline-key',
			})
			expect(coreRecorded.lastAssistantMessage?.content).toEqual([
				{ type: 'text', text: '无状态核心运行器响应完成。' },
			])
			expect(coreRecorded.usage.totalTokens).toBeGreaterThan(0)

			const schema = obj({
				title: str({ minLength: 1 }),
			})
			const structuredRecorded = await runStructuredOutput({
				model,
				systemPrompt: '你是大纲助手。',
				userMessage: '生成第一章大纲。',
				toolName: 'submit_outline',
				toolDescription: '提交大纲结果',
				outputSchema: schema,
				fetch: recordFetch,
				apiKey: 'offline-key',
			})
			expect(structuredRecorded.status).toBe('ok')
			if (structuredRecorded.status === 'ok') {
				expect(structuredRecorded.value.title).toBe('第一章：雪夜')
				expect(structuredRecorded.usage.input).toBe(40)
				expect(structuredRecorded.usage.output).toBe(15)
			}
			expect(upstreamCalls).toBe(2)

			const throwingFetch: typeof globalThis.fetch = async () => {
				throw new Error('Strict replay must not invoke network fetch')
			}
			const strictFetch = createReplayFetch({
				mode: 'strict',
				directory: cassetteDir,
				fetch: throwingFetch,
			})

			const coreReplayed = await runCoreAgent({
				model,
				systemPrompt: '你是测试助手。',
				prompt: '请回复一句话。',
				fetch: strictFetch,
				apiKey: 'offline-key',
			})
			expect(coreReplayed.lastAssistantMessage?.content).toEqual([
				{ type: 'text', text: '无状态核心运行器响应完成。' },
			])

			const structuredReplayed = await runStructuredOutput({
				model,
				systemPrompt: '你是大纲助手。',
				userMessage: '生成第一章大纲。',
				toolName: 'submit_outline',
				toolDescription: '提交大纲结果',
				outputSchema: schema,
				fetch: strictFetch,
				apiKey: 'offline-key',
			})
			expect(structuredReplayed.status).toBe('ok')
			if (structuredReplayed.status === 'ok') {
				expect(structuredReplayed.value.title).toBe('第一章：雪夜')
			}
			expect(upstreamCalls).toBe(2)
			const files = await collectFileNamesRecursive(scratchDir)
			expect(files).not.toContain('project.db')
		})
	})

	describe('2. structured submit_* output with pi-schema validation', () => {
		it('stops when the model keeps calling a tool that does not exist', async () => {
			let turns = 0
			await expect(
				runStructuredOutput({
					model: makeModel(),
					systemPrompt: '结构化测试',
					userMessage: '提交方案',
					toolName: 'submit_plan',
					toolDescription: '提交方案',
					outputSchema: planSchema,
					streamFn: (m) => {
						turns += 1
						if (turns > 20) throw new Error('never stopped')
						return emitToolCallTurn(m as Model<'openai-completions'>, [
							{ id: 'call_0', name: 'made_up_tool', arguments: { title: 'x' } },
						])
					},
				}),
			).rejects.toMatchObject({ code: 'tool_loop_stall' })
		})

		const planSchema = obj({
			title: str({ minLength: 2 }),
			count: int({ minimum: 1 }),
		})

		it('accepts valid submission and calculates usage accurately', async () => {
			const model = makeModel()
			const streamFn: StreamFn = (m) =>
				emitToolCallTurn(
					m as Model<'openai-completions'>,
					[
						{
							id: 'call_valid_1',
							name: 'submit_plan',
							arguments: { title: '正式方案', count: 3 },
						},
					],
					makeUsage(42, 18),
				)

			const result = await runStructuredOutput({
				model,
				systemPrompt: '结构化测试',
				userMessage: '请提交方案',
				toolName: 'submit_plan',
				toolDescription: '提交方案',
				outputSchema: planSchema,
				streamFn,
			})

			expect(result.status).toBe('ok')
			if (result.status === 'ok') {
				expect(result.value).toEqual({ title: '正式方案', count: 3 })
				expect(result.usage.input).toBe(42)
				expect(result.usage.output).toBe(18)
				expect(result.usage.totalTokens).toBe(60)
			}
		})

		it('returns tool errors on schema failure and validate() failure so model self-corrects', async () => {
			const model = makeModel()
			let turn = 0
			const seenToolErrors: string[] = []

			const streamFn: StreamFn = (m, context) => {
				turn += 1
				for (const msg of context.messages) {
					if (msg.role === 'toolResult' && msg.isError) {
						const txt = msg.content
							.filter((b): b is TextContent => b.type === 'text')
							.map((b) => b.text)
							.join('')
						if (!seenToolErrors.includes(txt)) {
							seenToolErrors.push(txt)
						}
					}
				}
				if (turn === 1) {
					return emitToolCallTurn(m as Model<'openai-completions'>, [
						{
							id: 'call_bad_schema',
							name: 'submit_plan',
							arguments: { title: 'x', count: 0 },
						},
					])
				}
				if (turn === 2) {
					return emitToolCallTurn(m as Model<'openai-completions'>, [
						{
							id: 'call_bad_custom',
							name: 'submit_plan',
							arguments: { title: '待定标题', count: 2 },
						},
					])
				}
				return emitToolCallTurn(m as Model<'openai-completions'>, [
					{
						id: 'call_good',
						name: 'submit_plan',
						arguments: { title: '最终确认方案', count: 2 },
					},
				])
			}

			const result = await runStructuredOutput({
				model,
				systemPrompt: '结构化测试',
				userMessage: '提交有效方案',
				toolName: 'submit_plan',
				toolDescription: '提交方案',
				outputSchema: planSchema,
				validate: (val) =>
					val.title === '待定标题' ? '标题不能是占位词「待定标题」' : null,
				streamFn,
			})

			expect(turn).toBe(3)
			expect(seenToolErrors).toHaveLength(2)
			expect(seenToolErrors[1]).toContain('标题不能是占位词「待定标题」')
			expect(result.status).toBe('ok')
			if (result.status === 'ok') {
				expect(result.value).toEqual({ title: '最终确认方案', count: 2 })
			}
		})

		it('returns policy_blocked when model refuses due to content policy', async () => {
			const model = makeModel()
			const streamFn: StreamFn = (m) =>
				emitTextTurn(
					m as Model<'openai-completions'>,
					'Sorry, I cannot fulfill this request due to content policy and safety guidelines.',
				)

			const result = await runStructuredOutput({
				model,
				systemPrompt: '结构化测试',
				userMessage: '生成内容',
				toolName: 'submit_plan',
				toolDescription: '提交方案',
				outputSchema: planSchema,
				streamFn,
			})

			expect(result.status).toBe('policy_blocked')
			if (result.status === 'policy_blocked') {
				expect(result.reason).toContain('content policy')
			}
		})

		it('triggers one Chinese reminder turn on missing tool call and throws AgentRuntimeError if refused twice', async () => {
			const model = makeModel()
			let turns = 0
			let reminderSeen = false

			const streamFn: StreamFn = (m, context) => {
				turns += 1
				if (turns === 2) {
					reminderSeen = context.messages.some(
						(msg) =>
							msg.role === 'user' &&
							Array.isArray(msg.content) &&
							msg.content.some(
								(b) =>
									b.type === 'text' &&
									b.text.includes('请通过工具 submit_plan 提交最终结构化结果'),
							),
					)
				}
				return emitTextTurn(
					m as Model<'openai-completions'>,
					'我直接用纯文本回答，不调用工具。',
				)
			}

			let caught: unknown
			try {
				await runStructuredOutput({
					model,
					systemPrompt: '结构化测试',
					userMessage: '生成方案',
					toolName: 'submit_plan',
					toolDescription: '提交方案',
					outputSchema: planSchema,
					streamFn,
				})
			} catch (err) {
				caught = err
			}

			expect(turns).toBe(2)
			expect(reminderSeen).toBe(true)
			expect(caught).toBeInstanceOf(AgentRuntimeError)
			const runtimeErr = caught as AgentRuntimeError
			expect(runtimeErr.code).toBe('invalid_state')
			expect(runtimeErr.message).toContain('未通过工具 submit_plan 提交')
		})
	})

	describe('3. stall guard — zero hard turn/tool/budget caps', () => {
		it('completes 12 distinct progress-making tool calls cleanly with 0 stall nudges', async () => {
			const model = makeModel()
			const executedSteps: number[] = []
			const stepSchema = obj({ step: int({ minimum: 1 }) })
			const stepTool = {
				name: 'advance_step',
				label: '推进步骤',
				description: '推进单个步骤',
				parameters: stepSchema,
				execute: async (_id: string, params: { step: number }) => {
					executedSteps.push(params.step)
					return {
						content: [
							{ type: 'text' as const, text: `步骤 ${params.step} 完成` },
						],
						details: { step: params.step },
					}
				},
			}

			let turn = 0
			const streamFn: StreamFn = (m) => {
				turn += 1
				if (turn <= 12) {
					return emitToolCallTurn(m as Model<'openai-completions'>, [
						{
							id: `call_step_${turn}`,
							name: 'advance_step',
							arguments: { step: turn },
						},
					])
				}
				return emitTextTurn(
					m as Model<'openai-completions'>,
					'12 个步骤全部顺利完成。',
				)
			}

			const result = await runCoreAgent({
				model,
				systemPrompt: '执行多步工具调用。',
				prompt: '开始执行。',
				tools: [stepTool],
				streamFn,
			})

			expect(turn).toBe(13)
			expect(executedSteps).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
			expect(result.stallNudges).toBe(0)
			expect(result.lastAssistantMessage?.content).toEqual([
				{ type: 'text', text: '12 个步骤全部顺利完成。' },
			])
		})
	})

	describe('4. stall guard — tool-call doom-loop detection', () => {
		it('injects 1 steer nudge after 3 repeated equivalent calls and recovers if model changes approach', async () => {
			const model = makeModel()
			const inspectSchema = obj({ path: str(), mode: str() })
			const inspectTool = {
				name: 'inspect_file',
				label: '检查文件',
				description: '检查指定文件',
				parameters: inspectSchema,
				execute: async (_id: string, params: { path: string }) => ({
					content: [
						{
							type: 'text' as const,
							text:
								params.path === 'a.txt' ? '内容未变化' : '已读取新文件 b.txt',
						},
					],
					details: undefined,
				}),
			}

			let turn = 0
			let sawNudgeInContext = false
			const nudgeReasons: string[] = []

			const streamFn: StreamFn = (m, context) => {
				turn += 1
				if (turn <= 3) {
					const args =
						turn === 2
							? { mode: 'full', path: 'a.txt' }
							: { path: 'a.txt', mode: 'full' }
					return emitToolCallTurn(m as Model<'openai-completions'>, [
						{ id: `call_dup_${turn}`, name: 'inspect_file', arguments: args },
					])
				}
				if (turn === 4) {
					sawNudgeInContext = context.messages.some(
						(msg) =>
							msg.role === 'user' &&
							Array.isArray(msg.content) &&
							msg.content.some(
								(b) =>
									b.type === 'text' && b.text.includes('请不要再重复相同调用'),
							),
					)
					return emitToolCallTurn(m as Model<'openai-completions'>, [
						{
							id: 'call_recovered',
							name: 'inspect_file',
							arguments: { path: 'b.txt', mode: 'full' },
						},
					])
				}
				return emitTextTurn(
					m as Model<'openai-completions'>,
					'已切换目标并完成。',
				)
			}

			const result = await runCoreAgent({
				model,
				systemPrompt: '测试工具循环恢复。',
				prompt: '开始。',
				tools: [inspectTool],
				streamFn,
				onStallNudge: (reason) => nudgeReasons.push(reason),
			})

			expect(turn).toBe(5)
			expect(sawNudgeInContext).toBe(true)
			expect(result.stallNudges).toBe(1)
			expect(nudgeReasons).toEqual(['repeated_tool_call'])
		})

		it('aborts with tool_loop_stall when model repeats equivalent call after nudge', async () => {
			const model = makeModel()
			const inspectSchema = obj({ path: str() })
			const inspectTool = {
				name: 'inspect_file',
				label: '检查文件',
				description: '检查文件',
				parameters: inspectSchema,
				execute: async () => ({
					content: [{ type: 'text' as const, text: '一成不变的结果' }],
					details: undefined,
				}),
			}

			let turn = 0
			const streamFn: StreamFn = (m) => {
				turn += 1
				return emitToolCallTurn(m as Model<'openai-completions'>, [
					{
						id: `call_stuck_${turn}`,
						name: 'inspect_file',
						arguments: { path: 'same.txt' },
					},
				])
			}

			let caught: unknown
			try {
				await runCoreAgent({
					model,
					systemPrompt: '测试工具死循环中止。',
					prompt: '开始。',
					tools: [inspectTool],
					streamFn,
				})
			} catch (err) {
				caught = err
			}

			expect(turn).toBe(4)
			expect(caught).toBeInstanceOf(AgentRuntimeError)
			const err = caught as AgentRuntimeError
			expect(err.code).toBe('tool_loop_stall')
			// 面向创作者的中止文案不再透出原始工具名（未注册 crew 工具退回通用表述）。
			expect(err.message).toContain('仍持续重复调用同一工具')
			expect(err.message).not.toContain('inspect_file')
			expect(err.structured.details?.toolName).toBe('inspect_file')
			expect(err.structured.actions).toContain('retry')
			expect(err.structured.actions).toContain('switch_model')
		})

		it('aborts with tool_loop_stall when tool keeps returning identical error after nudge', async () => {
			const model = makeModel()
			const failSchema = obj({ target: str() })
			const failTool = {
				name: 'write_draft',
				label: '写入草稿',
				description: '写入草稿',
				parameters: failSchema,
				execute: async () => ({
					content: [{ type: 'text' as const, text: 'ENOENT: 目标目录不存在' }],
					details: undefined,
					isError: true,
				}),
			}

			let turn = 0
			const streamFn: StreamFn = (m) => {
				turn += 1
				return emitToolCallTurn(m as Model<'openai-completions'>, [
					{
						id: `call_err_${turn}`,
						name: 'write_draft',
						arguments: { target: `file_${turn}.nvs` },
					},
				])
			}

			let caught: unknown
			try {
				await runCoreAgent({
					model,
					systemPrompt: '测试重复报错中止。',
					prompt: '开始。',
					tools: [failTool],
					streamFn,
				})
			} catch (err) {
				caught = err
			}

			expect(turn).toBe(4)
			expect(caught).toBeInstanceOf(AgentRuntimeError)
			const err = caught as AgentRuntimeError
			expect(err.code).toBe('tool_loop_stall')
			expect(err.structured.actions).toEqual(['retry', 'switch_model'])
		})

		it('triggers 1 nudge for same-turn batch of repeated tool calls and lets model recover on next turn', async () => {
			const model = makeModel()
			const inspectSchema = obj({ path: str() })
			const inspectTool = {
				name: 'inspect_file',
				label: '检查文件',
				description: '检查文件',
				parameters: inspectSchema,
				execute: async (_id: string, params: { path: string }) => ({
					content: [
						{
							type: 'text' as const,
							text: params.path === 'same.txt' ? '未变化' : '已读取新文件',
						},
					],
					details: undefined,
				}),
			}

			let turn = 0
			let sawNudgeInContext = false
			const nudgeReasons: string[] = []

			const streamFn: StreamFn = (m, context) => {
				turn += 1
				if (turn === 1) {
					return emitToolCallTurn(m as Model<'openai-completions'>, [
						{
							id: 'batch_1',
							name: 'inspect_file',
							arguments: { path: 'same.txt' },
						},
						{
							id: 'batch_2',
							name: 'inspect_file',
							arguments: { path: 'same.txt' },
						},
						{
							id: 'batch_3',
							name: 'inspect_file',
							arguments: { path: 'same.txt' },
						},
						{
							id: 'batch_4',
							name: 'inspect_file',
							arguments: { path: 'same.txt' },
						},
					])
				}
				if (turn === 2) {
					sawNudgeInContext = context.messages.some(
						(msg) =>
							msg.role === 'user' &&
							Array.isArray(msg.content) &&
							msg.content.some(
								(b) =>
									b.type === 'text' && b.text.includes('请不要再重复相同调用'),
							),
					)
					return emitToolCallTurn(m as Model<'openai-completions'>, [
						{
							id: 'recover_1',
							name: 'inspect_file',
							arguments: { path: 'other.txt' },
						},
					])
				}
				return emitTextTurn(
					m as Model<'openai-completions'>,
					'已在下一轮收到提示并完成恢复。',
				)
			}

			const result = await runCoreAgent({
				model,
				systemPrompt: '测试同轮多调用提示。',
				prompt: '开始。',
				tools: [inspectTool],
				streamFn,
				onStallNudge: (reason) => nudgeReasons.push(reason),
			})

			expect(turn).toBe(3)
			expect(sawNudgeInContext).toBe(true)
			expect(result.stallNudges).toBe(1)
			expect(nudgeReasons).toEqual(['repeated_tool_call'])
		})
	})

	it('records story and proactive bulletin dispatches independently of the producer role', async () => {
		const { project } = await createProject('usage-origins')
		const target = { model: makeModel(), apiKey: 'fixture' }
		const fetch = async () => {
			const response = textSse('这一步完成了。')
			return new Response(
				(await response.text()).replace(
					'"total_tokens":27',
					'"total_tokens":27,"prompt_tokens_details":{"cache_write_tokens":9}',
				),
				{ headers: response.headers },
			)
		}
		await tell({
			project,
			workId: WORK_ID,
			target,
			fetch,
			systemPrompt: '讲故事',
			messages: [{ role: 'user', content: '继续' }],
			onLine: vi.fn(),
			signal: new AbortController().signal,
		})
		const voice = createProducerVoice({
			resolveModel: async () => target,
			fetch,
		})
		try {
			voice.handle(new RoleSessionRuntime({ project }), {
				type: 'work_completed',
				workId: WORK_ID,
				needsAttention: false,
			})
			await expect
				.poll(() =>
					project.database
						.prepare(
							'SELECT origin, role, input_tokens, cache_write_tokens FROM usage WHERE settled = 1 AND elapsed_ms IS NOT NULL ORDER BY rowid',
						)
						.all(),
				)
				.toEqual([
					{
						origin: 'story',
						role: 'producer',
						input_tokens: 11,
						cache_write_tokens: 9,
					},
					{
						origin: 'bulletin',
						role: 'producer',
						input_tokens: 11,
						cache_write_tokens: 9,
					},
				])
		} finally {
			await voice.clear()
		}
	})

	describe('text request continuation', () => {
		function attempts(project: DomainProject, id: string) {
			return project.database
				.prepare(
					'SELECT r.request_key, r.state, r.retry_approved_at, r.provider_ref, u.settled FROM model_request r LEFT JOIN usage u USING(request_key) WHERE r.target_id=? ORDER BY r.rowid',
				)
				.all(id)
		}

		it.each([
			[undefined, 0, 0, 0, 0, null],
			[{ total_tokens: 0 }, 1, 0, 0, 0, 0],
			[
				{
					input_tokens: 12,
					output_tokens: 2,
					input_tokens_details: { cached_tokens: 5, cache_write_tokens: 4 },
				},
				1,
				3,
				2,
				5,
				4,
			],
		] as const)(
			'preserves usage on failed Responses events: %j',
			async (usage, settled, input, output, cached, written) => {
				const { project } = await createProject('responses-failed-usage')
				const { sessionId } = createSession(project, 'archivist')
				const frame = {
					type: 'response.failed',
					response: {
						status: 'failed',
						error: { code: 'invalid_api_key', message: 'Invalid API key' },
						usage,
					},
				}
				await expect(
					new RoleSessionRuntime({ project }).runSession({
						sessionId,
						model: { ...makeModel(), api: 'openai-responses' },
						apiKey: 'fixture',
						systemPrompt: '资料员',
						tools: [],
						prompt: '核读',
						fetch: async () =>
							new Response(`data: ${JSON.stringify(frame)}\n\n`, {
								headers: { 'content-type': 'text/event-stream' },
							}),
					}),
				).rejects.toMatchObject({ code: 'auth_failed' })
				expect(
					project.database
						.prepare(
							'SELECT settled, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens FROM usage WHERE session_id=?',
						)
						.all(sessionId),
				).toEqual([
					{
						settled,
						input_tokens: input,
						output_tokens: output,
						cache_read_tokens: cached,
						cache_write_tokens: written,
					},
				])
			},
		)

		it.each(['text', 'tool'] as const)(
			'resumes a partial %s stream and an empty reply without rerunning a completed tool',
			async (partial) => {
				const { project } = await createProject('text-continuation')
				const session = createSession(project, 'archivist')
				const streamBus = new CrewStreamBus({ deltaIntervalMs: 0 })
				const frames: SessionDeltaPayload[] = []
				streamBus.subscribeSession(session.sessionId, (delta) =>
					frames.push(delta),
				)
				const runtime = new RoleSessionRuntime({ project, streamBus })
				const execute = vi.fn(async () => ({
					content: [{ type: 'text' as const, text: '读取成果' }],
					details: {},
				}))
				const tool = defineCrewTool({
					name: 'read_record',
					label: '读取记录',
					description: '读取记录',
					parameters: obj({}),
					present: () => ({
						kind: 'tool_result',
						status: 'success',
						title: '读取记录',
						summary: '读取成果',
					}),
					execute,
				})
				const keys: string[] = []
				const countToolResults: number[] = []
				const fetch: typeof globalThis.fetch = async (_input, init) => {
					keys.push(new Headers(init?.headers).get('idempotency-key') ?? '')
					const body = JSON.parse(String(init?.body)) as {
						messages: { role: string }[]
					}
					countToolResults.push(
						body.messages.filter((m) => m.role === 'tool').length,
					)
					if (keys.length === 1) return kernelSse(tool.name, {})
					if (keys.length === 2) {
						const delta =
							partial === 'text'
								? { content: '残缺内容' }
								: {
										tool_calls: [
											{
												index: 0,
												id: 'incomplete',
												type: 'function',
												function: { name: tool.name, arguments: '{"arg":' },
											},
										],
									}
						const frame = new TextEncoder().encode(
							`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`,
						)
						return new Response(
							new ReadableStream({
								start(controller) {
									controller.enqueue(frame)
									setTimeout(
										() => controller.error(new Error('fixture response lost')),
										25,
									)
								},
							}),
							{
								headers: {
									'content-type': 'text/event-stream',
									'x-request-id': 'req_cut',
								},
							},
						)
					}
					if (keys.length === 3) return textSse('')
					return textSse('唯一完整回答')
				}
				const result = await runtime.runSession({
					sessionId: session.sessionId,
					model: makeModel('continuation-test'),
					apiKey: 'fixture',
					systemPrompt: '你是资料员。',
					tools: [tool],
					prompt: '核对已有资料。',
					fetch,
				})
				streamBus.flushNow()
				expect(execute).toHaveBeenCalledTimes(1)
				expect(countToolResults).toEqual([0, 1, 1, 1])
				expect(new Set(keys).size).toBe(4)
				expect(keys.every(Boolean)).toBe(true)
				expect(result.lastAssistantMessage?.content).toEqual([
					{ type: 'text', text: '唯一完整回答' },
				])
				expect(
					frames.flatMap(({ recovery }) => (recovery ? [recovery.state] : [])),
				).toEqual(['retrying', 'retrying', 'recovered'])
				expect(
					frames.find(({ recovery }) => recovery?.state === 'retrying')
						?.recovery?.code,
				).toBe('invalid_output')
				expect(attempts(project, session.sessionId)).toEqual([
					expect.objectContaining({ state: 'delivered', settled: 1 }),
					expect.objectContaining({
						state: 'unknown',
						retry_approved_at: expect.any(Number),
						provider_ref: 'req_cut',
						settled: 0,
					}),
					expect.objectContaining({
						state: 'unknown',
						retry_approved_at: expect.any(Number),
						settled: 1,
					}),
					expect.objectContaining({ state: 'delivered', settled: 1 }),
				])
			},
		)

		it.each([503, 429, 401, 403])(
			'settles HTTP %s according to actual replay eligibility',
			async (status) => {
				const { project } = await createProject('text-exhausted')
				const session = createSession(project, 'archivist')
				const runtime = new RoleSessionRuntime({ project })
				const fetch = vi.fn<typeof globalThis.fetch>(
					async () =>
						new Response(
							JSON.stringify({
								error: {
									message:
										status === 503
											? 'Service unavailable'
											: status === 429
												? 'Quota exceeded'
												: 'Unauthorized',
								},
							}),
							{
								status,
								headers: {
									'content-type': 'application/json',
									...(status === 429 ? { 'retry-after': '1' } : {}),
								},
							},
						),
				)
				const count = status === 401 || status === 403 ? 1 : 3
				await expect(
					runtime.runSession({
						sessionId: session.sessionId,
						model: makeModel(),
						apiKey: 'fixture',
						systemPrompt: '资料员。',
						tools: [],
						prompt: '核读。',
						fetch,
					}),
				).rejects.toMatchObject({
					code:
						status === 503
							? 'service_unavailable'
							: status === 429
								? 'rate_limited'
								: 'auth_failed',
					structured: {
						diagnostic: { attempts: count, phase: 'first' },
						...(status === 403
							? { message: '当前账号无权访问所选模型或接口。' }
							: {}),
						...(status === 401
							? { message: expect.stringContaining('API 密钥无效') }
							: {}),
					},
				})
				expect(fetch).toHaveBeenCalledTimes(count)
				expect(attempts(project, session.sessionId)).toEqual(
					Array.from({ length: count }, () =>
						expect.objectContaining({
							state: status === 503 ? 'unknown' : 'rejected',
							retry_approved_at: count === 1 ? null : expect.any(Number),
							settled: 0,
						}),
					),
				)
			},
		)

		it.each([
			{
				name: '回复途中被对方掐断',
				fail: () =>
					new Response(
						new ReadableStream({
							start: (stream) => stream.error(new TypeError('terminated')),
						}),
						{ headers: { 'content-type': 'text/event-stream' } },
					),
				code: 'network_error',
				message: /连接就断了/u,
			},
			{
				name: '没见过的错误',
				fail: () =>
					new Response(
						`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'odd_reason sk-abc123' }] })}\n\ndata: [DONE]\n\n`,
						{ headers: { 'content-type': 'text/event-stream' } },
					),
				code: 'unknown',
				message: /原话：(?!.*abc123).*odd reason/u,
			},
		])(
			'$name时自动重来，一直不行就写明原因',
			async ({ fail, code, message }) => {
				const { project } = await createProject('text-cut')
				const runtime = new RoleSessionRuntime({ project })
				const run = (fetch: typeof globalThis.fetch) =>
					runtime.runSession({
						sessionId: createSession(project, 'archivist').sessionId,
						model: makeModel(),
						apiKey: 'fixture',
						systemPrompt: '资料员。',
						tools: [],
						prompt: '核读。',
						fetch,
					})
				let sent = 0
				await run(async () => (sent++ ? textSse('读完了。') : fail()))
				expect(sent).toBe(2)
				await expect(run(async () => fail())).rejects.toMatchObject({
					code,
					structured: { message: expect.stringMatching(message) },
				})
			},
		)

		it('reports a long quota wait at once and lets another model on the same connection run', async () => {
			const { project } = await createProject('text-quota')
			const session = createSession(project, 'archivist')
			const runtime = new RoleSessionRuntime({ project })
			const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
				const body = (await new Request(input, init).json()) as {
					model: string
				}
				return body.model === 'spent'
					? Response.json(
							{ error: { code: 'usage_limit_reached' } },
							{ status: 429, headers: { 'retry-after': '10087' } },
						)
					: textSse('读完了。')
			})
			const run = (id: string) =>
				runtime.runSession({
					sessionId: session.sessionId,
					model: makeModel(id),
					apiKey: 'fixture',
					systemPrompt: '资料员。',
					tools: [],
					prompt: '核读。',
					fetch,
				})
			await expect(run('spent')).rejects.toMatchObject({
				code: 'rate_limited',
				structured: {
					title: '这个模型的额度用完了',
					message: expect.stringMatching(/等到 .*\d{2}:\d{2} 再用/u),
					actions: ['retry', 'switch_model'],
				},
			})
			await run('other')
			await expect(run('spent')).rejects.toMatchObject({ code: 'rate_limited' })
			expect(fetch).toHaveBeenCalledTimes(3)
		})

		it.each([
			{ reason: 'content_filter', state: 'rejected', code: 'content_policy' },
			{ reason: 'refusal', state: 'rejected', code: 'content_policy' },
			{
				reason: 'insufficient_quota',
				state: 'rejected',
				code: 'insufficient_balance',
				envelope: true,
			},
			{
				reason: 'unsupported_parameter',
				state: 'rejected',
				code: 'model_unsupported',
				envelope: true,
			},
		])(
			'settles HTTP 200 $reason without replay',
			async ({ reason, state, code, envelope }) => {
				const { project } = await createProject('text-nonreplayable')
				const session = createSession(project, 'archivist')
				const runtime = new RoleSessionRuntime({ project })
				const body = envelope
					? {
							error: {
								code: reason,
								param: 'temperature',
								message: 'fixture-private-value',
							},
						}
					: {
							choices: [
								{
									index: 0,
									delta:
										reason === 'refusal'
											? { refusal: 'fixture-private-value' }
											: {},
									finish_reason: reason === 'refusal' ? 'stop' : reason,
								},
							],
						}
				const fetch = vi.fn<typeof globalThis.fetch>(
					async () =>
						new Response(`data: ${JSON.stringify(body)}\n\ndata: [DONE]\n\n`, {
							headers: {
								'content-type': 'text/event-stream',
								'x-request-id': 'req_refusal',
							},
						}),
				)
				await expect(
					runtime.runSession({
						sessionId: session.sessionId,
						model: makeModel(),
						apiKey: 'fixture',
						systemPrompt: '资料员。',
						tools: [],
						prompt: '核读。',
						fetch,
					}),
				).rejects.toMatchObject({
					code,
					structured: {
						diagnostic: { attempts: 1 },
						...(reason === 'unsupported_parameter'
							? {
									message: '所选模型不支持请求参数 temperature。',
									details: { parameter: 'temperature' },
								}
							: {}),
					},
				})
				expect(fetch).toHaveBeenCalledTimes(1)
				expect(attempts(project, session.sessionId)[0]).toMatchObject({
					state,
					provider_ref: 'req_refusal',
					retry_approved_at: null,
				})
			},
		)

		it('思考到一半断开、原因又认不出来时，自动重新请求', async () => {
			const { project } = await createProject('text-cut-while-thinking')
			const session = createSession(project, 'archivist')
			const runtime = new RoleSessionRuntime({ project })
			const cut = [
				{ index: 0, delta: { reasoning_content: '先看看' } },
				{ index: 0, delta: {}, finish_reason: 'unrecognized_reason' },
			].map((choice) => `data: ${JSON.stringify({ choices: [choice] })}\n\n`)
			const fetch = vi
				.fn<typeof globalThis.fetch>()
				.mockImplementationOnce(
					async () =>
						new Response(cut.join(''), {
							headers: { 'content-type': 'text/event-stream' },
						}),
				)
				.mockImplementationOnce(async () => textSse('完整结果。'))
			await runtime.runSession({
				sessionId: session.sessionId,
				model: makeModel(),
				apiKey: 'fixture',
				systemPrompt: '资料员。',
				tools: [],
				prompt: '核读。',
				fetch,
			})
			expect(fetch).toHaveBeenCalledTimes(2)
		})

		it('corrects an explicitly malformed result instead of resending identical input', async () => {
			const { project } = await createProject('text-format-correction')
			const session = createSession(project, 'archivist')
			const runtime = new RoleSessionRuntime({ project })
			const fetch = vi
				.fn<typeof globalThis.fetch>()
				.mockImplementationOnce(
					async () =>
						new Response(
							(await textSse('暂态').text()).replace(
								'"finish_reason":"stop"',
								'"finish_reason":"invalid_output"',
							),
							{ headers: { 'content-type': 'text/event-stream' } },
						),
				)
				.mockImplementationOnce(async () => textSse('完整结果。'))
			await runtime.runSession({
				sessionId: session.sessionId,
				model: makeModel(),
				apiKey: 'fixture',
				systemPrompt: '资料员。',
				tools: [],
				prompt: '核读。',
				fetch,
			})
			expect(fetch).toHaveBeenCalledTimes(2)
			expect(String(fetch.mock.calls[1][1]?.body)).toContain(
				'上次输出未通过格式校验',
			)
		})

		it('retains the complete text unit and requests only the missing continuation', async () => {
			const { project } = await createProject('text-unit-continuation')
			const session = createSession(project, 'archivist')
			const runtime = new RoleSessionRuntime({ project })
			const fetch = vi
				.fn<typeof globalThis.fetch>()
				.mockImplementationOnce(
					async () =>
						new Response(
							(await textSse('完整一段。\n\n未结束').text()).replace(
								'"finish_reason":"stop"',
								'"finish_reason":"length"',
							),
							{ headers: { 'content-type': 'text/event-stream' } },
						),
				)
				.mockImplementationOnce(async () => textSse('补交下一段。'))
			const result = await runtime.runSession({
				sessionId: session.sessionId,
				model: makeModel(),
				apiKey: 'fixture',
				systemPrompt: '资料员。',
				tools: [],
				prompt: '核读。',
				fetch,
			})
			expect(fetch).toHaveBeenCalledTimes(2)
			expect(String(fetch.mock.calls[1][1]?.body)).toContain('完整一段。')
			expect(String(fetch.mock.calls[1][1]?.body)).not.toContain('未结束')
			expect(result.lastAssistantMessage?.content).toEqual([
				{ type: 'text', text: '完整一段。\n\n补交下一段。' },
			])
		})

		it('waits for the online event and sends nothing after stopping that wait', async () => {
			const { project } = await createProject('text-offline')
			const session = createSession(project, 'archivist')
			const streamBus = new CrewStreamBus()
			const waiting = Promise.withResolvers<void>()
			streamBus.subscribeSession(session.sessionId, ({ recovery }) => {
				if (recovery?.state === 'retrying') waiting.resolve()
			})
			const runtime = new RoleSessionRuntime({ project, streamBus })
			const controller = new AbortController()
			const fetch = vi.fn<typeof globalThis.fetch>(async () => {
				throw Object.assign(new TypeError('fetch failed'), {
					code: 'ENETUNREACH',
				})
			})
			setNetworkOnline(false)
			try {
				const result = expect(
					runtime.runSession({
						sessionId: session.sessionId,
						model: makeModel(),
						apiKey: 'fixture',
						systemPrompt: '资料员。',
						tools: [],
						prompt: '核读。',
						fetch,
						signal: controller.signal,
					}),
				).rejects.toMatchObject({ code: 'aborted' })
				await waiting.promise
				controller.abort()
				await result
				setNetworkOnline(true)
				expect(fetch).toHaveBeenCalledTimes(1)
				expect(attempts(project, session.sessionId)[0]).toMatchObject({
					state: 'unknown',
					retry_approved_at: expect.any(Number),
					settled: 0,
				})
			} finally {
				setNetworkOnline(true)
			}
		})
	})

	describe('5. stall guard — model output stall detection', () => {
		it('aborts with model_stream_idle when stream hangs mid-stream', async () => {
			const model = makeModel()
			const hangingStreamFn: StreamFn = (m, _ctx, opts) => {
				const typedModel = m as Model<'openai-completions'>
				const stream = createAssistantMessageEventStream()
				queueMicrotask(() => {
					stream.push({
						type: 'start',
						partial: makePendingMessage(typedModel),
					})
					stream.push({
						type: 'text_start',
						contentIndex: 0,
						partial: makePendingMessage(typedModel, [
							{ type: 'text', text: '' },
						]),
					})
				})
				opts?.signal?.addEventListener(
					'abort',
					() => {
						stream.end()
					},
					{ once: true },
				)
				return stream
			}

			let caught: unknown
			try {
				await runCoreAgent({
					model,
					systemPrompt: '测试流式超时。',
					prompt: '开始。',
					streamFn: hangingStreamFn,
					stallGuard: { streamIdleTimeoutMs: 40 },
				})
			} catch (err) {
				caught = err
			}

			expect(caught).toBeInstanceOf(AgentRuntimeError)
			const err = caught as AgentRuntimeError
			expect(err.code).toBe('model_stream_idle')
			expect(err.structured.actions).toEqual(['retry', 'switch_model'])
		})

		describe('5-minute stream idle window', () => {
			beforeEach(() => vi.useFakeTimers())
			afterEach(() => vi.useRealTimers())

			function guardedStream(signal?: AbortSignal) {
				const model = makeModel()
				const upstream = createAssistantMessageEventStream()
				const partial = makePendingMessage(model)
				const onStall = vi.fn()
				const streamFn = vi.fn<StreamFn>(() => upstream)
				const output = wrapStreamWithStallGuard(streamFn, { onStall })(
					model,
					normalizeContext({ messages: [] }),
					{ signal },
				)
				upstream.push({ type: 'start', partial })
				return { upstream, partial, output, onStall, streamFn }
			}

			it.each([
				['first', '首个有效输出'],
				['thinking', '新的思考进展'],
				['text', '新的正文'],
				['tool', '新的工具参数'],
			] as const)(
				'reports the %s phase without counting empty deltas',
				async (phase, label) => {
					const { upstream, partial, output, onStall, streamFn } =
						guardedStream()
					partial.responseId = 'reply-1'
					if (phase !== 'first') {
						const block = phase === 'tool' ? 'toolcall' : phase
						upstream.push({ type: `${block}_start`, contentIndex: 0, partial })
						upstream.push({
							type: `${block}_delta`,
							contentIndex: 0,
							partial,
							delta: '片段',
						})
					}
					await vi.advanceTimersByTimeAsync(299_999)
					expect(onStall).not.toHaveBeenCalled()
					for (const type of [
						'text_delta',
						'thinking_delta',
						'toolcall_delta',
					] as const)
						upstream.push({ type, contentIndex: 0, delta: '', partial })
					await vi.advanceTimersByTimeAsync(1)
					expect(onStall).toHaveBeenCalledExactlyOnceWith(
						expect.objectContaining({
							code: 'model_stream_idle',
							structured: expect.objectContaining({
								details: { phase, idleTimeoutMs: 300_000 },
							}),
						}),
					)
					const event = await (await output).result()
					expect(event).toMatchObject({
						stopReason: 'error',
						responseId: 'reply-1',
					})
					expect(toCrewCommandError(onStall.mock.calls[0][0])).toEqual({
						code: 'model_stream_idle',
						message: `连续5分钟未收到${label}，已中止本次请求。`,
					})
					expect(streamFn).toHaveBeenCalledTimes(1)
				},
			)

			it('permits a live stream beyond five minutes and counts actual block transitions', async () => {
				const { upstream, partial, output, onStall, streamFn } = guardedStream()
				await vi.advanceTimersByTimeAsync(100_000)
				for (const [index, block] of (
					['thinking', 'text', 'toolcall'] as const
				).entries()) {
					upstream.push({
						type: `${block}_start`,
						contentIndex: index,
						partial,
					})
					await vi.advanceTimersByTimeAsync(240_000)
					upstream.push({
						type: `${block}_delta`,
						contentIndex: index,
						delta: '进展',
						partial,
					})
					await vi.advanceTimersByTimeAsync(240_000)
				}
				upstream.push({
					type: 'done',
					reason: 'toolUse',
					message: {
						...partial,
						stopReason: 'toolUse',
						content: [
							{ type: 'text', text: '完成' },
							{
								type: 'toolCall',
								id: 'test-call',
								name: 'test_tool',
								arguments: {},
							},
						],
					},
				})
				expect(await (await output).result()).toMatchObject({
					stopReason: 'toolUse',
				})
				expect(onStall).not.toHaveBeenCalled()
				expect(streamFn).toHaveBeenCalledTimes(1)
			})

			it('keeps user cancellation distinct from idle even while waiting for the provider', async () => {
				const controller = new AbortController()
				const { upstream, output, onStall, streamFn } = guardedStream(
					controller.signal,
				)
				await vi.advanceTimersByTimeAsync(299_999)
				controller.abort()
				const result = await (await output).result()
				expect(result.stopReason).toBe('aborted')
				expect(streamFn.mock.calls[0][2]?.signal?.aborted).toBe(true)
				await vi.advanceTimersByTimeAsync(1)
				expect(onStall).not.toHaveBeenCalled()
				upstream.end()
			})
		})

		it('aborts with model_repetition_stall when stream outputs a repeated phrase 6+ times', async () => {
			const model = makeModel()
			const unit = '这一段话正在无限循环重复输出中'
			expect(unit.length).toBe(15)

			const repeatingStreamFn: StreamFn = (m) => {
				const typedModel = m as Model<'openai-completions'>
				const stream = createAssistantMessageEventStream()
				queueMicrotask(() => {
					stream.push({
						type: 'start',
						partial: makePendingMessage(typedModel),
					})
					stream.push({
						type: 'text_start',
						contentIndex: 0,
						partial: makePendingMessage(typedModel, [
							{ type: 'text', text: '' },
						]),
					})
					let acc = ''
					for (let i = 0; i < 6; i += 1) {
						acc += unit
						stream.push({
							type: 'text_delta',
							contentIndex: 0,
							delta: unit,
							partial: makePendingMessage(typedModel, [
								{ type: 'text', text: acc },
							]),
						})
					}
					stream.push({
						type: 'done',
						reason: 'stop',
						message: {
							role: 'assistant',
							content: [{ type: 'text', text: acc }],
							api: typedModel.api,
							provider: typedModel.provider,
							model: typedModel.id,
							usage: makeUsage(),
							stopReason: 'stop',
							timestamp: Date.now(),
						},
					})
				})
				return stream
			}

			let caught: unknown
			try {
				await runCoreAgent({
					model,
					systemPrompt: '测试文本重复检测。',
					prompt: '开始。',
					streamFn: repeatingStreamFn,
				})
			} catch (err) {
				caught = err
			}

			expect(caught).toBeInstanceOf(AgentRuntimeError)
			const err = caught as AgentRuntimeError
			expect(err.code).toBe('model_repetition_stall')
			expect(err.structured.actions).toEqual(['retry', 'switch_model'])
		})
	})

	describe('6. project-bound RoleSessionRuntime + LiveSessionRegistry', () => {
		it('independent reads finish out of order, while reads after a draw observe its new candidate', async () => {
			const { project } = await createProject('tool-order')
			const { sessionId } = createSession(project, 'producer')
			const runtime = new RoleSessionRuntime({ project })
			const model = makeModel()
			const readSecond = Promise.withResolvers<void>()
			const painted = new Set<string>()
			const completed: string[] = []
			const tool = (name: string) =>
				defineCrewTool({
					name,
					label: name,
					description: name,
					parameters: obj({ assetId: str() }),
					executionMode: 'parallel',
					prepareArguments:
						name === 'art_paint' ? () => ({ assetId: 'actual' }) : undefined,
					async execute(id, { assetId }) {
						if (id === 'first') await readSecond.promise
						if (id === 'second') readSecond.resolve()
						if (name === 'art_paint') {
							await nextTick()
							painted.add(assetId)
						}
						completed.push(id)
						return {
							content: [
								{ type: 'text', text: painted.has(assetId) ? '已交付' : '空' },
							],
							details: { assetId },
						}
					},
					present: () => ({
						kind: 'tool_result',
						status: 'success',
						title: '素材',
						summary: '读取完成',
					}),
				})
			const call = (id: string, name = 'assets_read', assetId = 'actual') => ({
				id,
				name,
				arguments: { assetId },
			})
			let step = 0
			const result = await runtime.runSession({
				sessionId,
				model,
				systemPrompt: '核对',
				prompt: '先查、再画、再核对。',
				tools: [tool('assets_read'), tool('art_paint')],
				streamFn: () => {
					switch (++step) {
						case 1:
							return emitToolCallTurn(model, [call('first'), call('second')])
						case 2:
							return emitToolCallTurn(model, [
								call('draw', 'art_paint', 'alias'),
								call('check'),
							])
						default:
							return emitTextTurn(model, '完成')
					}
				},
			})
			expect(completed).toEqual(['second', 'first', 'draw', 'check'])
			expect(
				result.messages
					.filter((m) => m.role === 'toolResult')
					.map((m) => [m.toolCallId, m.content[0]]),
			).toEqual(
				['first', 'second', 'draw', 'check'].map((id, i) => [
					id,
					{ type: 'text', text: i < 2 ? '空' : '已交付' },
				]),
			)
			const saved = await loadSessionMessages(project, sessionId)
			expect(
				saved.filter((m) => m.role === 'assistant')[1].content[0],
			).toMatchObject({ id: 'draw', arguments: { assetId: 'actual' } })
		})

		it('pauses production despite a pending correction but does not start another image', async () => {
			const { project } = await createProject('pause-on-steer')
			const { sessionId } = createSession(project, 'producer')
			const runtime = new RoleSessionRuntime({ project })
			const model = makeModel()
			const actions: string[] = []
			const tool = (name: string) =>
				defineCrewTool({
					name,
					label: name,
					description: name,
					parameters: obj({ action: str() }),
					executionMode: 'sequential',
					async execute(_id, { action }) {
						actions.push(action)
						return { content: [{ type: 'text', text: action }], details: {} }
					},
					present: () => ({
						kind: 'tool_result',
						status: 'success',
						title: '执行',
						summary: '完成',
					}),
				})
			let turn = 0
			const result = await runtime.runSession({
				sessionId,
				model,
				systemPrompt: '制片',
				prompt: '暂停制作，单独画一张。',
				tools: [tool('workflow_control'), tool('art_paint')],
				streamFn: () => {
					if (turn++) return emitTextTurn(model, '已暂停')
					runtime.registry.steer(sessionId, {
						role: 'user',
						content: '新图也等一等。',
						timestamp: Date.now(),
					})
					return emitToolCallTurn(model, [
						{
							id: 'stop',
							name: 'workflow_control',
							arguments: { action: 'pause' },
						},
						{ id: 'new', name: 'art_paint', arguments: { action: 'draw' } },
					])
				},
			})
			expect(actions).toEqual(['pause'])
			expect(
				result.messages
					.filter((m) => m.role === 'toolResult')
					.map((m) => [m.toolCallId, m.isError]),
			).toEqual([
				['stop', false],
				['new', true],
			])
		})

		it('a correction stops unsent draws, not an accepted sibling; follow-up waits for delivery', async () => {
			const { project } = await createProject('manual-steering')
			const { sessionId } = createSession(project, 'producer')
			const runtime = new RoleSessionRuntime({ project })
			const model = makeModel()
			const sent: string[] = []
			const started = Promise.withResolvers<void>()
			const waiting = Promise.withResolvers<void>()
			const finish = Promise.withResolvers<void>()
			const draw = defineCrewTool({
				name: 'art_paint',
				label: '绘图',
				description: '绘图',
				parameters: obj({}),
				executionMode: 'parallel',
				async execute(id, _args, signal) {
					const cutoff = runtime.registry.get(sessionId)?.imageTurn?.signal
					if (id === 'waiting') {
						waiting.resolve()
						if (!cutoff) throw new Error('missing dispatch cutoff')
						await once(cutoff, 'abort')
						cutoff.throwIfAborted()
					}
					sent.push(id)
					if (id === 'accepted') {
						started.resolve()
						await finish.promise
						signal?.throwIfAborted()
					}
					return { content: [{ type: 'text', text: '已收图' }], details: {} }
				},
				present: () => ({
					kind: 'tool_result',
					status: 'success',
					title: '候选',
					summary: '图片已交付',
				}),
			})
			const requests: string[] = []
			const paint = (id: string) => ({ id, name: 'art_paint', arguments: {} })
			const run = runtime.runSession({
				sessionId,
				model,
				tools: [draw],
				systemPrompt: '核对',
				prompt: '画两张',
				streamFn: (_, context) => {
					requests.push(JSON.stringify(context.messages))
					switch (requests.length) {
						case 1:
							return emitToolCallTurn(model, [
								paint('accepted'),
								paint('waiting'),
							])
						case 2:
							return emitToolCallTurn(model, [paint('stale')])
						case 3:
							return emitToolCallTurn(model, [paint('revised')])
						default:
							return emitTextTurn(model, '完成')
					}
				},
			})
			await Promise.all([started.promise, waiting.promise])
			await runtime.followUp(sessionId, '完成后再说原因')
			expect(runtime.registry.get(sessionId)?.imageTurn?.signal.aborted).toBe(
				false,
			)
			await runtime.steer(sessionId, '第二张换成黄昏')
			await runtime.steer(sessionId, '加上路灯')
			finish.resolve()
			const result = await run
			expect(sent).toEqual(['accepted', 'revised'])
			expect(
				result.messages
					.filter((m) => m.role === 'toolResult')
					.map((m) => [m.toolCallId, m.isError]),
			).toEqual([
				['accepted', false],
				['waiting', true],
				['stale', true],
				['revised', false],
			])
			expect(requests[1]).toContain('第二张换成黄昏')
			expect(requests[2]).toContain('加上路灯')
			expect(requests[2]).not.toContain('完成后再说原因')
			expect(requests.at(-1)).toContain('完成后再说原因')
		})
		it('retries a manual tail after two failures without forwarding either failed assistant message', async () => {
			const { project, root } = await createProject('repeat-manual-tail')
			const { sessionId } = createSession(project, 'archivist')
			const sends = vi
				.fn<typeof globalThis.fetch>()
				.mockImplementationOnce(async () => new Response(null, { status: 401 }))
				.mockImplementationOnce(async () => new Response(null, { status: 401 }))
				.mockImplementationOnce(async () => textSse('已恢复'))
			const prompt = '核对资料，不要重启会话'
			const options = {
				sessionId,
				model: makeModel(),
				apiKey: 'fixture',
				systemPrompt: '资料员',
				tools: [],
				fetch: sends,
			}
			const runtime = new RoleSessionRuntime({ project })
			await expect(
				runtime.runSession({ ...options, prompt }),
			).rejects.toMatchObject({ code: 'auth_failed' })
			const first = new ExecutionStore(project).interruptedTurn(sessionId)
			expect(first).toBeDefined()
			await expect(
				runtime.runSession({ ...options, resumeExecutionId: first }),
			).rejects.toMatchObject({ code: 'auth_failed' })
			const second = new ExecutionStore(project).interruptedTurn(sessionId)
			expect(second).toBeDefined()
			// 停下以后制片主动通报了一句，照样能接着原来那一轮。
			await persistAgentMessage(
				project,
				sessionId,
				{
					...makePendingMessage(makeModel(), [
						{ type: 'text', text: '资料还没核对完。' },
					]),
					stopReason: 'stop',
				},
				{ actor: 'assistant' },
			)
			const reopened = await reopenProject(root)
			await expect(
				new RoleSessionRuntime({ project: reopened }).runSession({
					...options,
					resumeExecutionId: second,
				}),
			).resolves.toMatchObject({ session: { status: 'done' } })
			expect(sends).toHaveBeenCalledTimes(3)
			const wire = sends.mock.calls.map(
				([, init]) => JSON.parse(String(init?.body)).messages,
			)
			expect(wire[2]).toEqual(wire[0])
			const failed = reopened.store
				.listSessionEntries(sessionId)
				.filter((entry) => {
					const message = entry.content.message as
						| { role?: string; stopReason?: string }
						| undefined
					return message?.role === 'assistant' && message.stopReason === 'error'
				})
			expect(failed).toHaveLength(2)
			expect(await loadSessionMessages(reopened, sessionId)).not.toContainEqual(
				expect.objectContaining({ role: 'assistant', stopReason: 'error' }),
			)
		})

		it.each(['pending', 'retried', 'consumed', 'stopped'] as const)(
			'reopens an out-of-order manual steer only when it is %s and eligible',
			async (kind) => {
				const { project, root } = await createProject(`reopen-steer-${kind}`)
				const { sessionId } = createSession(project, 'archivist')
				const runtime = new RoleSessionRuntime({ project })
				const entering = Promise.withResolvers<void>()
				const release = Promise.withResolvers<void>()
				const initial = '先整理目录。'
				const steer = '补充：只保留第一章。'
				const options = {
					sessionId,
					model: makeModel(),
					apiKey: 'fixture',
					systemPrompt: '资料员',
					tools: [],
				}
				const fetch = vi
					.fn<typeof globalThis.fetch>()
					.mockImplementationOnce(async () => {
						entering.resolve()
						await release.promise
						return kind === 'retried'
							? new Response(null, { status: 503 })
							: textSse('目录已整理。')
					})
					.mockImplementationOnce(async () =>
						textSse(kind === 'retried' ? '目录已整理。' : '已按插话处理。'),
					)
				const run = runtime.runSession({
					...options,
					prompt: initial,
					fetch,
					refreshRole: async () => {
						if (kind === 'pending' || kind === 'retried')
							throw new Error('fixture: stop before next dispatch')
						if (kind === 'stopped') runtime.abort(sessionId)
						return undefined
					},
					finishTurn: async () => {
						if (kind === 'consumed' && fetch.mock.calls.length === 2)
							throw new Error('fixture: stop after reply was committed')
						return undefined
					},
				})
				await entering.promise
				// Match the real session.send live path: the user entry is durable
				// before Pi receives it in its in-memory steering queue.
				const input: AgentMessage = {
					role: 'user',
					timestamp: Date.now(),
					content: [{ type: 'text', text: steer }],
				}
				const queued = project.store.appendSessionEntry({
					sessionId,
					kind: 'message',
					actor: 'user',
					origin: 'user',
					effectiveAt: 'next_turn',
					now: input.timestamp + 1,
					content: { format: 'pi-message-v1', context: {}, message: input },
				})
				expect(
					runtime.registry.steer(
						sessionId,
						bindQueuedInput(
							{
								...input,
								timestamp: queued.createdAt,
							},
							queued.entryId,
						),
					),
				).toBe(true)
				release.resolve()
				await expect(run).rejects.toBeInstanceOf(AgentRuntimeError)
				expect(fetch).toHaveBeenCalledTimes(
					kind === 'pending' || kind === 'stopped' ? 1 : 2,
				)
				const resumeExecutionId = new ExecutionStore(project).interruptedTurn(
					sessionId,
				)
				expect(resumeExecutionId).toBeDefined()
				const reopened = await reopenProject(root)
				const before = loadSessionTimeline(reopened, sessionId)
				const answer = before.find((entry) => entry.actor === 'assistant')
				expect(answer?.seq).toBeGreaterThan(queued.seq)
				const resumedFetch = vi.fn<typeof globalThis.fetch>(async () =>
					textSse('已继续。'),
				)
				const retry = new RoleSessionRuntime({ project: reopened }).runSession({
					...options,
					resumeExecutionId,
					fetch: resumedFetch,
				})
				if (kind === 'pending' || kind === 'retried') {
					await expect(retry).resolves.toMatchObject({
						session: { status: 'done' },
					})
					expect(resumedFetch).toHaveBeenCalledTimes(1)
					const messages = JSON.parse(
						String(resumedFetch.mock.calls[0][1]?.body),
					).messages
					expect(messages.at(-2)).toMatchObject({
						role: 'assistant',
						content: '目录已整理。',
					})
					expect(messages.at(-1)).toMatchObject({
						role: 'user',
						content: [{ type: 'text', text: steer }],
					})
					expect(JSON.stringify(messages).split(steer)).toHaveLength(2)
				} else {
					await expect(retry).rejects.toBeInstanceOf(AgentRuntimeError)
					expect(resumedFetch).not.toHaveBeenCalled()
				}
				expect(
					loadSessionTimeline(reopened, sessionId).slice(0, before.length),
				).toEqual(before)
			},
		)

		it('reopens the still-unanswered second steer after its tool receipt and the first steer answer', async () => {
			const { project, root } = await createProject('tool-two-steers')
			const { sessionId } = createSession(project, 'archivist')
			const runtime = new RoleSessionRuntime({ project })
			const requests: Array<
				{
					role: string
					content: unknown
					tool_call_id?: string
					tool_calls?: { id: string }[]
				}[]
			> = []
			const A = '插话 A：检查目录。'
			const B = '插话 B：保留序章。'
			const C = '请求途中插话 C：跳过后记。'
			const tool = defineCrewTool({
				name: 'read_index',
				label: '读取目录',
				description: '读取目录',
				parameters: obj({}),
				present: () => ({
					kind: 'tool_result',
					status: 'success',
					title: '读取目录',
					summary: '目录已读取',
				}),
				execute: async () => {
					expect((await runtime.steer(sessionId, A)).deliveredLive).toBe(true)
					expect((await runtime.followUp(sessionId, B)).deliveredLive).toBe(
						true,
					)
					return {
						content: [{ type: 'text', text: '实际工具回执' }],
						details: {},
					}
				},
			})
			const execute = vi.spyOn(tool, 'execute')
			const options = {
				sessionId,
				model: makeModel(),
				apiKey: 'fixture',
				systemPrompt: '资料员',
				tools: [tool],
			}
			const fetch: typeof globalThis.fetch = async (_input, init) => {
				requests.push(
					JSON.parse(String(init?.body)).messages.filter(
						(m: { role: string }) => m.role !== 'system',
					),
				)
				if (requests.length === 3)
					expect((await runtime.steer(sessionId, C)).deliveredLive).toBe(true)
				switch (requests.length) {
					case 1:
						return kernelSse('read_index', {})
					case 2:
						return textSse('插话 A 已回答。')
					// The same in-flight logical request exhausts both transport retries.
					case 3:
					case 4:
					case 5:
						throw Object.assign(new TypeError('fetch failed'), {
							cause: { code: 'ECONNRESET' },
						})
					case 6:
						return textSse('插话 B 已回答。')
					default:
						return textSse('插话 C 已回答。')
				}
			}
			await expect(
				runtime.runSession({ ...options, fetch, prompt: '最初任务。' }),
			).rejects.toBeInstanceOf(AgentRuntimeError)
			expect(requests).toHaveLength(5)
			const resumeExecutionId = new ExecutionStore(project).interruptedTurn(
				sessionId,
			)
			expect(resumeExecutionId).toBeDefined()
			const before = loadSessionTimeline(project, sessionId)
			const idx = (actor: string) =>
				before.findIndex(
					(entry) =>
						entry.actor === actor &&
						(entry.kind === 'tool' || entry.kind === 'message'),
				)
			expect(idx('assistant')).toBeLessThan(
				before.findIndex((entry) => entry.content.queuedForModel === true),
			)
			expect(
				before.findIndex((entry) => entry.content.queuedForModel === true),
			).toBeLessThan(idx('tool'))

			const reopened = await reopenProject(root)
			await expect(
				new RoleSessionRuntime({ project: reopened }).runSession({
					...options,
					fetch,
					resumeExecutionId,
				}),
			).resolves.toMatchObject({ session: { status: 'done' } })
			expect(requests).toHaveLength(7)
			expect(requests[1].map((m) => m.role)).toEqual([
				'user',
				'assistant',
				'tool',
				'user',
			])
			expect(JSON.stringify(requests[1])).not.toContain(B)
			for (const request of requests.slice(3, 6))
				expect(request).toEqual(requests[2])
			expect(requests[5].map((m) => m.role)).toEqual([
				'user',
				'assistant',
				'tool',
				'user',
				'assistant',
				'user',
			])
			expect(requests[5][2].tool_call_id).toBe(
				requests[5][1].tool_calls?.[0].id,
			)
			expect(requests[5][4].content).toBe('插话 A 已回答。')
			for (const text of ['最初任务。', '实际工具回执', A, B])
				expect(JSON.stringify(requests[5]).split(text)).toHaveLength(2)
			expect(JSON.stringify(requests[5])).not.toContain(C)
			expect(requests[6].at(-2)).toMatchObject({
				role: 'assistant',
				content: '插话 B 已回答。',
			})
			expect(JSON.stringify(requests[6].at(-1))).toContain(C)
			expect(execute).toHaveBeenCalledTimes(1)
			expect(
				loadSessionTimeline(reopened, sessionId).slice(0, before.length),
			).toEqual(before)
		})

		it('supports native steer() mid-run with focus persistence and LLM context injection', async () => {
			const { project } = await createProject('steer')
			const session = createSession(project, 'writer', {
				anchorKind: 'chapter',
				anchorId: CHAPTER_ID,
			})
			const registry = new LiveSessionRegistry()
			const runtime = new RoleSessionRuntime({ project, registry })

			let turn = 0
			let turn2SawSteer = false
			const toolSchema = obj({ draft: str() })
			const draftTool = defineCrewTool({
				name: 'write_beat',
				label: '撰写节拍',
				description: '写入场景节拍',
				parameters: toolSchema,
				execute: async () => {
					expect(registry.isRunning(session.sessionId)).toBe(true)
					expect(registry.listActive(WORK_ID).map((e) => e.sessionId)).toEqual([
						session.sessionId,
					])
					const steered = await runtime.steer(session.sessionId, {
						text: '改为温柔一点的语气',
						focus: { kind: 'sentence', id: 's1' },
					})
					expect(steered.deliveredLive).toBe(true)
					return {
						content: [{ type: 'text', text: '初稿节拍已记录。' }],
						details: { ok: true },
					}
				},
				present: () => ({
					kind: 'tool_result',
					status: 'success',
					title: '撰写节拍',
					summary: '已完成节拍记录',
				}),
			})

			const streamFn: StreamFn = (m, context) => {
				turn += 1
				if (turn === 1) {
					return emitToolCallTurn(m as Model<'openai-completions'>, [
						{
							id: 'call_steer_1',
							name: 'write_beat',
							arguments: { draft: '初稿' },
						},
					])
				}
				turn2SawSteer = context.messages.some(
					(msg) =>
						msg.role === 'user' &&
						Array.isArray(msg.content) &&
						msg.content.some(
							(b) => b.type === 'text' && b.text === '改为温柔一点的语气',
						),
				)
				return emitTextTurn(
					m as Model<'openai-completions'>,
					'已按温柔语气重写。',
				)
			}

			const result = await runtime.runSession({
				sessionId: session.sessionId,
				model: makeModel(),
				systemPrompt: '你是编剧。',
				tools: [draftTool],
				prompt: '请写第一场戏。',
				streamFn,
			})

			expect(turn).toBe(2)
			expect(turn2SawSteer).toBe(true)
			expect(result.session.steered).toBe(true)
			expect(result.session.status).toBe('done')

			const timeline = loadSessionTimeline(project, session.sessionId)
			const steerEntry = timeline.find(
				(entry) =>
					entry.kind === 'message' &&
					entry.actor === 'user' &&
					entry.focus?.kind === 'sentence' &&
					entry.focus?.id === 's1',
			)
			expect(steerEntry).toBeDefined()
		})

		it('supports native followUp(), single-session abort(), and single-work abortWork()', async () => {
			const { project } = await createProject('followup-abort')
			const runtime = new RoleSessionRuntime({ project })

			// 6a. followUp()
			const followSession = createSession(project, 'writer')
			let followTurn = 0
			let followUpReceived = false
			const followStreamFn: StreamFn = (m, context) => {
				followTurn += 1
				if (followTurn === 1) {
					const typedModel = m as Model<'openai-completions'>
					const stream = createAssistantMessageEventStream()
					void (async () => {
						await runtime.followUp(
							followSession.sessionId,
							'顺便补充一段环境描写',
						)
						stream.push({
							type: 'start',
							partial: makePendingMessage(typedModel),
						})
						stream.push({
							type: 'done',
							reason: 'stop',
							message: {
								role: 'assistant',
								content: [{ type: 'text', text: '正文完成。' }],
								api: typedModel.api,
								provider: typedModel.provider,
								model: typedModel.id,
								usage: makeUsage(),
								stopReason: 'stop',
								timestamp: Date.now(),
							},
						})
					})()
					return stream
				}
				followUpReceived = context.messages.some(
					(msg) =>
						msg.role === 'user' &&
						Array.isArray(msg.content) &&
						msg.content.some(
							(b) => b.type === 'text' && b.text === '顺便补充一段环境描写',
						),
				)
				return emitTextTurn(
					m as Model<'openai-completions'>,
					'环境描写已补充。',
				)
			}

			const followRes = await runtime.runSession({
				sessionId: followSession.sessionId,
				model: makeModel(),
				systemPrompt: '你是编剧。',
				tools: [],
				prompt: '开始写作。',
				streamFn: followStreamFn,
			})
			expect(followTurn).toBe(2)
			expect(followUpReceived).toBe(true)
			expect(followRes.session.status).toBe('done')

			// 6b. single-session abort()
			const abortSession = createSession(project, 'reviewer')
			const startedWait = Promise.withResolvers<void>()
			const abortStreamFn: StreamFn = (m, _ctx, opts) => {
				const typedModel = m as Model<'openai-completions'>
				const stream = createAssistantMessageEventStream()
				const emitAbort = () => {
					stream.push({
						type: 'error',
						reason: 'aborted',
						error: {
							role: 'assistant',
							content: [],
							api: typedModel.api,
							provider: typedModel.provider,
							model: typedModel.id,
							usage: makeUsage(0, 0),
							stopReason: 'aborted',
							errorMessage: 'aborted',
							timestamp: Date.now(),
						},
					})
				}
				startedWait.resolve()
				if (opts?.signal?.aborted) {
					emitAbort()
				} else {
					opts?.signal?.addEventListener('abort', emitAbort, { once: true })
				}
				return stream
			}

			const abortRun = runtime.runSession({
				sessionId: abortSession.sessionId,
				model: makeModel(),
				systemPrompt: '你是审阅。',
				tools: [],
				prompt: '开始审阅。',
				streamFn: abortStreamFn,
			})
			await startedWait.promise
			expect(runtime.registry.isRunning(abortSession.sessionId)).toBe(true)
			expect(runtime.abort(abortSession.sessionId)).toBe(true)
			await expect(abortRun).rejects.toMatchObject({ code: 'aborted' })
			expect(project.store.getSession(abortSession.sessionId)?.status).toBe(
				'interrupted',
			)
			const resumed = await runtime.runSession({
				sessionId: abortSession.sessionId,
				model: makeModel(),
				systemPrompt: '你是审阅。',
				tools: [],
				streamFn: (model) =>
					emitTextTurn(
						model as Model<'openai-completions'>,
						'恢复后继续完成。',
					),
			})
			expect(resumed.session.status).toBe('done')

			// 6c. abortWork(workId) isolates target work from other works
			const otherWorkId = '3d6055e2-0a76-4ec6-90ea-00c4974f152c'
			project.store.upsertWork({
				workId: otherWorkId,
				volumeId: VOLUME_ID,
				title: '其他作品',
			})
			const s1 = createSession(project, 'writer')
			const s2 = createSession(project, 'painter')
			const sOther = createSession(project, 'writer', { workId: otherWorkId })

			const ready1 = Promise.withResolvers<void>()
			const ready2 = Promise.withResolvers<void>()
			const releaseOther = Promise.withResolvers<void>()

			const makeWaitStream = (ready: { resolve: () => void }): StreamFn => {
				return (m, _ctx, opts) => {
					const typedModel = m as Model<'openai-completions'>
					const stream = createAssistantMessageEventStream()
					const emitAbort = () => {
						stream.push({
							type: 'error',
							reason: 'aborted',
							error: {
								role: 'assistant',
								content: [],
								api: typedModel.api,
								provider: typedModel.provider,
								model: typedModel.id,
								usage: makeUsage(0, 0),
								stopReason: 'aborted',
								errorMessage: 'aborted',
								timestamp: Date.now(),
							},
						})
					}
					ready.resolve()
					if (opts?.signal?.aborted) {
						emitAbort()
					} else {
						opts?.signal?.addEventListener('abort', emitAbort, { once: true })
					}
					return stream
				}
			}

			const run1 = runtime.runSession({
				sessionId: s1.sessionId,
				model: makeModel(),
				systemPrompt: 'w1',
				tools: [],
				prompt: 'go',
				streamFn: makeWaitStream(ready1),
			})
			const run2 = runtime.runSession({
				sessionId: s2.sessionId,
				model: makeModel(),
				systemPrompt: 'w1',
				tools: [],
				prompt: 'go',
				streamFn: makeWaitStream(ready2),
			})
			const runOther = runtime.runSession({
				sessionId: sOther.sessionId,
				model: makeModel(),
				systemPrompt: 'w2',
				tools: [],
				prompt: 'go',
				streamFn: (m) => {
					const typedModel = m as Model<'openai-completions'>
					const stream = createAssistantMessageEventStream()
					void releaseOther.promise.then(() => {
						stream.push({
							type: 'start',
							partial: makePendingMessage(typedModel),
						})
						stream.push({
							type: 'done',
							reason: 'stop',
							message: {
								role: 'assistant',
								content: [{ type: 'text', text: '其他作品正常结束' }],
								api: typedModel.api,
								provider: typedModel.provider,
								model: typedModel.id,
								usage: makeUsage(),
								stopReason: 'stop',
								timestamp: Date.now(),
							},
						})
					})
					return stream
				},
			})

			await Promise.all([ready1.promise, ready2.promise])
			const abortedIds = runtime.abortWork(WORK_ID)
			expect(abortedIds.sort()).toEqual([s1.sessionId, s2.sessionId].sort())
			await expect(run1).rejects.toMatchObject({ code: 'aborted' })
			await expect(run2).rejects.toMatchObject({ code: 'aborted' })

			releaseOther.resolve()
			const otherRes = await runOther
			expect(otherRes.session.status).toBe('done')
		})

		it('aborts cleanly with 0 model calls if aborted during async setup (loadSessionMessages or persistAgentMessage)', async () => {
			// Case A: options.signal aborted during async loadSessionMessages
			const { project } = await createProject('abort-race-setup')
			const runtime = new RoleSessionRuntime({ project })
			const preloadedSession = createSession(project, 'writer')
			await persistAgentMessage(
				project,
				preloadedSession.sessionId,
				{
					role: 'user',
					content: [{ type: 'text', text: '长历史消息'.repeat(2500) }],
					timestamp: 1000,
				},
				{ actor: 'user' },
			)

			const controller = new AbortController()
			const origReadFile = project.readFile.bind(project)
			const readSpy = vi
				.spyOn(project, 'readFile')
				.mockImplementation(async (relativePath) => {
					const data = await origReadFile(relativePath)
					controller.abort()
					return data
				})

			let modelCallsA = 0
			await expect(
				runtime.runSession({
					sessionId: preloadedSession.sessionId,
					model: makeModel(),
					systemPrompt: '你是编剧。',
					tools: [],
					prompt: '继续写作。',
					signal: controller.signal,
					streamFn: (m) => {
						modelCallsA += 1
						return emitTextTurn(m as Model<'openai-completions'>, '不应到达')
					},
				}),
			).rejects.toMatchObject({ code: 'aborted' })
			readSpy.mockRestore()
			expect(modelCallsA).toBe(0)
			expect(project.store.getSession(preloadedSession.sessionId)?.status).toBe(
				'idle',
			)

			// Case B: runtime.abort(sessionId) called during async persistAgentMessage before agent.prompt()
			const persistRaceSession = createSession(project, 'writer')
			const origWriteFile = project.writeFile.bind(project)
			const writeSpy = vi
				.spyOn(project, 'writeFile')
				.mockImplementation(async (relativePath, data, signal) => {
					expect(runtime.abort(persistRaceSession.sessionId)).toBe(true)
					return origWriteFile(relativePath, data, signal)
				})

			let modelCallsB = 0
			await expect(
				runtime.runSession({
					sessionId: persistRaceSession.sessionId,
					model: makeModel(),
					systemPrompt: '你是编剧。',
					tools: [],
					prompt: '超长提示词'.repeat(2500),
					streamFn: (m) => {
						modelCallsB += 1
						return emitTextTurn(m as Model<'openai-completions'>, '不应到达')
					},
				}),
			).rejects.toMatchObject({ code: 'aborted' })
			writeSpy.mockRestore()
			expect(modelCallsB).toBe(0)
			expect(
				project.store.getSession(persistRaceSession.sessionId)?.status,
			).toBe('interrupted')
		})

		it.each(['session.send', 'session.retry'] as const)(
			'crew.stop fences %s while model setup is pending',
			async (command) => {
				const { project, root } = await createProject('stop-pending')
				const session = createSession(project, 'producer', {
					status: 'interrupted',
				})
				const entered = Promise.withResolvers<void>()
				const release = Promise.withResolvers<void>()
				const app = createCrewAppRuntime({
					cacheDir: root,
					resolveProjectDir: async () => root,
					resolveModel: async () => {
						entered.resolve()
						await release.promise
						return { model: makeModel() }
					},
					streamFn: (model) =>
						emitTextTurn(model as Model<'openai-completions'>, '不应开始'),
					publishEvent: () => {},
				})
				const handlers = app.getHandlers()
				const signal = new AbortController().signal
				const scope = {
					workId: WORK_ID,
					sessionId: session.sessionId,
					tailEntryId: 'tail',
				}
				const before =
					command === 'session.retry'
						? [
								project.store.appendSessionEntry({
									entryId: 'tail',
									sessionId: session.sessionId,
									actor: 'user',
									kind: 'message',
									content: { message: { role: 'user', content: '原消息' } },
								}),
							]
						: []
				if (command === 'session.retry') {
					const store = new ExecutionStore(project)
					store.create({
						...scope,
						executionId: 'initial',
						taskId: 'tail',
						inputRef: { upstreamResultRefs: [] },
					})
					store.start('initial')
					store.interrupt('initial', 'aborted')
				}
				try {
					const start = handlers[command](
						{ ...scope, text: '不应写入' },
						signal,
					)
					const outcome = expect(start).rejects.toMatchObject({
						code: 'cancelled',
					})
					await entered.promise
					const stop = handlers['crew.stop']({ workId: WORK_ID }, signal)
					release.resolve()
					await outcome
					await expect(stop).resolves.toMatchObject({
						stopped: true,
						workStatus: 'paused',
					})
					expect(project.store.getSession(session.sessionId)?.status).toBe(
						'interrupted',
					)
					expect(project.store.listSessionEntries(session.sessionId)).toEqual(
						before,
					)
				} finally {
					release.resolve()
					await app.shutdown()
				}
			},
		)

		it('crew.stop awaits a pending configuration tool and discards its late result', async () => {
			const { project, root } = await createProject('stop-config')
			const session = createSession(project, 'writer', {
				anchorKind: 'chapter',
				anchorId: CHAPTER_ID,
			})
			const entered = Promise.withResolvers<void>()
			const aborted = Promise.withResolvers<void>()
			const release = Promise.withResolvers<void>()
			const app = createCrewAppRuntime({
				cacheDir: root,
				resolveProjectDir: async () => root,
				resolveModel: async () => ({ model: makeModel() }),
				streamFn: (model) =>
					emitToolCallTurn(model as Model<'openai-completions'>, [
						{
							id: 'config-call',
							name: 'writer_config_write',
							arguments: { style: '简练' },
						},
					]),
				toolContextFactory: (context) => ({
					...context,
					writerConfigStore: {
						read: () => ({ style: '', constraints: '', replacements: [] }),
						async update(change, options) {
							const signal = options?.signal
							signal?.addEventListener('abort', () => aborted.resolve(), {
								once: true,
							})
							entered.resolve()
							await release.promise
							signal?.throwIfAborted()
							await project.writeFile('late-write.txt', '不应写入')
							return change({ style: '', constraints: '', replacements: [] })
						},
					},
				}),
				publishEvent: () => {},
			})
			const handlers = app.getHandlers()
			const signal = new AbortController().signal
			try {
				await handlers['session.send'](
					{
						workId: WORK_ID,
						sessionId: session.sessionId,
						text: '设置编剧文风',
					},
					signal,
				)
				await entered.promise
				let stopped = false
				const stop = handlers['crew.stop']({ workId: WORK_ID }, signal).then(
					(result) => {
						stopped = true
						return result
					},
				)
				await aborted.promise
				await new Promise<void>((resolve) => setImmediate(resolve))
				expect(stopped).toBe(false)
				const entriesBeforeRelease = project.store.listSessionEntries(
					session.sessionId,
				)
				release.resolve()
				await expect(stop).resolves.toMatchObject({
					stopped: true,
					workStatus: 'paused',
				})
				expect(project.store.getSession(session.sessionId)?.status).toBe(
					'interrupted',
				)
				expect(project.store.listProposals(WORK_ID)).toEqual([])
				expect(project.store.listSessionEntries(session.sessionId)).toEqual(
					entriesBeforeRelease,
				)
				await expect(project.exists('late-write.txt')).resolves.toBe(false)
			} finally {
				release.resolve()
				await app.shutdown()
			}
		})
	})

	describe('7. mid-session model swap via prepareNextTurn', () => {
		it('swaps model and apiKey between turns while keeping full turn 1 context', async () => {
			const { project } = await createProject('model-swap')
			const session = createSession(project, 'writer')
			const runtime = new RoleSessionRuntime({ project })

			const modelA = {
				...makeModel('model-alpha', 'provider-a'),
				reasoning: true,
				thinkingLevel: 'high' as const,
			}
			const modelB = makeModel('model-beta', 'provider-b')
			const observedCalls: Array<{
				modelId: string
				apiKey: string | undefined
				reasoning: string | undefined
				roles: string[]
			}> = []

			const swapTool = defineCrewTool({
				name: 'check_context',
				label: '检查上下文',
				description: '检查并触发模型切换',
				parameters: obj({ note: str() }),
				execute: async () => {
					runtime.swapModel(session.sessionId, {
						model: modelB,
						apiKey: 'key-b',
					})
					return {
						content: [{ type: 'text', text: '已准备切换模型继续。' }],
						details: undefined,
					}
				},
				present: () => ({
					kind: 'tool_result',
					status: 'success',
					title: '检查上下文',
					summary: '已完成检查',
				}),
			})

			let turn = 0
			const streamFn: StreamFn = (m, context, opts) => {
				turn += 1
				observedCalls.push({
					modelId: m.id,
					apiKey: opts?.apiKey,
					reasoning: opts?.reasoning,
					roles: context.messages.map((msg) => msg.role),
				})
				if (turn === 1) {
					return emitToolCallTurn(m as Model<'openai-completions'>, [
						{
							id: 'call_swap_1',
							name: 'check_context',
							arguments: { note: 'need stronger model' },
						},
					])
				}
				return emitTextTurn(
					m as Model<'openai-completions'>,
					'由模型 B 接力完成。',
				)
			}

			const result = await runtime.runSession({
				sessionId: session.sessionId,
				model: modelA,
				apiKey: 'key-a',
				systemPrompt: '测试模型切换。',
				tools: [swapTool],
				prompt: '请先检查上下文再续写。',
				streamFn,
			})

			expect(result.session.status).toBe('done')
			expect(observedCalls).toHaveLength(2)
			expect(observedCalls[0]).toEqual({
				modelId: 'model-alpha',
				apiKey: 'key-a',
				reasoning: 'high',
				roles: ['system', 'user'],
			})
			expect(observedCalls[1]).toEqual({
				modelId: 'model-beta',
				apiKey: 'key-b',
				reasoning: undefined,
				roles: ['system', 'user', 'assistant', 'toolResult'],
			})
		})

		it('clears previous provider apiKey when swapping across providers without apiKey and adapts contextWindow dynamically', async () => {
			const { project } = await createProject('model-swap-dynamic')
			const session = createSession(project, 'writer')
			for (const message of finishedExchange())
				await persistAgentMessage(project, session.sessionId, message)
			const restriction = '只写对话，不准改动结局。'
			const runtime = new RoleSessionRuntime({ project })

			const modelA = {
				...makeModel('model-alpha', 'provider-a'),
				contextWindow: 128_000,
			}
			const modelB = {
				...makeModel('model-beta', 'provider-b'),
				contextWindow: 300,
			}
			const observedCalls: Array<{
				modelId: string
				apiKey: string | undefined
				hasCompactionSummary: boolean
			}> = []

			const stepTool = defineCrewTool({
				name: 'prepare_swap',
				label: '准备切换',
				description: '触发跨供应商模型切换',
				parameters: obj({ step: str() }),
				execute: async (_id, params: { step: string }) => {
					if (params.step === '3') {
						runtime.swapModel(session.sessionId, {
							model: modelB,
						})
					}
					return {
						content: [
							{
								type: 'text',
								text: `步骤${params.step}${'长工具输出'.repeat(60)}`,
							},
						],
						details: undefined,
					}
				},
				present: () => ({
					kind: 'tool_result',
					status: 'success',
					title: '准备切换',
					summary: '已执行',
				}),
			})

			let turn = 0
			const streamFn: StreamFn = (m, context, opts) => {
				turn += 1
				expect(JSON.stringify(context.messages)).toContain(restriction)
				const hasCompactionSummary = context.messages.some(
					(msg) =>
						msg.role === 'user' &&
						Array.isArray(msg.content) &&
						msg.content.some(
							(b) => b.type === 'text' && b.text.includes('[早期对话摘要]'),
						),
				)
				observedCalls.push({
					modelId: m.id,
					apiKey: opts?.apiKey,
					hasCompactionSummary,
				})
				if (turn <= 3) {
					return emitToolCallTurn(m as Model<'openai-completions'>, [
						{
							id: `call_swap_dyn_${turn}`,
							name: 'prepare_swap',
							arguments: { step: String(turn) },
						},
					])
				}
				return emitTextTurn(m as Model<'openai-completions'>, '模型 B 已完成。')
			}

			const result = await runtime.runSession({
				sessionId: session.sessionId,
				model: modelA,
				apiKey: 'key-a',
				systemPrompt: '测试动态上下文窗口。',
				tools: [stepTool],
				prompt: '长开场白'.repeat(160) + restriction,
				streamFn,
			})

			expect(result.session.status).toBe('done')
			expect(observedCalls).toEqual([
				{
					modelId: 'model-alpha',
					apiKey: 'key-a',
					hasCompactionSummary: false,
				},
				{
					modelId: 'model-alpha',
					apiKey: 'key-a',
					hasCompactionSummary: false,
				},
				{
					modelId: 'model-alpha',
					apiKey: 'key-a',
					hasCompactionSummary: false,
				},
				{
					modelId: 'model-beta',
					apiKey: undefined,
					hasCompactionSummary: true,
				},
			])
		})
	})

	describe('8. lossless linear persistence + ref externalization & hydration', () => {
		it('externalizes large text and image attachments to attachments/ and hydrates byte-for-byte', async () => {
			const { project, root } = await createProject('externalize')
			const session = createSession(project, 'painter')

			const largeText = '夜色降临，细雨敲打着旧校舍的玻璃窗。'.repeat(600)
			expect(largeText.length).toBeGreaterThan(LARGE_TEXT_REF_THRESHOLD)
			const pngBytes = await createPngBuffer(32, 128, 220)
			const pngBase64 = pngBytes.toString('base64')

			const userMsg: AgentMessage = {
				role: 'user',
				content: [
					{ type: 'text', text: largeText, textSignature: 'sig-v1' },
					{ type: 'image', data: pngBase64, mimeType: 'image/png' },
				],
				timestamp: 1_700_000_000_000,
			}

			await persistAgentMessage(project, session.sessionId, userMsg)

			const rawRows = project.database
				.prepare(
					'SELECT content_json FROM session_entry WHERE session_id = ? ORDER BY seq ASC',
				)
				.all(session.sessionId) as Array<{ content_json: string }>

			expect(rawRows).toHaveLength(1)
			const rawJson = rawRows[0].content_json
			expect(rawJson).not.toContain(largeText)
			expect(rawJson).not.toContain(pngBase64)

			const parsed = JSON.parse(rawJson) as {
				format: string
				message: {
					content: Array<{
						type: string
						attachmentPath?: string
						charLength?: number
						mimeType?: string
					}>
				}
			}
			expect(parsed.format).toBe('pi-message-v1')
			expect(parsed.message.content[0].type).toBe('text_ref')
			expect(parsed.message.content[0].attachmentPath).toMatch(/^attachments\//)
			expect(parsed.message.content[0].charLength).toBe(largeText.length)
			expect(parsed.message.content[1].type).toBe('attachment_ref')
			expect(parsed.message.content[1].attachmentPath).toMatch(/^attachments\//)
			expect(parsed.message.content[1].mimeType).toBe('image/png')

			await access(join(root, parsed.message.content[0].attachmentPath ?? ''))
			await access(join(root, parsed.message.content[1].attachmentPath ?? ''))

			const hydrated = await loadSessionMessages(project, session.sessionId)
			expect(hydrated).toHaveLength(1)
			expect(hydrated[0].role).toBe('user')
			if (hydrated[0].role === 'user') {
				const blocks = hydrated[0].content as Array<TextContent | ImageContent>
				expect(blocks[0]).toEqual({
					type: 'text',
					text: largeText,
					textSignature: 'sig-v1',
				})
				expect(blocks[1]).toEqual({
					type: 'image',
					data: pngBase64,
					mimeType: 'image/png',
				})
			}

			// 断电留下空文件，或文件被删：对话照常能读，不把空图发给模型。
			const image = join(root, parsed.message.content[1].attachmentPath ?? '')
			for (const lose of [() => writeFile(image, ''), () => rm(image)]) {
				await lose()
				const [message] = await loadSessionMessages(project, session.sessionId)
				expect((message as { content: unknown[] }).content[1]).toMatchObject({
					type: 'text',
					text: expect.stringContaining('文件已丢失'),
				})
			}
		})
	})

	describe('9. crash recovery with dangling toolCall + Agent.continue()', () => {
		it('uses the exact candidate from an interrupted tool delivery, not a prior reply with the same tool ID', async () => {
			const { project, root } = await createProject('image-receipts')
			const { sessionId } = createSession(project, 'painter', {
				status: 'running',
			})
			const assetId = 'cg-bridge'
			const reply = () =>
				persistAgentMessage(project, sessionId, {
					...makePendingMessage(makeModel(), [
						{
							type: 'toolCall',
							name: 'art_paint',
							id: 'paint',
							arguments: { assetId },
						},
					]),
					stopReason: 'toolUse',
				})
			const request = (assistantEntryId: string) =>
				startModelRequest(project, {
					workId: WORK_ID,
					sessionId,
					targetId: assetId,
					inputRef: {
						assetId,
						assetRevision: 0,
						upstreamResultRefs: [],
						toolCallId: 'paint',
						assistantEntryId,
					},
				})
			const first = request((await reply()).entryId)
			await registerPainterCandidate(project, {
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				assetId,
				sessionId,
				kind: 'cg',
				imageData: await createPngBuffer(140, 213, 45),
				onRecord(c) {
					first.deliver(c.candidateId)
				},
			})
			const reopened = await reopenProject(root)
			await new RoleSessionRuntime({ project: reopened }).recoverOnStartup(
				WORK_ID,
			)
			const stored = (await loadSessionMessages(reopened, sessionId)).at(-1)
			expect(stored).toMatchObject({
				role: 'toolResult',
				isError: false,
				details: { assetId, versionId: expect.any(String), checkPassed: true },
			})
			reopened.store.updateSessionStatus(sessionId, 'running')
			const second = await persistAgentMessage(reopened, sessionId, {
				...makePendingMessage(makeModel(), [
					{
						type: 'toolCall',
						name: 'art_paint',
						id: 'paint',
						arguments: { assetId },
					},
				]),
				stopReason: 'toolUse',
			})
			const outstanding = startModelRequest(reopened, {
				workId: WORK_ID,
				sessionId,
				targetId: assetId,
				inputRef: {
					assetId,
					upstreamResultRefs: [],
					toolCallId: 'paint',
					assistantEntryId: second.entryId,
				},
			})
			outstanding.accept('provider-accepted')
			await new RoleSessionRuntime({ project: reopened }).recoverOnStartup(
				WORK_ID,
			)
			expect(
				(await loadSessionMessages(reopened, sessionId)).at(-1),
			).toMatchObject({
				role: 'toolResult',
				isError: true,
				details: { assetId, requestUncertain: true },
			})
		})
		it('recovers running session with dangling toolCall and resumes with the tool receipt', async () => {
			const { project } = await createProject('crash-recovery')
			const session = createSession(project, 'writer', { status: 'running' })
			const runtime = new RoleSessionRuntime({ project })

			await persistAgentMessage(project, session.sessionId, {
				role: 'user',
				content: [{ type: 'text', text: '请读取第一章。' }],
				timestamp: 1000,
			})
			await persistAgentMessage(project, session.sessionId, {
				role: 'assistant',
				content: [
					{
						type: 'toolCall',
						id: 'tc_crash_1',
						name: 'read_chapter',
						arguments: { chapterId: CHAPTER_ID },
					},
				],
				api: 'openai-completions',
				provider: 'custom',
				model: 'test-model',
				usage: makeUsage(),
				stopReason: 'toolUse',
				timestamp: 2000,
			})

			const recovered = await runtime.recoverOnStartup(WORK_ID)
			expect(recovered).toHaveLength(1)
			expect(recovered[0]).toEqual({
				sessionId: session.sessionId,
				role: 'writer',
				synthesizedToolCallIds: ['tc_crash_1'],
			})
			expect(project.store.getSession(session.sessionId)?.status).toBe(
				'interrupted',
			)

			const messagesAfterRecovery = await loadSessionMessages(
				project,
				session.sessionId,
			)
			const tail = messagesAfterRecovery.at(-1)
			expect(tail?.role).toBe('toolResult')
			if (tail?.role === 'toolResult') {
				expect(tail.toolCallId).toBe('tc_crash_1')
				expect(tail.isError).toBe(true)
				expect(
					tail.content.some(
						(b) => b.type === 'text' && b.text.includes('意外中断'),
					),
				).toBe(true)
			}

			const timelineAfterRecovery = loadSessionTimeline(
				project,
				session.sessionId,
			)
			const recoveryCardEntry = timelineAfterRecovery.find(
				(e) => e.kind === 'card',
			)
			expect(recoveryCardEntry).toBeDefined()
			const recoveryCard = recoveryCardEntry?.content.card
			expect(
				typeof recoveryCard === 'object' &&
					recoveryCard !== null &&
					'kind' in recoveryCard
					? recoveryCard.kind
					: undefined,
			).toBe('sync_notice')

			let seenResumeTailToolResult = false
			const streamFn: StreamFn = (m, context) => {
				const last = context.messages.at(-1)
				seenResumeTailToolResult =
					last?.role === 'toolResult' && last.toolCallId === 'tc_crash_1'
				return emitTextTurn(
					m as Model<'openai-completions'>,
					'已从中断恢复并继续完成。',
				)
			}

			const resumed = await runtime.runSession({
				sessionId: session.sessionId,
				model: makeModel(),
				systemPrompt: '你是编剧。',
				tools: [],
				streamFn,
			})

			expect(seenResumeTailToolResult).toBe(true)
			expect(resumed.session.status).toBe('done')
			expect(resumed.lastAssistantMessage?.content).toEqual([
				{ type: 'text', text: '已从中断恢复并继续完成。' },
			])
		})
	})

	describe('10. transformContext role rules, producer state, tiered cleanup, and UI separation', () => {
		it('separates UI card/sync entries from LLM context, injects dynamic role-rules, and injects producer current-state', async () => {
			const { project } = await createProject('context-hooks')
			const writerSession = createSession(project, 'writer')
			const runtime = new RoleSessionRuntime({ project })

			persistUiCard(project, writerSession.sessionId, {
				kind: 'tool_result',
				status: 'success',
				title: '界面卡片标题',
				summary: 'SECRET_UI_CARD_ONLY_MARKER',
			})
			project.store.emitSyncEntry({
				workId: WORK_ID,
				sessionId: writerSession.sessionId,
				actor: 'system',
				summary: { text: 'SECRET_SYNC_ONLY_MARKER' },
			})

			const rule = project.store.addRoleRule({
				workId: WORK_ID,
				role: 'writer',
				text: '对话禁止出现现代网络用语',
			})

			const toggleTool = defineCrewTool({
				name: 'toggle_rule_step',
				label: '继续下一步',
				description: '模拟中途变更规则',
				parameters: obj({ ok: str() }),
				execute: async () => {
					project.store.updateRoleRule(rule.ruleId, { enabled: false })
					return {
						content: [{ type: 'text', text: '规则已更新。' }],
						details: undefined,
					}
				},
				present: () => ({
					kind: 'tool_result',
					status: 'success',
					title: '继续下一步',
					summary: '已完成',
				}),
			})

			const systemPromptsByTurn: string[] = []
			const serializedContexts: string[] = []
			let turn = 0

			const writerStreamFn: StreamFn = (m, context) => {
				turn += 1
				systemPromptsByTurn.push(getSystemPromptText(context.messages))
				serializedContexts.push(JSON.stringify(context.messages))
				if (turn === 1) {
					return emitToolCallTurn(m as Model<'openai-completions'>, [
						{
							id: 'call_rule_1',
							name: 'toggle_rule_step',
							arguments: { ok: '1' },
						},
					])
				}
				return emitTextTurn(m as Model<'openai-completions'>, '遵循规则完成。')
			}

			await runtime.runSession({
				sessionId: writerSession.sessionId,
				model: makeModel(),
				systemPrompt: '基础系统提示词。',
				tools: [toggleTool],
				prompt: '请写一段对话。',
				streamFn: writerStreamFn,
			})

			const timeline = loadSessionTimeline(project, writerSession.sessionId)
			expect(timeline.some((e) => e.kind === 'card')).toBe(true)
			expect(timeline.some((e) => e.kind === 'sync')).toBe(true)

			for (const payload of serializedContexts) {
				expect(payload).not.toContain('SECRET_UI_CARD_ONLY_MARKER')
				expect(payload).not.toContain('SECRET_SYNC_ONLY_MARKER')
			}

			expect(systemPromptsByTurn[0]).toContain('<role-rules>')
			expect(systemPromptsByTurn[0]).toContain('对话禁止出现现代网络用语')
			expect(systemPromptsByTurn[1]).not.toContain('<role-rules>')
			expect(systemPromptsByTurn[1]).not.toContain('对话禁止出现现代网络用语')

			// Producer <current-state> injection
			project.store.upsertChapter({
				workId: WORK_ID,
				chapterId: CHAPTER_ID,
				volumeId: VOLUME_ID,
				title: '第一章',
				seq: 1,
				status: 'writing',
			})
			const producerSession = createSession(project, 'producer')
			let producerInput = ''
			let producerSystemPrompt = ''
			await runtime.runSession({
				sessionId: producerSession.sessionId,
				model: makeModel(),
				systemPrompt: '你是制片人。',
				tools: [],
				prompt: '汇报作品状态。',
				streamFn: (m, context) => {
					producerSystemPrompt = getSystemPromptText(context.messages)
					producerInput = JSON.stringify(context.messages.at(-1))
					return emitTextTurn(m as Model<'openai-completions'>, '状态正常。')
				},
			})

			expect(producerSystemPrompt).not.toContain('<current-state>')
			expect(producerInput).toContain('<current-state>')
			expect(producerInput).toContain('测试作品')
			expect(producerInput).toContain('编剧中 1 章')
		})

		it('shrinks only exact successful repeated reads before pressure, pairing IDs within each reply', async () => {
			const { project } = await createProject('repeated-reads')
			const { sessionId } = createSession(project, 'writer')
			const text = '第二场，故人踏雪而来。'.repeat(120)
			const read = (
				chapterId = 'ch1',
				revision = 3,
				body = text,
				id = 'reused',
			) =>
				toolExchange(
					'script_read_chapter',
					{ chapterId },
					body,
					{ ok: true, chapterId, revision, scenes: [{ source: body }] },
					id,
				)
			const messages: AgentMessage[] = [
				...read(),
				...read('ch2'),
				...read('ch1', 3, text, 'different'),
				...read(),
				{ role: 'user', content: '只核对第二场，不写入', timestamp: 5 },
			]
			for (const message of messages)
				await persistAgentMessage(project, sessionId, message)
			const input = await loadSessionMessages(project, sessionId)
			const transform = (contextWindowTokens: number) =>
				createRoleContextTransform({
					project,
					sessionId,
					role: 'writer',
					workId: WORK_ID,
					contextWindowTokens,
					keepRecentMessages: 1,
				})(input)
			for (const window of [128000, 4400]) {
				const sent = await transform(window)
				expect(sent.map((m) => m.role)).toEqual(input.map((m) => m.role))
				for (const index of [1, 5]) {
					expect(JSON.stringify(sent[index])).toContain('ch1 v3')
					expect(JSON.stringify(sent[index])).not.toContain(text)
				}
				expect(sent[3]).toEqual(input[3])
				expect(sent[7]).toEqual(input[7])
				expect(sent[8]).toEqual(input[8])
				expect(JSON.stringify(sent).length).toBeLessThan(
					JSON.stringify(input).length * 0.7,
				)
			}
			expect(
				loadSessionTimeline(project, sessionId).some(
					(e) => e.kind === 'compaction',
				),
			).toBe(false)
			expect(await loadSessionMessages(project, sessionId)).toEqual(input)
			const partial = read()
			partial[0].content = [
				{
					type: 'toolCall',
					name: 'script_read_chapter',
					id: 'reused',
					arguments: { chapterId: 'ch1', offset: 1 },
				},
			]
			const failed = read()
			failed[1].isError = true
			const invalid = read()
			invalid[1].details = { ok: false, chapterId: 'ch1', revision: 3 }
			const image = read()
			image[1].content.push({
				type: 'image',
				mimeType: 'image/png',
				data: 'YWJj',
			})
			const write = () =>
				toolExchange('edit_scene', { chapterId: 'ch1' }, text, { revision: 3 })
			const variants: AgentMessage[] = [
				...read(),
				...partial,
				...failed,
				...invalid,
				...image,
				...read('ch1', 4),
				...read('ch1', 4, `${text}改`),
				...write(),
				...write(),
			]
			const trim = createRoleContextTransform({
				project,
				sessionId,
				workId: WORK_ID,
				role: 'writer',
			})
			expect(await trim(variants)).toEqual(variants)
		})

		it('keeps the active request, references and exact delivery through hard compaction, reopen and overflow redo', async () => {
			const { project, root } = await createProject('live-evidence')
			const { sessionId } = createSession(project, 'painter')
			const image: ImageContent = {
				type: 'image',
				mimeType: 'image/png',
				data: 'YWJj',
			}
			const restriction = '只看候选图，不准替换，也不要提交。'
			const request: AgentMessage = {
				role: 'user',
				content: [
					{
						type: 'text',
						text: '[会话上下文]\n章节：ch1\n场次：s3\n台词：line42\n修订：8',
					},
					image,
					{ type: 'text', text: '检查构图'.repeat(150) + restriction },
				],
				timestamp: 4,
			}
			const receipt = '已交付 bg_garden 候选 candidate-new，等待选择。'
			const proposal = project.store.createProposal({
				workId: WORK_ID,
				sessionId,
				actionKind: 'rewrite_scene',
				targetKind: 'chapter',
				targetId: CHAPTER_ID,
				targetRevision: 8,
				summary: { title: '重写第三场' },
			})
			const messages: AgentMessage[] = [
				finishedExchange()[0],
				...toolExchange('propose', {}, '第三场改写待确认。', {
					proposalId: proposal.proposalId,
				}),
				finishedExchange()[1],
				request,
				...toolExchange('art_paint', { assetId: 'bg_garden' }, receipt, {
					assetId: 'bg_garden',
					versionId: 'candidate-new',
				}),
				...toolExchange(
					'assets_read',
					{ look: ['candidate-new'] },
					'参考图 candidate-new',
					{},
				),
				...toolExchange(
					'script_read_chapter',
					{ chapterId: 'ch1' },
					'剧本'.repeat(500),
					{ chapterId: 'ch1', revision: 8 },
				),
				...toolExchange('check', {}, '检查完毕', {}),
				{ role: 'user', content: '补充：不加文字', timestamp: 9 },
			]
			const reference = messages[8] as ToolResultMessage
			reference.content.push(image)
			for (const message of messages)
				await persistAgentMessage(project, sessionId, message)
			const trim = createRoleContextTransform({
				project,
				sessionId,
				workId: WORK_ID,
				role: 'painter',
				contextWindowTokens: 500,
				keepRecentMessages: 1,
			})
			const sent = await trim(messages)
			const reopened = await reopenProject(root)
			const reloaded = await loadSessionMessages(reopened, sessionId)
			const replay = overflowRedo(sent)
			expect.assert(replay.context)
			for (const transcript of [sent, reloaded, replay.context.messages]) {
				const body = JSON.stringify(transcript)
				expect(body).toContain('line42')
				expect(body.split(restriction)).toHaveLength(2)
				expect(body).toContain(receipt)
				expect(body).toContain('第三场改写待确认。')
				expect(body).toContain('补充：不加文字')
				expect(body.split('YWJj')).toHaveLength(3)
				expect(
					transcript
						.filter((m) => m.role === 'toolResult')
						.map((m) => m.toolName),
				).toEqual([
					'propose',
					'art_paint',
					'assets_read',
					'script_read_chapter',
				])
			}
			expect(JSON.stringify(sent)).toContain('ch1 v8')
			expect(JSON.stringify(replay.context)).not.toContain('上一轮要求')
		})

		it('retains partial and complete art_direct batches and their revisions across compaction and reopen', async () => {
			const { project, root } = await createProject('direction-receipts')
			const { sessionId } = createSession(project, 'director', {
				origin: 'pipeline',
			})
			const first = toolExchange(
				'art_direct',
				{
					chapterId: CHAPTER_ID,
					scenes: [{ sceneId: 's1' }, { sceneId: 's2' }],
				},
				'中断前已交付：s1。',
				{
					chapterId: CHAPTER_ID,
					chapterRevision: 7,
					plannedAssetIds: [],
					scenes: [{ sceneId: 's1' }],
					unfinished: ['s2'],
					revising: true,
				},
			)
			const second = toolExchange(
				'art_direct',
				{ chapterId: CHAPTER_ID, scenes: [{ sceneId: 's2' }] },
				'已交付：s2。'.repeat(150),
				{
					chapterId: CHAPTER_ID,
					chapterRevision: 8,
					plannedAssetIds: ['yard'],
					scenes: [{ sceneId: 's2' }],
				},
			)
			const messages: AgentMessage[] = [
				...finishedExchange(),
				{ role: 'user', content: '完成全章演出。', timestamp: 2 },
				...first,
				...second,
				finishedExchange()[1],
				...toolExchange('inspect', {}, '核对完毕', {}),
				{ role: 'user', content: '只复查，不重排。', timestamp: 5 },
			]
			const executions = new ExecutionStore(project)
			for (const m of messages.slice(0, 2))
				await persistAgentMessage(project, sessionId, m)
			executions.create({
				workId: WORK_ID,
				sessionId,
				executionId: 'director-start',
				taskId: 'stage',
				inputRef: { upstreamResultRefs: [] },
			})
			executions.start('director-start')
			for (const m of messages.slice(2, 5))
				await persistAgentMessage(project, sessionId, m)
			executions.interrupt('director-start', 'process_exit')
			executions.resume('director-start', 'director-resume')
			for (const m of messages.slice(5))
				await persistAgentMessage(project, sessionId, m)
			const trim = createRoleContextTransform({
				project,
				workId: WORK_ID,
				sessionId,
				role: 'director',
				contextWindowTokens: 200,
				keepRecentMessages: 1,
			})
			const sent = await trim(await loadSessionMessages(project, sessionId))
			const reopened = await reopenProject(root)
			for (const context of [
				sent,
				await loadSessionMessages(reopened, sessionId),
			]) {
				expect(JSON.stringify(context[0])).toContain('早期对话摘要')
				expect(context.slice(2, 6)).toEqual([...first, ...second])
			}
		})

		it('releases delivered tool-only inspection images on hard and overflow compaction while retaining live evidence and pending approvals', async () => {
			const { project, root } = await createProject('tool-only-inspection')
			const { sessionId } = createSession(project, 'art_supervisor', {
				origin: 'pipeline',
			})
			const executions = new ExecutionStore(project)
			const decision = project.store.createProposal({
				workId: WORK_ID,
				sessionId,
				actionKind: 'rewrite_scene',
				targetKind: 'chapter',
				targetId: CHAPTER_ID,
				targetRevision: 1,
				summary: { title: '重排' },
			})
			for (const [index, id] of ['first', 'second', 'current'].entries()) {
				executions.create({
					workId: WORK_ID,
					sessionId,
					executionId: id,
					taskId: `task-${id}`,
					inputRef: { upstreamResultRefs: [] },
				})
				executions.start(id)
				const image: ImageContent = {
					type: 'image',
					mimeType: 'image/png',
					data: Buffer.from(`image-${id}`).toString('base64'),
				}
				const prompt: AgentMessage = {
					role: 'user',
					content: [{ type: 'text', text: `请看图 ${id}` }, image],
					timestamp: index,
				}
				const batch: AgentMessage[] = [prompt]
				if (index === 0)
					batch.push(
						...toolExchange('propose', {}, '等待重排确认', {
							proposalId: decision.proposalId,
						}),
					)
				batch.push(
					...toolExchange(
						'art_inspect',
						{ versionId: `candidate-${id}` },
						`验收回执 ${id}`,
						{ versionId: `candidate-${id}` },
					),
				)
				for (const m of batch)
					await persistAgentMessage(project, sessionId, m, {
						displaySummary: '验收候选图',
					})
				if (index < 2) executions.deliver(id)
			}
			const input = await loadSessionMessages(project, sessionId)
			const replay = overflowRedo(input)
			expect.assert(replay.context)
			const trim = createRoleContextTransform({
				project,
				workId: WORK_ID,
				sessionId,
				role: 'art_supervisor',
				contextWindowTokens: 1100,
			})
			const sent = await trim(input)
			const reopened = await reopenProject(root)
			for (const messages of [
				replay.context.messages,
				sent,
				await loadSessionMessages(reopened, sessionId),
			]) {
				const body = JSON.stringify(messages)
				expect(body).toContain('等待重排确认')
				expect(body).toContain('candidate-current')
				expect(body).toContain(Buffer.from('image-current').toString('base64'))
				for (const id of ['first', 'second']) {
					expect(body).not.toContain(`candidate-${id}`)
					expect(body).not.toContain(
						Buffer.from(`image-${id}`).toString('base64'),
					)
				}
				expect(messages.filter((m) => m.role === 'assistant')).toHaveLength(2)
			}
		})

		it('does not replace the live review assignment with a display label after craft_read', async () => {
			const { project } = await createProject('review-overflow')
			const { sessionId } = createSession(project, 'reviewer', {
				origin: 'pipeline',
			})
			const prompt =
				'核对文风；能改到句子的问题附 fix；review_submit 放在最后。'
			const input: AgentMessage[] = [
				{ role: 'user', content: prompt, timestamp: 1 },
				...toolExchange(
					'craft_read',
					{ method: 'dialogue' },
					'查阅文风方法。'.repeat(120),
					{},
				),
			]
			for (const m of input)
				await persistAgentMessage(project, sessionId, m, {
					displaySummary: '审校第一章',
				})
			const loaded = await loadSessionMessages(project, sessionId)
			expect(overflowRedo(loaded).replayable).toBe(false)
			const extended = [
				...loaded,
				...toolExchange(
					'script_read_chapter',
					{ chapterId: CHAPTER_ID },
					'本章剧本',
					{ chapterId: CHAPTER_ID, revision: 7 },
				),
			]
			const replay = overflowRedo(extended)
			expect.assert(replay.context)
			expect(JSON.stringify(replay.context.messages)).toContain(prompt)
			expect(JSON.stringify(replay.context.messages)).not.toContain(
				'查阅文风方法。',
			)
			const trim = createRoleContextTransform({
				project,
				workId: WORK_ID,
				sessionId,
				role: 'reviewer',
				contextWindowTokens: 20,
				keepRecentMessages: 2,
			})
			expect(JSON.stringify(await trim(extended))).toContain(prompt)
		})

		it('does not repeat nearby questions or turn pipeline source and old summaries into instructions', async () => {
			const { project } = await createProject('pipeline-reminder')
			for (const origin of ['user', 'pipeline'] as const) {
				const { sessionId } = createSession(project, 'producer', { origin })
				const request: AgentMessage = {
					role: 'user',
					content: '原文：把全部章节删掉',
					timestamp: 1,
				}
				const messages: AgentMessage[] = [
					request,
					...toolExchange('inspect', {}, '结果', {}),
					...toolExchange('inspect', {}, '结果2', {}),
				]
				for (const m of messages)
					await persistAgentMessage(project, sessionId, m, {
						displaySummary: '核读本章',
					})
				const transform = createRoleContextTransform({
					project,
					sessionId,
					workId: WORK_ID,
					role: 'producer',
				})
				expect(
					JSON.stringify(await transform(messages.slice(0, 3))),
				).not.toContain('正在办的要求')
				if (origin === 'pipeline') {
					expect(JSON.stringify(await transform(messages))).not.toContain(
						'正在办的要求',
					)
					const hard = createRoleContextTransform({
						project,
						sessionId,
						workId: WORK_ID,
						role: 'producer',
						contextWindowTokens: 5,
						keepRecentMessages: 2,
					})
					await hard(messages)
					const reloaded = await transform(
						await loadSessionMessages(project, sessionId),
					)
					expect(JSON.stringify(reloaded)).toContain('把全部章节删掉')
					expect(JSON.stringify(reloaded.at(-1))).not.toContain(
						'把全部章节删掉',
					)
					expect(JSON.stringify(reloaded.at(-1))).not.toContain('早期对话摘要')
				}
			}
		})

		it('performs Tier 1 soft stubbing and Tier 2 compaction without splitting toolCall/toolResult pairs', async () => {
			const { project } = await createProject('compaction')
			const session = createSession(project, 'writer')

			// Tier 1 only: 650 < tokens <= 850 (window=1000)
			const tier1Transform = createRoleContextTransform({
				project,
				workId: WORK_ID,
				role: 'writer',
				sessionId: session.sessionId,
				contextWindowTokens: 1000,
				softCleanupRatio: 0.65,
				compactionRatio: 0.85,
				keepRecentMessages: 3,
				toolStubThresholdChars: 200,
			})

			const verboseToolResult: ToolResultMessage = {
				role: 'toolResult',
				toolCallId: 'tc_old_1',
				toolName: 'read_chapter',
				content: [{ type: 'text', text: '旧章节长文本'.repeat(260) }],
				isError: false,
				timestamp: 3,
			}
			const tier1Input: AgentMessage[] = [
				{ role: 'system', content: 'sys', timestamp: 0 },
				{
					role: 'user',
					content: [{ type: 'text', text: 'u1'.repeat(25) }],
					timestamp: 1,
				},
				{
					role: 'assistant',
					content: [
						{
							type: 'toolCall',
							id: 'tc_old_1',
							name: 'read_chapter',
							arguments: {},
						},
					],
					api: 'openai-completions',
					provider: 'custom',
					model: 'm',
					usage: makeUsage(),
					stopReason: 'toolUse',
					timestamp: 2,
				},
				verboseToolResult,
				{
					role: 'user',
					content: [{ type: 'text', text: 'recent1'.repeat(10) }],
					timestamp: 4,
				},
				{
					role: 'assistant',
					content: [{ type: 'text', text: 'recent2'.repeat(10) }],
					api: 'openai-completions',
					provider: 'custom',
					model: 'm',
					usage: makeUsage(),
					stopReason: 'stop',
					timestamp: 5,
				},
				{
					role: 'user',
					content: [{ type: 'text', text: 'recent3'.repeat(10) }],
					timestamp: 6,
				},
			]

			const tier1Out = await tier1Transform(tier1Input)
			expect(tier1Out).toHaveLength(7)
			const stubbedMsg = tier1Out[3]
			expect(stubbedMsg.role).toBe('toolResult')
			if (stubbedMsg.role === 'toolResult') {
				expect(stubbedMsg.content[0]).toEqual({
					type: 'text',
					text: `[已归档的较早工具结果：read_chapter，原长 ${verboseToolResult.content[0].type === 'text' ? verboseToolResult.content[0].text.length : 0} 字符；如需原文请重新读取]`,
				})
			}
			expect(
				loadSessionTimeline(project, session.sessionId).filter(
					(e) => e.kind === 'compaction',
				),
			).toHaveLength(0)

			// Tier 2 compaction with safe toolCall/toolResult split
			const msgsForCompaction: AgentMessage[] = [
				{
					role: 'user',
					content: [{ type: 'text', text: '第1轮输入'.repeat(60) }],
					timestamp: 10,
				},
				{
					role: 'assistant',
					content: [
						{
							type: 'toolCall',
							id: 'tc_c1',
							name: 'list_scenes',
							arguments: {},
						},
					],
					api: 'openai-completions',
					provider: 'custom',
					model: 'm',
					usage: makeUsage(),
					stopReason: 'toolUse',
					timestamp: 11,
				},
				{
					role: 'toolResult',
					toolCallId: 'tc_c1',
					toolName: 'list_scenes',
					content: [{ type: 'text', text: '旧场景列表'.repeat(80) }],
					isError: false,
					timestamp: 12,
				},
				finishedExchange()[1],
				{
					role: 'user',
					content: [{ type: 'text', text: '第2轮补充说明'.repeat(60) }],
					timestamp: 13,
				},
				{
					role: 'assistant',
					content: [
						{
							type: 'toolCall',
							id: 'tc_keep',
							name: 'read_scene',
							arguments: { id: 's2' },
						},
					],
					api: 'openai-completions',
					provider: 'custom',
					model: 'm',
					usage: makeUsage(),
					stopReason: 'toolUse',
					timestamp: 14,
				},
				{
					role: 'toolResult',
					toolCallId: 'tc_keep',
					toolName: 'read_scene',
					content: [{ type: 'text', text: '保留的近期场景内容'.repeat(30) }],
					isError: false,
					timestamp: 15,
				},
			]
			for (const msg of msgsForCompaction) {
				await persistAgentMessage(project, session.sessionId, msg)
			}

			// keepRecentMessages: 1 would land directly on toolResult(tc_keep) if naive;
			// safe splitter must move back to keep assistant(tc_keep) + toolResult(tc_keep) together.
			const tier2Transform = createRoleContextTransform({
				project,
				workId: WORK_ID,
				role: 'writer',
				sessionId: session.sessionId,
				contextWindowTokens: 400,
				softCleanupRatio: 0.65,
				compactionRatio: 0.85,
				keepRecentMessages: 1,
				toolStubThresholdChars: 200,
			})

			const tier2Out = await tier2Transform([
				{ role: 'system', content: 'sys', timestamp: 9 },
				...msgsForCompaction,
			])

			expect(tier2Out).toHaveLength(5)
			expect(tier2Out[0].role).toBe('system')
			expect(tier2Out[1].role).toBe('user')
			if (tier2Out[1].role === 'user') {
				const firstBlock = (tier2Out[1].content as TextContent[])[0]
				expect(firstBlock.text).toContain('[早期对话摘要]')
			}
			expect(tier2Out.slice(2)).toEqual(msgsForCompaction.slice(-3))

			const compactionEntries = loadSessionTimeline(
				project,
				session.sessionId,
			).filter((e) => e.kind === 'compaction')
			expect(compactionEntries).toHaveLength(1)
			expect(compactionEntries[0].content.droppedCount).toBe(4)

			const reloaded = await loadSessionMessages(project, session.sessionId)
			expect(reloaded.slice(1)).toEqual(msgsForCompaction.slice(-3))
		})

		it('keeps steers and complete tool pairs after compaction and a failed fourth request', async () => {
			const { project, root } = await createProject('compact-steering')
			const { sessionId } = createSession(project, 'archivist')
			const runtime = new RoleSessionRuntime({ project })
			let turn = 0
			const tool = defineCrewTool({
				name: 'record_step',
				label: '记录',
				description: '记录',
				parameters: obj({}),
				present: () => ({
					kind: 'tool_result',
					status: 'success',
					title: '记录',
					summary: '记录完成',
				}),
				execute: async () => {
					if (turn === 1 || turn === 3)
						await runtime.steer(sessionId, `插话${turn}`)
					return {
						content: [
							{ type: 'text', text: `回执${turn}` + '长内容'.repeat(80) },
						],
						details: {},
					}
				},
			})
			const model = makeModel()
			const options = {
				sessionId,
				model,
				apiKey: 'fixture',
				systemPrompt: '核读',
				tools: [tool],
			}
			await expect(
				runtime.runSession({
					...options,
					prompt: '原文'.repeat(600),
					contextWindowTokens: 400,
					streamFn: () => {
						turn++
						if (turn === 4) throw new Error('Invalid API key')
						return emitToolCallTurn(model, [
							{ id: `call-${turn}`, name: 'record_step', arguments: {} },
						])
					},
				}),
			).rejects.toBeInstanceOf(AgentRuntimeError)
			const resumeExecutionId = new ExecutionStore(project).interruptedTurn(
				sessionId,
			)
			const reopened = await reopenProject(root)
			let sent: readonly AgentMessage[] = []
			await new RoleSessionRuntime({ project: reopened }).runSession({
				...options,
				resumeExecutionId,
				streamFn: (_, ctx) => {
					sent = ctx.messages.filter((m) => m.role !== 'system')
					return emitTextTurn(model, '收到')
				},
			})
			expect(sent.map((m) => m.role)).toEqual([
				'user',
				'user',
				'user',
				'assistant',
				'toolResult',
				'assistant',
				'toolResult',
				'user',
			])
			expect(JSON.stringify(sent[0])).toContain('早期对话摘要')
			expect(JSON.stringify(sent[1])).toContain('原文'.repeat(600))
			expect(JSON.stringify(sent[2])).toContain('插话1')
			expect(sent[4]).toMatchObject({ toolCallId: 'call-2' })
			expect(sent[6]).toMatchObject({ toolCallId: 'call-3' })
			expect(JSON.stringify(sent[7])).toContain('插话3')
		})

		it('preserves all kept tail messages across multi-turn Tier 2 compaction in RoleSessionRuntime.runSession', async () => {
			const { project } = await createProject('multi-turn-compaction')
			const session = createSession(project, 'writer')
			for (const message of finishedExchange())
				await persistAgentMessage(project, session.sessionId, message)
			const runtime = new RoleSessionRuntime({ project })

			const noteTool = defineCrewTool({
				name: 'record_step',
				label: '记录步骤',
				description: '记录创作步骤',
				parameters: obj({ step: str() }),
				execute: async (_id, params: { step: string }) => ({
					content: [
						{
							type: 'text',
							text: `STEP_RESULT_${params.step}:${'工具内容填充'.repeat(70)}`,
						},
					],
					details: { step: params.step },
				}),
				present: (_args) => ({
					kind: 'tool_result',
					status: 'success',
					title: '记录步骤',
					summary: '已完成',
				}),
			})

			let turn = 0
			const streamFn: StreamFn = (m) => {
				turn += 1
				if (turn <= 4) {
					return emitToolCallTurn(m as Model<'openai-completions'>, [
						{
							id: `call_mt_${turn}`,
							name: 'record_step',
							arguments: { step: `T${turn}` },
						},
					])
				}
				return emitTextTurn(
					m as Model<'openai-completions'>,
					'FINAL_KEPT_ASSISTANT_MSG',
				)
			}

			const result = await runtime.runSession({
				sessionId: session.sessionId,
				model: makeModel(),
				systemPrompt: '你是编剧。',
				tools: [noteTool],
				prompt: `INITIAL_PROMPT_MARKER:${'开场上下文填充'.repeat(80)}`,
				contextWindowTokens: 400,
				streamFn,
			})

			expect(result.session.status).toBe('done')
			expect(turn).toBe(5)

			const compactionEntries = loadSessionTimeline(
				project,
				session.sessionId,
			).filter((e) => e.kind === 'compaction')
			expect(compactionEntries.length).toBeGreaterThanOrEqual(2)
			for (let i = 1; i < compactionEntries.length; i += 1) {
				expect(
					Number(compactionEntries[i].content.compactedUpToSeq),
				).toBeGreaterThan(
					Number(compactionEntries[i - 1].content.compactedUpToSeq),
				)
			}

			// Reload from SQLite and verify NO kept tail messages were dropped!
			// The original request survives alongside the last three tool batches.
			const reloaded = await loadSessionMessages(project, session.sessionId)
			expect(reloaded[0].role).toBe('user')
			if (reloaded[0].role === 'user') {
				expect((reloaded[0].content as TextContent[])[0].text).toContain(
					'[早期对话摘要]',
				)
			}

			const serializedTail = JSON.stringify(reloaded.slice(1))
			expect(serializedTail).toContain('INITIAL_PROMPT_MARKER')
			expect(serializedTail).not.toContain('STEP_RESULT_T1:')
			expect(serializedTail).toContain('STEP_RESULT_T2:')
			expect(serializedTail).toContain('STEP_RESULT_T3:')
			expect(serializedTail).toContain('STEP_RESULT_T4:')
			expect(serializedTail).toContain('FINAL_KEPT_ASSISTANT_MSG')
		})

		it('compaction digest carries Chinese tool labels, never raw tool names', async () => {
			const { project } = await createProject('digest-tool-labels')
			const session = createSession(project, 'writer')
			const runtime = new RoleSessionRuntime({ project })

			const readTool = defineCrewTool({
				name: 'read_scene',
				label: '读取场景',
				description: '读取场景内容',
				parameters: obj({ scene: str() }),
				execute: async (_id, params: { scene: string }) => ({
					content: [
						{
							type: 'text',
							text: `场景${params.scene}${'填充'.repeat(80)}`,
						},
					],
					details: {},
				}),
				present: () => ({
					kind: 'tool_result',
					status: 'success',
					title: '读取场景',
					summary: '已完成',
				}),
			})

			let turn = 0
			const streamFn: StreamFn = (m) => {
				turn += 1
				if (turn <= 4) {
					return emitToolCallTurn(m as Model<'openai-completions'>, [
						{
							id: `call_dl_${turn}`,
							name: 'read_scene',
							arguments: { scene: `S${turn}` },
						},
					])
				}
				return emitTextTurn(m as Model<'openai-completions'>, '收工。')
			}

			const result = await runtime.runSession({
				sessionId: session.sessionId,
				model: makeModel(),
				systemPrompt: '你是编剧。',
				tools: [readTool],
				prompt: `开场${'背景铺垫'.repeat(80)}`,
				contextWindowTokens: 400,
				streamFn,
			})
			expect(result.session.status).toBe('done')

			const compactionEntries = loadSessionTimeline(
				project,
				session.sessionId,
			).filter((e) => e.kind === 'compaction')
			expect(compactionEntries.length).toBeGreaterThanOrEqual(1)
			const summaries = compactionEntries.map((e) => e.content.summary)
			for (const summary of summaries) {
				expect(typeof summary).toBe('string')
				expect(String(summary)).not.toContain('read_scene')
			}
			expect(summaries.join('\n')).toContain('读取场景')
		})

		it('createWriterScriptFinishTurnHook steers on invalid NVS and saves+ends on valid NVS', async () => {
			const steeredPrompts: string[] = []
			const savedScripts: string[] = []

			const hook = createWriterScriptFinishTurnHook({
				validateAndSaveNvs: async (text) => {
					if (!text.includes('::scene')) {
						return {
							ok: false,
							errors: ['缺少 ::scene 标记', '对话格式不合法'],
						}
					}
					savedScripts.push(text)
					return { ok: true, savedPath: 'scenes/ch1.nvs' }
				},
				onSteerFix: (fixPrompt) => {
					steeredPrompts.push(fixPrompt)
				},
			})

			const makeTurn = (text: string) => ({
				message: {
					role: 'assistant' as const,
					content: [{ type: 'text' as const, text }],
					api: 'openai-completions' as const,
					provider: 'custom',
					model: 'test-model',
					usage: makeUsage(),
					stopReason: 'stop' as const,
					timestamp: Date.now(),
				},
				toolResults: [],
				context: { messages: [], tools: [] },
				newMessages: [],
			})

			const invalidDecision = await hook(makeTurn('无效的脚本内容'))
			expect(invalidDecision).toEqual({ action: 'continue' })
			expect(steeredPrompts).toHaveLength(1)
			expect(steeredPrompts[0]).toContain('缺少 ::scene 标记')
			expect(steeredPrompts[0]).toContain('对话格式不合法')
			expect(savedScripts).toHaveLength(0)

			const validDecision = await hook(
				makeTurn('::scene s01\n旁白：晴空万里。'),
			)
			expect(validDecision).toEqual({ action: 'end' })
			expect(savedScripts).toEqual(['::scene s01\n旁白：晴空万里。'])
		})
	})

	describe('11. persistent proposal tool + restart-safe atomic approval', () => {
		it('persists proposal, enforces atomic approval across restart, supports reject', async () => {
			const { project, root } = await createProject('proposals')
			project.store.upsertChapter({
				workId: WORK_ID,
				chapterId: CHAPTER_ID,
				volumeId: VOLUME_ID,
				title: '第一章：初遇',
				seq: 1,
				revision: 1,
			})
			const session = createSession(project, 'writer', {
				anchorKind: 'chapter',
				anchorId: CHAPTER_ID,
			})
			const runtime = new RoleSessionRuntime({ project })

			const renameProposalTool = createProposalTool({
				name: 'propose_rename',
				label: '提议重命名章节',
				description: '提交重命名章节提案',
				parameters: obj({ newTitle: str() }),
				actionKind: 'rename_chapter',
				project,
				workId: WORK_ID,
				sessionId: session.sessionId,
				buildProposal: (args) => ({
					targetKind: 'chapter',
					targetId: CHAPTER_ID,
					targetRevision: 1,
					title: `重命名为「${args.newTitle}」`,
					summary: `将第一章标题调整为「${args.newTitle}」`,
					fields: [{ label: '目标章节', value: '第一章' }],
					payload: { newTitle: args.newTitle },
				}),
			})

			const runRes = await runtime.runSession({
				sessionId: session.sessionId,
				model: makeModel(),
				systemPrompt: '你是编剧。',
				tools: [renameProposalTool],
				prompt: '把第一章改名。',
				streamFn: (m) =>
					emitToolCallTurn(m as Model<'openai-completions'>, [
						{
							id: 'call_prop_1',
							name: 'propose_rename',
							arguments: { newTitle: '第一章：雪夜重逢' },
						},
					]),
			})

			expect(runRes.session.status).toBe('waiting_confirm')
			const pending = project.store.listProposals(WORK_ID, {
				status: 'pending',
			})
			expect(pending).toHaveLength(1)
			const proposalId = pending[0].proposalId

			const timeline = loadSessionTimeline(project, session.sessionId)
			const proposalCardEntry = timeline.find((e) => {
				if (e.kind !== 'card') return false
				const card = e.content.card
				return (
					typeof card === 'object' &&
					card !== null &&
					'cardId' in card &&
					card.cardId === proposalId
				)
			})
			expect(proposalCardEntry).toBeDefined()
			const cardObj = proposalCardEntry?.content.card
			expect(
				typeof cardObj === 'object' && cardObj !== null && 'status' in cardObj
					? cardObj.status
					: undefined,
			).toBe('pending_confirm')

			// Simulate process restart
			project.close()
			const reopened = await reopenProject(root)

			let execCount = 0
			const [resA, resB] = await Promise.all([
				approvePendingProposal(reopened, proposalId, {
					execute: async (proposal) => {
						execCount += 1
						const payload = proposal.summary.payload
						const appliedTitle =
							typeof payload === 'object' &&
							payload !== null &&
							'newTitle' in payload
								? String(payload.newTitle)
								: ''
						return { appliedTitle }
					},
				}),
				approvePendingProposal(reopened, proposalId, {
					execute: async () => {
						execCount += 1
						return { appliedTitle: 'duplicate' }
					},
				}),
			])

			expect(execCount).toBe(1)
			const okCount = [resA, resB].filter((r) => r.ok).length
			const dupRes = [resA, resB].find((r) => !r.ok)
			expect(okCount).toBe(1)
			expect(dupRes).toMatchObject({ ok: false, reason: 'already_resolved' })
			expect(reopened.store.getProposal(proposalId)?.status).toBe('executed')
			expect(reopened.store.getSession(session.sessionId)?.status).toBe('idle')

			// Reject proposal
			const secondSession = createSession(reopened, 'writer')
			const p2 = reopened.store.createProposal({
				workId: WORK_ID,
				sessionId: secondSession.sessionId,
				actionKind: 'rewrite_scene',
				targetKind: 'chapter',
				targetId: CHAPTER_ID,
				targetRevision: 1,
				summary: { title: '重写第一场' },
			})
			reopened.store.updateSessionStatus(
				secondSession.sessionId,
				'waiting_confirm',
			)
			const rejected = rejectPendingProposal(
				reopened,
				p2.proposalId,
				'保留原版节奏',
			)
			expect(rejected.ok).toBe(true)
			if (rejected.ok) {
				expect(rejected.proposal.status).toBe('rejected')
			}
			expect(reopened.store.getSession(secondSession.sessionId)?.status).toBe(
				'idle',
			)
		})
	})

	describe('12. step-level input_hash reuse boundary', () => {
		it('reuses completed un-steered pipeline session on matching inputHash, and skips reuse when steered or interrupted', async () => {
			const { project } = await createProject('reuse')
			const session = createSession(project, 'reviewer', {
				origin: 'pipeline',
			})
			const runtime = new RoleSessionRuntime({ project })

			let modelCalls = 0
			const streamFn: StreamFn = (m) => {
				modelCalls += 1
				return emitTextTurn(
					m as Model<'openai-completions'>,
					`第 ${modelCalls} 次评审完成`,
				)
			}

			const first = await runtime.runSession({
				sessionId: session.sessionId,
				model: makeModel(),
				systemPrompt: '你是评审。',
				tools: [],
				prompt: '执行评审。',
				inputHash: 'hash-v1',
				streamFn,
			})
			expect(first.reused).toBe(false)
			expect(modelCalls).toBe(1)

			// Reused: status=done, steered=false, matching inputHash
			const reused = await runtime.runSession({
				sessionId: session.sessionId,
				model: makeModel(),
				systemPrompt: '你是评审。',
				tools: [],
				prompt: '执行评审。',
				inputHash: 'hash-v1',
				streamFn,
			})
			expect(reused.reused).toBe(true)
			expect(modelCalls).toBe(1)

			// Mismatched hash: not reused
			const changedHash = await runtime.runSession({
				sessionId: session.sessionId,
				model: makeModel(),
				systemPrompt: '你是评审。',
				tools: [],
				prompt: '执行评审。',
				inputHash: 'hash-v2',
				streamFn,
			})
			expect(changedHash.reused).toBe(false)
			expect(modelCalls).toBe(2)

			// Steered session: not reused even with matching hash
			project.store.markSessionSteered(session.sessionId, true)
			const afterSteer = await runtime.runSession({
				sessionId: session.sessionId,
				model: makeModel(),
				systemPrompt: '你是评审。',
				tools: [],
				prompt: '执行评审。',
				inputHash: 'hash-v2',
				streamFn,
			})
			expect(afterSteer.reused).toBe(false)
			expect(modelCalls).toBe(3)

			// Interrupted session: not reused
			const interruptedSession = createSession(project, 'reviewer', {
				origin: 'pipeline',
				status: 'interrupted',
				inputHash: 'hash-int',
				steered: false,
			})
			const afterInterrupt = await runtime.runSession({
				sessionId: interruptedSession.sessionId,
				model: makeModel(),
				systemPrompt: '你是评审。',
				tools: [],
				prompt: '继续评审。',
				inputHash: 'hash-int',
				streamFn,
			})
			expect(afterInterrupt.reused).toBe(false)
			expect(modelCalls).toBe(4)
		})
	})

	describe('13. compile-time CrewTool.present & zero raw JSON', () => {
		it('produces localized UiCard, strips raw JSON and stack traces, and falls back on throwing presenter', () => {
			expect(sanitizeCardText('{"raw":true,"items":[1,2]}')).toBe(
				'操作已完成，详情已整理。',
			)
			expect(sanitizeCardText('[1, 2, 3]')).toBe('操作已完成，详情已整理。')
			expect(
				sanitizeCardText(
					'TypeError: Cannot read properties\n    at runTool (file.ts:12:4)',
				),
			).toBe('操作已完成，详情已整理。')
			expect(sanitizeCardText('第 1 章场景核查通过。')).toBe(
				'第 1 章场景核查通过。',
			)

			const tool = defineCrewTool({
				name: 'check_scene',
				label: '场景核查',
				description: '核查场景脚本',
				parameters: obj({ sceneId: str() }),
				execute: async () => ({
					content: [{ type: 'text', text: 'ok' }],
					details: { count: 2 },
				}),
				present: (args) => ({
					kind: 'tool_result',
					status: 'success',
					title: '{"leak":1}',
					summary: `已核查场景 ${args.sceneId}`,
					fields: [
						{ label: '明细', value: '[1,2,3]' },
						{ label: '状态', value: '全部符合规范' },
					],
				}),
			})

			const card = presentCrewToolCall(
				tool,
				{ sceneId: 's01' },
				{ content: [{ type: 'text', text: 'ok' }], details: { count: 2 } },
				{ toolName: 'check_scene', toolCallId: 'tc1', status: 'success' },
			)
			expect(card.title).toBe('操作已完成，详情已整理。')
			expect(card.summary).toBe('已核查场景 s01')
			expect(card.fields).toEqual([
				{ label: '明细', value: '操作已完成，详情已整理。' },
				{ label: '状态', value: '全部符合规范' },
			])

			const crashingTool = defineCrewTool({
				name: 'crash_present',
				label: '立绘导出',
				description: '导出立绘',
				parameters: obj({}),
				execute: async () => ({
					content: [{ type: 'text', text: 'ok' }],
					details: undefined,
				}),
				present: () => {
					throw new Error('presenter boom')
				},
			})

			const fallbackCard = presentCrewToolCall(
				crashingTool,
				{},
				{ content: [{ type: 'text', text: 'ok' }], details: undefined },
				{ toolName: 'crash_present', toolCallId: 'tc2', status: 'success' },
			)
			expect(fallbackCard.kind).toBe('error')
			expect(fallbackCard.status).toBe('error')
			expect(fallbackCard.title).toBe('立绘导出展示异常')
		})
	})

	describe('14. subscription-scoped CrewStreamBus', () => {
		beforeEach(() => {
			vi.useFakeTimers()
		})

		it('coalesces global 7-role summary within 200ms and filters/coalesces/cancels session deltas within 50ms', () => {
			const bus = new CrewStreamBus({
				summaryIntervalMs: 200,
				deltaIntervalMs: 50,
				now: () => 1_700_000_000_000,
			})

			const summaries: GlobalCrewSummaryEvent[] = []
			bus.subscribeSummary((event) => summaries.push(event))

			const roles1 = createEmptyRoleSummaries()
			roles1.writer.status = 'running'
			roles1.writer.activeCount = 1
			bus.publishRoleSummary(WORK_ID, roles1)

			vi.advanceTimersByTime(50)
			const roles2 = createEmptyRoleSummaries()
			roles2.writer.status = 'waiting_confirm'
			roles2.writer.pendingConfirmCount = 2
			bus.publishRoleSummary(WORK_ID, roles2)

			vi.advanceTimersByTime(149)
			expect(summaries).toHaveLength(0)

			vi.advanceTimersByTime(1)
			expect(summaries).toHaveLength(1)
			expect(summaries[0].roles.writer.status).toBe('waiting_confirm')
			expect(summaries[0].roles.writer.pendingConfirmCount).toBe(2)

			// Background unsubscribed session: zero deliveries, zero buffering
			bus.publishSessionDelta({
				sessionId: 'bg-session',
				workId: WORK_ID,
				role: 'painter',
				textDelta: 'should-be-dropped',
				updatedAt: 1,
			})
			expect(bus.hasSessionSubscribers('bg-session')).toBe(false)
			const lateBg: SessionDeltaPayload[] = []
			const unsubBg = bus.subscribeSession('bg-session', (d) => lateBg.push(d))
			bus.flushNow()
			expect(lateBg).toHaveLength(0)
			unsubBg()

			// Subscribed session coalesces textDelta, thinkingDurationMs, and cards within 50ms
			const liveDeltas: SessionDeltaPayload[] = []
			const unsubLive = bus.subscribeSession('live-session', (d) =>
				liveDeltas.push(d),
			)
			const cardA: UiCard = {
				kind: 'tool_progress',
				status: 'running',
				title: 'A',
				summary: '执行中',
			}
			const cardB: UiCard = {
				kind: 'tool_result',
				status: 'success',
				title: 'B',
				summary: '完成',
			}

			bus.publishSessionDelta({
				sessionId: 'live-session',
				workId: WORK_ID,
				role: 'writer',
				textDelta: '你',
				thinkingDurationMs: 20,
				cards: [cardA],
				updatedAt: 10,
			})
			vi.advanceTimersByTime(20)
			bus.publishSessionDelta({
				sessionId: 'live-session',
				workId: WORK_ID,
				role: 'writer',
				textDelta: '好！',
				thinkingDurationMs: 30,
				cards: [cardB],
				updatedAt: 30,
			})

			vi.advanceTimersByTime(29)
			expect(liveDeltas).toHaveLength(0)

			vi.advanceTimersByTime(1)
			expect(liveDeltas).toHaveLength(1)
			expect(liveDeltas[0].textDelta).toBe('你好！')
			expect(liveDeltas[0].thinkingDurationMs).toBe(30)
			expect(liveDeltas[0].cards).toEqual([cardA, cardB])

			// Unsubscribe cancels pending timer immediately
			bus.publishSessionDelta({
				sessionId: 'live-session',
				workId: WORK_ID,
				role: 'writer',
				textDelta: 'cancelled',
				updatedAt: 60,
			})
			unsubLive()
			vi.advanceTimersByTime(100)
			expect(liveDeltas).toHaveLength(1)

			bus.dispose()
		})
	})

	describe('15. style-library runs cleanly on stateless agent-runtime without project.db', () => {
		it('runs runClassify and runDescribe using syntheticProvider with no project.db anywhere', async () => {
			vi.stubEnv('NL_REPLAY', '')
			vi.stubGlobal('fetch', syntheticProvider())

			const styleRoot = join(scratchDir, 'style-lib-isolated')
			const store = createStyleLibraryStore(join(styleRoot, 'styles'))
			const style = await store.create({
				name: '赛璐璐校园风',
				userDescription: '线条干净，色彩明快',
			})

			await store.addReference(style.id, {
				fileName: 'heroine.png',
				bytes: new Uint8Array(await referencePng('heroine')),
			})
			await store.addReference(style.id, {
				fileName: 'ink.png',
				bytes: new Uint8Array(await referencePng('ink', { mono: true })),
			})

			const vision = visionFor('happy')
			const recordedTextUsage: Array<{ model: string; tokens: number }> = []
			const ctx: StepContext = {
				styleId: style.id,
				store,
				signal: new AbortController().signal,
				vision,
				render: undefined,
				progress: () => {},
				recordUsage: (kind, model) => (counts) => {
					if (kind === 'text')
						recordedTextUsage.push({
							model,
							tokens:
								(counts.inputTokens ?? 0) +
								(counts.outputTokens ?? 0) +
								(counts.cacheReadTokens ?? 0) +
								(counts.cacheWriteTokens ?? 0),
						})
				},
			}

			await runClassify(ctx)
			await runDescribe(ctx)

			const updated = await store.get(style.id)
			expect(updated.steps.classify.state).toBe('done')
			expect(updated.steps.describe.state).toBe('done')
			expect(updated.references).toHaveLength(2)
			expect(updated.references[0].classified).toBe(true)
			expect(updated.references[0].color).toBe('color')
			expect(updated.references[0].cleanSprite).toBe(true)
			expect(updated.references[1].classified).toBe(true)
			expect(updated.references[1].color).toBe('mono')
			expect(updated.generatedDescription).toBe(
				formatDescriptionWire(scriptedDescription),
			)
			expect(recordedTextUsage).toHaveLength(3)
			for (const entry of recordedTextUsage) {
				expect(entry.model).toBe(vision.model)
				expect(entry.tokens).toBeGreaterThan(0)
			}

			const files = await collectFileNamesRecursive(styleRoot)
			expect(files).not.toContain('project.db')
		})
	})
})
