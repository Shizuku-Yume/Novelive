import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type Model,
	type TextContent,
	type ToolCall,
	type Usage,
} from '@earendil-works/pi-ai'
import { int, obj, str } from '@earendil-works/pi-schema'
import { formatVersion, projectFiles } from '@novelive/format/model'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
	AgentRuntimeError,
	approvePendingProposal,
	loadSessionMessages,
	loadSessionTimeline,
	persistAgentMessage,
	persistUiCard,
	RoleSessionRuntime,
	type UiCard,
} from '../../packages/creator/src/agent-runtime'
import {
	type CrewCommandHandlers,
	createCrewAppRuntime,
} from '../../packages/creator/src/app'
import type { EventEnvelope } from '../../packages/creator/src/contract'
import {
	type ArtImageEngine,
	assembleRoleTools,
	assertHonestProvenance,
	assertRoleToolAllowed,
	assertRoleWriteAllowed,
	ConcurrentAssetPool,
	type CrewConfigLike,
	CrewWorkflowScheduler,
	evaluateWorkflowPlan,
	findOrCreateAssetSessions,
	insertPauseCheckpoint,
	listClearedGates,
	patchWorkflowPlanStep,
	RoleBoundaryError,
	type SchedulerEvent,
	setWorkflowBatchingMode,
} from '../../packages/creator/src/crew'
import {
	assetLockKey,
	type CrewRole,
	DOMAIN_CORE_TABLES,
	DomainProject,
	getAssetCandidate,
	listAssetCandidates,
	type ProposalRecord,
	registerPainterCandidate,
} from '../../packages/creator/src/domain'
import {
	bootstrapCrewProject,
	checkBootstrapModelReadiness,
} from '../../packages/creator/src/import/bootstrap'
import { createReplayFetch } from '../../packages/creator/src/replay'
import { runClassify } from '../../packages/creator/src/style-library/analysis/classify'
import { runDescribe } from '../../packages/creator/src/style-library/analysis/describe'
import { createStyleLibraryStore } from '../../packages/creator/src/style-library/store'
import type { StepContext } from '../../packages/creator/src/style-library/types'
import {
	formatDescriptionWire,
	runnerReferenceKeys,
} from '../fixtures/cassettes/style-library/fixture'
import { referencePng } from '../fixtures/cassettes/style-library/images'
import {
	scriptedDescription,
	visionFor,
} from '../fixtures/cassettes/style-library/provider'
import {
	prepareVisualResult,
	proposalInput,
	resolvePendingGate,
} from '../fixtures/crew-decisions'
import { kernelSse, kernelSseTurn, textSse } from '../fixtures/kernel-sse'
import { collectDtoStrings, type Jsonish, scanDtoForLeaks } from './leak-scan'

// Deterministic 4-byte sceneId generator ONLY when enabled for W2(1) record+strict replay.
let deterministicSceneBytesEnabled = false
let deterministicSceneSeq = 0

vi.mock('node:crypto', async (importOriginal) => {
	const actual = await importOriginal<typeof import('node:crypto')>()
	return {
		...actual,
		randomBytes(size: number): Buffer {
			if (deterministicSceneBytesEnabled && size === 4) {
				deterministicSceneSeq += 1
				const buf = Buffer.alloc(4)
				buf.writeUInt32BE(0xa000_0000 + deterministicSceneSeq, 0)
				return buf
			}
			return actual.randomBytes(size)
		},
	}
})

const FIXED_WORK_ID = '11111111-2222-4333-8444-555555555555'

const SAMPLE_TWO_CHAPTER_TXT = `第一章 雨夜初遇

【作者注】这是一条不应进入剧本正文的章节附注，应剥离到 .notes.txt。

夜色沉沉，细雨敲打着旧校舍的玻璃窗。爱丽丝站在走廊尽头，手里提着一盏微弱的提灯。

“你终于来了。”爱丽丝轻声说道。

第二章 晨光启程

清晨的阳光洒满庭院，风吹过古老的钟楼。

爱丽丝收起地图，与伙伴一同踏上旅途。
`

const SAMPLE_TWO_CHAPTER_MD = `# 第一章 雨夜初遇

夜色沉沉，细雨敲打着旧校舍的玻璃窗。

# 第二章 晨光启程

清晨的阳光洒满庭院，钟声回荡。
`

function makeModel(
	id = 'w2-main-model',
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

function passFixture(
	model: Parameters<StreamFn>[0],
	context: Parameters<StreamFn>[1],
	chapterId: string,
) {
	if (context.messages.some((m) => m.role === 'toolResult'))
		return emitTextTurn(model as Model<'openai-completions'>, '审校完成')
	return emitToolCallTurn(model as Model<'openai-completions'>, [
		{
			id: 'review-' + chapterId,
			name: 'review_submit',
			arguments: {
				chapterId,
				verdict: 'pass',
				summary: '已核对原文与剧本。',
				issues: [],
			},
		},
	])
}
function directFixture(
	model: Parameters<StreamFn>[0],
	context: Parameters<StreamFn>[1],
	chapterId: string,
) {
	const results = context.messages.filter((m) => m.role === 'toolResult')
	if (!results.length)
		return emitToolCallTurn(model as Model<'openai-completions'>, [
			{
				id: 'read-' + chapterId,
				name: 'script_read_chapter',
				arguments: { chapterId },
			},
		])
	const sceneId = JSON.stringify(results[0].content).match(
		/--- 场景 ([0-9a-f]{8})/,
	)?.[1]
	if (!sceneId) throw new Error('没有拿到待调度的场景。')
	if (results.length === 1)
		return emitToolCallTurn(model as Model<'openai-completions'>, [
			{
				id: 'direct-' + chapterId,
				name: 'art_direct',
				arguments: {
					chapterId,
					scenes: [{ sceneId, directives: [], newAssets: [], merges: {} }],
				},
			},
		])
	return emitTextTurn(model as Model<'openai-completions'>, '导演调度完成。')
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

let cachedPortraitPng: Promise<Buffer> | undefined
let cachedLandscapePng: Promise<Buffer> | undefined

function getValidPortraitPng(): Promise<Buffer> {
	if (!cachedPortraitPng) {
		const width = 1024
		const height = 1536
		const raw = Buffer.alloc(width * height * 4, 0)
		for (let y = 200; y < 1336; y += 1) {
			for (let x = 200; x < 824; x += 1) {
				const offset = (y * width + x) * 4
				raw[offset] = 72
				raw[offset + 1] = 132
				raw[offset + 2] = 214
				raw[offset + 3] = 255
			}
		}
		cachedPortraitPng = sharp(raw, {
			raw: { width, height, channels: 4 },
		})
			.png()
			.toBuffer()
	}
	return cachedPortraitPng
}

function getValidLandscapePng(): Promise<Buffer> {
	if (!cachedLandscapePng) {
		const width = 1920
		const height = 1080
		const raw = Buffer.alloc(width * height * 3)
		for (let i = 0; i < width * height; i += 1) {
			const offset = i * 3
			raw[offset] = 24
			raw[offset + 1] = 36
			raw[offset + 2] = 64
		}
		for (let y = 160; y < 920; y += 1) {
			for (let x = 320; x < 1600; x += 1) {
				const offset = (y * width + x) * 3
				raw[offset] = 180
				raw[offset + 1] = 196
				raw[offset + 2] = 224
			}
		}
		cachedLandscapePng = sharp(raw, {
			raw: { width, height, channels: 3 },
		})
			.png()
			.toBuffer()
	}
	return cachedLandscapePng
}

function createSyntheticImageEngine(
	calls: Array<{ transparent: boolean; width: number; height: number }> = [],
): ArtImageEngine {
	return {
		postprocessEnabled: false,
		async renderImage(req) {
			calls.push({
				transparent: req.transparent,
				width: req.width,
				height: req.height,
			})
			const bytes = req.transparent
				? await getValidPortraitPng()
				: await getValidLandscapePng()
			return {
				bytes,
				mimeType: 'image/png',
			}
		},
	}
}

function makeReadyCrewConfig(options?: {
	withVision?: boolean
}): CrewConfigLike {
	return {
		providers: [
			{
				id: 'p-main',
				name: 'Main Relay',
				baseUrl: 'https://relay.invalid/v1',
				format: 'openai-completions',
				compat: 'openai',
				models: [
					{
						id: 'text-main',
						name: 'Text Main',
						kind: 'text',
						vision: options?.withVision ?? true,
					},
					{
						id: 'img-gen',
						name: 'Image Gen',
						kind: 'image',
					},
				],
			},
		],
		assignments: {
			main: { providerId: 'p-main', modelId: 'text-main' },
			image: { providerId: 'p-main', modelId: 'img-gen' },
		},
	}
}

function assertNoRawJsonInCards(project: DomainProject, workId: string): void {
	const sessions = project.store.listSessions(workId)
	for (const session of sessions) {
		const timeline = loadSessionTimeline(project, session.sessionId)
		for (const entry of timeline) {
			if (entry.kind !== 'card') continue
			const card = entry.content.card as UiCard | undefined
			if (!card) continue
			const texts = [
				card.title,
				card.summary,
				...(card.fields ?? []).map((f) => `${f.label}:${f.value}`),
			]
			for (const text of texts) {
				expect(text.trim().startsWith('{')).toBe(false)
				expect(text.trim().startsWith('[')).toBe(false)
				expect(text).not.toMatch(/\b(?:ENOENT|EACCES|SQLITE_\w+|TypeError)\b/)
			}
		}
	}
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

function flattenRequestMessages(body: {
	messages?: Array<{
		role?: string
		content?: unknown
		tool_calls?: Array<{ function?: { name?: string; arguments?: string } }>
	}>
}): {
	systemText: string
	lastUserText: string
	toolMessages: string[]
	allText: string
} {
	const messages = body.messages ?? []
	const extractText = (content: unknown): string => {
		if (typeof content === 'string') return content
		if (!Array.isArray(content)) return ''
		return content
			.map((block) => {
				if (
					typeof block === 'object' &&
					block !== null &&
					'type' in block &&
					block.type === 'text' &&
					'text' in block &&
					typeof block.text === 'string'
				) {
					return block.text
				}
				return ''
			})
			.filter(Boolean)
			.join('\n')
	}

	const systemText = messages
		.filter((m) => m.role === 'system')
		.map((m) => extractText(m.content))
		.join('\n')
	const userMessages = messages
		.filter((m) => m.role === 'user')
		.map((m) => extractText(m.content))
	const toolMessages = messages
		.slice(messages.findLastIndex((m) => m.role === 'user') + 1)
		.filter((m) => m.role === 'tool')
		.map((m) => extractText(m.content))
	const allText = messages.map((m) => extractText(m.content)).join('\n')

	return {
		systemText,
		lastUserText: userMessages.at(-1) ?? '',
		toolMessages,
		allText,
	}
}

describe('agent-crew W2 end-to-end integration suite', () => {
	let scratchDir = ''
	const openProjects: DomainProject[] = []

	beforeEach(async () => {
		vi.stubEnv('NL_REPLAY', '')
		deterministicSceneBytesEnabled = false
		deterministicSceneSeq = 0
		scratchDir = await mkdtemp(join(tmpdir(), 'ac07-w2-'))
	})

	afterEach(async () => {
		deterministicSceneBytesEnabled = false
		for (const project of openProjects.splice(0, openProjects.length)) {
			try {
				project.close()
			} catch {
				// Ignore already-closed projects
			}
		}
		vi.unstubAllEnvs()
		vi.unstubAllGlobals()
		if (scratchDir) {
			await rm(scratchDir, { recursive: true, force: true })
		}
	})

	async function bootstrapFromText(
		name: string,
		options?: {
			workId?: string
			title?: string
			preset?: 'default' | 'full_auto'
			content?: string
			format?: 'txt' | 'md'
		},
	) {
		const sourceExt = options?.format ?? 'txt'
		const sourcePath = join(scratchDir, `${name}.${sourceExt}`)
		const folder = join(scratchDir, `${name}-projects`)
		const content =
			options?.content ??
			(sourceExt === 'md' ? SAMPLE_TWO_CHAPTER_MD : SAMPLE_TWO_CHAPTER_TXT)
		await writeFile(sourcePath, content, 'utf8')
		const res = await bootstrapCrewProject({
			sourcePath,
			folder,
			projectDirName: name,
			title: options?.title ?? `测试作品_${name}`,
			workId: options?.workId ?? FIXED_WORK_ID,
			preset: options?.preset ?? 'default',
			config: makeReadyCrewConfig({ withVision: true }),
		})
		if (!res.ok) {
			throw new Error(`bootstrapCrewProject failed: ${res.userMessage}`)
		}
		openProjects.push(res.project)
		return res
	}

	describe('Scenario 0: bootstrap readiness, clean project.db schema, single-slot queue & hard stop, and honest provenance', () => {
		it('blocks incomplete model config without creating files, warns when vision model missing, and creates clean project.db with notes stripped', async () => {
			// 1. Empty config fails up front with Chinese guidance pointing to settings.models
			const emptyCheck = checkBootstrapModelReadiness(undefined)
			expect(emptyCheck.ready).toBe(false)
			expect(emptyCheck.redirectTarget).toBe('settings.models')
			expect(emptyCheck.summary).toContain('设置 → 模型')
			expect(emptyCheck.blockingIssues.length).toBeGreaterThanOrEqual(2)
			for (const issue of emptyCheck.blockingIssues) {
				expect(issue.redirectTarget).toBe('settings.models')
				expect(issue.message).toContain('设置 → 模型')
			}

			// bootstrapCrewProject creates ZERO files when model readiness fails
			const sourcePath = join(scratchDir, 'novel.txt')
			await writeFile(sourcePath, SAMPLE_TWO_CHAPTER_TXT, 'utf8')
			const blockedFolder = join(scratchDir, 'blocked-folder')
			await mkdir(blockedFolder, { recursive: true })
			const blockedRes = await bootstrapCrewProject({
				sourcePath,
				folder: blockedFolder,
				projectDirName: 'should-not-exist',
				config: {},
			})
			expect(blockedRes.ok).toBe(false)
			if (!blockedRes.ok) {
				expect(blockedRes.reason).toBe('models_not_configured')
				expect(blockedRes.userMessage).toContain('设置 → 模型')
			}
			expect(await readdir(blockedFolder)).toEqual([])

			// 2. Missing vision model produces warning with canSkipSupervisor: true
			const noVisionConfig = makeReadyCrewConfig({ withVision: false })
			const warnCheck = checkBootstrapModelReadiness(noVisionConfig)
			expect(warnCheck.ready).toBe(true)
			expect(warnCheck.warnings).toHaveLength(1)
			expect(warnCheck.warnings[0].role).toBe('art_supervisor')
			expect(warnCheck.warnings[0].canSkipSupervisor).toBe(true)

			// 3. Bootstrap TXT (notes stripped) and Markdown into clean DomainProject
			const txtBoot = await bootstrapFromText('txt-clean', { format: 'txt' })
			const mdBoot = await bootstrapFromText('md-clean', {
				format: 'md',
				workId: '22222222-2222-4333-8444-555555555555',
			})
			expect(txtBoot.format).toBe('txt')
			expect(mdBoot.format).toBe('md')

			// Verify notes stripped from ch0001.txt into ch0001.notes.txt
			const ch1Text = (
				await txtBoot.project.readFile(projectFiles.chapterText('ch0001'))
			).toString('utf8')
			const ch1Notes = (
				await txtBoot.project.readFile(projectFiles.chapterNotes('ch0001'))
			).toString('utf8')
			expect(ch1Text).not.toContain('不应进入剧本正文的章节附注')
			expect(ch1Notes).toContain('不应进入剧本正文的章节附注')

			// Verify clean single-version tables only (no legacy tables)
			const tableRows = txtBoot.project.database
				.prepare(
					"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
				)
				.all() as Array<{ name: string }>
			const tableNames = tableRows.map((row) => row.name)
			for (const coreTable of DOMAIN_CORE_TABLES) {
				expect(tableNames).toContain(coreTable)
			}
			expect(tableNames).toContain('source_paragraph')
			for (const legacyTable of [
				'agent_run',
				'agent_event',
				'trace_image',
				'run',
				'run_step',
				'task',
				'task_dep',
				'visual_card',
				'visual_candidate',
				'visual_note',
				'visual_current',
				'preparation_state',
				'resynthesis_job',
			]) {
				expect(tableNames).not.toContain(legacyTable)
			}

			// Verify default workflow plan gates & initial anchor sessions
			const ch1Plan = evaluateWorkflowPlan(txtBoot.project, {
				workId: txtBoot.workId,
				volumeId: txtBoot.volumeId,
				chapterId: 'ch0001',
				chapterSeq: 1,
			})
			expect(ch1Plan.stepMap.outline?.gate).toBe('manual')
			expect(ch1Plan.stepMap.first_chapter_visual?.gate).toBe('manual')
			expect(ch1Plan.stepMap.ch1_playtest?.gate).toBe('manual')
			expect(ch1Plan.stepMap.chapter_write?.gate).toBe('auto')
			expect(ch1Plan.stepMap.chapter_review?.gate).toBe('auto')

			expect(txtBoot.producerSession.role).toBe('producer')
			expect(txtBoot.producerSession.anchorKind).toBe('work')
			expect(txtBoot.producerSession.anchorId).toBe(txtBoot.workId)
			expect(txtBoot.archivistSession.role).toBe('archivist')
			expect(txtBoot.archivistSession.anchorKind).toBe('import')
			const imported = txtBoot.project.database
				.prepare(
					'SELECT DISTINCT import_id FROM source_anchor WHERE source_work_id=?',
				)
				.all(txtBoot.workId)
			expect(imported).toEqual([
				{ import_id: txtBoot.archivistSession.anchorId },
			])
			expect(txtBoot.archivistSession.anchorId).not.toBe(txtBoot.workId)
			assertNoRawJsonInCards(txtBoot.project, txtBoot.workId)
		})

		it('enforces single production slot, priority preemption, work-scoped hard stop, late non-cancellable image discard, and honest provenance', async () => {
			const bootA = await bootstrapFromText('slot-a', {
				workId: 'aaaaaaaa-1111-4111-8111-111111111111',
				preset: 'full_auto',
			})
			const bootB = await bootstrapFromText('slot-b', {
				workId: 'bbbbbbbb-2222-4222-8222-222222222222',
				preset: 'full_auto',
			})
			const workA = bootA.workId
			const workB = bootB.workId
			const projectByWork = new Map([
				[workA, bootA.project],
				[workB, bootB.project],
			])

			const workAFirstTurnStarted = Promise.withResolvers<void>()
			const workARelease = Promise.withResolvers<void>()
			const workBStarted = Promise.withResolvers<void>()
			const workBRelease = Promise.withResolvers<void>()
			let concurrentActiveRuns = 0
			let maxConcurrentRuns = 0

			const streamFn: StreamFn = (model, context, opts) => {
				const allText = JSON.stringify(context.messages)
				if (allText.includes(workA)) {
					const typedModel = model as Model<'openai-completions'>
					const stream = createAssistantMessageEventStream()
					concurrentActiveRuns += 1
					maxConcurrentRuns = Math.max(maxConcurrentRuns, concurrentActiveRuns)
					workAFirstTurnStarted.resolve()
					const finish = () => {
						concurrentActiveRuns -= 1
						if (opts?.signal?.aborted) {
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
							return
						}
						stream.push({
							type: 'start',
							partial: makePendingMessage(typedModel),
						})
						stream.push({
							type: 'done',
							reason: 'stop',
							message: {
								role: 'assistant',
								content: [{ type: 'text', text: '作品 A 完成。' }],
								api: typedModel.api,
								provider: typedModel.provider,
								model: typedModel.id,
								usage: makeUsage(),
								stopReason: 'stop',
								timestamp: Date.now(),
							},
						})
					}
					if (opts?.signal?.aborted) {
						finish()
					} else {
						const onAbort = () => {
							opts?.signal?.removeEventListener('abort', onAbort)
							finish()
						}
						opts?.signal?.addEventListener('abort', onAbort, { once: true })
						void workARelease.promise.then(() => {
							if (!opts?.signal?.aborted) {
								opts?.signal?.removeEventListener('abort', onAbort)
								finish()
							}
						})
					}
					return stream
				}

				const typedModel = model as Model<'openai-completions'>
				const stream = createAssistantMessageEventStream()
				concurrentActiveRuns += 1
				maxConcurrentRuns = Math.max(maxConcurrentRuns, concurrentActiveRuns)
				workBStarted.resolve()
				const finishB = () => {
					concurrentActiveRuns -= 1
					if (opts?.signal?.aborted) {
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
						return
					}
					stream.push({
						type: 'start',
						partial: makePendingMessage(typedModel),
					})
					stream.push({
						type: 'done',
						reason: 'stop',
						message: {
							role: 'assistant',
							content: [{ type: 'text', text: '作品 B 完成。' }],
							api: typedModel.api,
							provider: typedModel.provider,
							model: typedModel.id,
							usage: makeUsage(),
							stopReason: 'stop',
							timestamp: Date.now(),
						},
					})
				}
				opts?.signal?.addEventListener('abort', finishB, { once: true })
				void workBRelease.promise.then(() => {
					if (!opts?.signal?.aborted) {
						finishB()
					}
				})
				return stream
			}

			const scheduler = new CrewWorkflowScheduler({
				project: bootA.project,
				resolveProject: (id) => {
					const proj = projectByWork.get(id)
					if (!proj) throw new Error(`Unknown workId: ${id}`)
					return proj
				},
				resolveModel: () => makeModel(),
				streamFn,
			})

			scheduler.enqueueWork(workA, { title: '作品 A' })
			scheduler.enqueueWork(workB, { title: '作品 B' })
			await workAFirstTurnStarted.promise

			// Single slot invariant: workA running, workB queued
			const snap1 = scheduler.getQueueSnapshot()
			expect(snap1.activeWorkId).toBe(workA)
			expect(snap1.queued.map((e) => e.workId)).toEqual([workB])
			expect(maxConcurrentRuns).toBe(1)

			// Priority switch preempts workA -> switches slot to workB
			await scheduler.switchPriorityWork(workB)
			await workBStarted.promise
			const snap2 = scheduler.getQueueSnapshot()
			expect(snap2.activeWorkId).toBe(workB)
			expect(snap2.queued.map((e) => e.workId)).toEqual([workA])
			expect(maxConcurrentRuns).toBe(1)

			// Work-scoped hard stop on queued workA halts workA without cancelling active workB
			const stoppedA = await scheduler.hardStopWork(workA, '创作者暂停作品 A')
			expect(stoppedA).toBe(true)
			expect(scheduler.getQueueSnapshot().activeWorkId).toBe(workB)
			expect(scheduler.getQueueSnapshot().paused.map((e) => e.workId)).toEqual([
				workA,
			])

			workARelease.resolve()
			workBRelease.resolve()
			await scheduler.hardStopWork(workB, '测试结束停止作品 B')
			await scheduler.waitForIdle()

			// Late non-cancellable image response discard in ConcurrentAssetPool + work-scoped hardStop
			const latePoolBoot = await bootstrapFromText('late-img-discard', {
				workId: 'cccccccc-3333-4333-8333-333333333333',
				preset: 'full_auto',
			})
			const assetPool = new ConcurrentAssetPool(8)
			const abortCtrl = new AbortController()
			const renderEntered = Promise.withResolvers<void>()
			const allowLateResolve = Promise.withResolvers<void>()
			let inspectorCalled = 0

			const lateBatchPromise = assetPool.runBatch(
				[
					{
						assetId: 'alice/casual/neutral',
						kind: 'character',
						characterId: 'alice',
						chapterId: 'ch0001',
						promptSummary: '爱丽丝常服立绘',
					},
				],
				{
					project: latePoolBoot.project,
					workId: latePoolBoot.workId,
					volumeId: latePoolBoot.volumeId,
					signal: abortCtrl.signal,
					paintAsset: async ({ task }) => {
						// Deliberately ignore input.signal (non-cancellable HTTP engine)
						renderEntered.resolve()
						await allowLateResolve.promise
						const validBytes = await getValidPortraitPng()
						const relPath = `volumes/${latePoolBoot.volumeId}/works/${latePoolBoot.workId}/assets/candidates/${task.assetId}-late.png`
						await latePoolBoot.project.writeFile(relPath, validBytes)
						return {
							ok: true,
							filePath: relPath,
							promptSummary: '迟到的有效图像响应',
						}
					},
					inspectAsset: async () => {
						inspectorCalled += 1
						return { approved: true, feedback: '不应被调用' }
					},
				},
			)

			await renderEntered.promise
			abortCtrl.abort(new Error('创作者点击硬停止'))
			allowLateResolve.resolve()

			const lateResult = await lateBatchPromise
			expect(lateResult.abortedAssetIds).toEqual(['alice/casual/neutral'])
			expect(lateResult.approvedAssetIds).toEqual([])
			expect(inspectorCalled).toBe(0)
			const assetRecord = latePoolBoot.project.store.getAsset(
				latePoolBoot.workId,
				'alice/casual/neutral',
			)
			expect(assetRecord?.status).not.toBe('drawn')
			expect(
				listAssetCandidates(
					latePoolBoot.project,
					latePoolBoot.workId,
					'alice/casual/neutral',
				),
			).toEqual([])
			expect(
				latePoolBoot.project.store.getChapter(latePoolBoot.workId, 'ch0001')
					?.published,
			).toBe(false)

			// Honest provenance check & assertion enforcement
			expect(() =>
				assertHonestProvenance('pipeline', '由制片派发给编剧执行本步骤'),
			).toThrow()
			expect(() =>
				assertHonestProvenance('pipeline', 'dispatched by producer'),
			).toThrow()
			expect(() =>
				assertHonestProvenance(
					'pipeline',
					'资料员已整理好「测试作品」第 1 卷的分卷与章节大纲，请核对后继续。',
				),
			).not.toThrow()
		})

		it('fences abort during session creation and asset write locks: no rows, no version/status mutations, no workflow advance', async () => {
			// (a) Abort landing mid-flight in findOrCreateAssetSessions (during the
			// awaited display-label lookup) must not create painter/supervisor rows.
			const sessionBoot = await bootstrapFromText('stop-session-fence', {
				workId: 'dddddddd-4444-4444-8444-444444444444',
				preset: 'full_auto',
			})
			const sessionIdsBefore = sessionBoot.project.store
				.listSessions(sessionBoot.workId)
				.map((s) => s.sessionId)

			const sessionCtrl = new AbortController()
			const pendingSessions = findOrCreateAssetSessions(
				sessionBoot.project,
				sessionBoot.workId,
				{
					assetId: 'alice/casual/neutral',
					kind: 'character',
					characterId: 'alice',
				},
				sessionCtrl.signal,
			)
			sessionCtrl.abort(new Error('创作者点击硬停止'))
			await expect(pendingSessions).rejects.toThrow()
			expect(
				sessionBoot.project.store
					.listSessions(sessionBoot.workId)
					.map((s) => s.sessionId),
			).toEqual(sessionIdsBefore)
			expect(
				sessionBoot.project.store.findSessionByAnchor(
					sessionBoot.workId,
					'painter',
					'character',
					'alice',
				),
			).toBeFalsy()

			// An already-aborted signal writes nothing either.
			await expect(
				findOrCreateAssetSessions(
					sessionBoot.project,
					sessionBoot.workId,
					{
						assetId: 'bob/base/standing',
						kind: 'character',
						characterId: 'bob',
					},
					sessionCtrl.signal,
				),
			).rejects.toThrow()
			expect(
				sessionBoot.project.store
					.listSessions(sessionBoot.workId)
					.map((s) => s.sessionId),
			).toEqual(sessionIdsBefore)

			// (b) Direct-chat session creation honours the same fence and must not
			// reach the model stream.
			const chatScheduler = new CrewWorkflowScheduler({
				project: sessionBoot.project,
				resolveProject: (id) => {
					if (id !== sessionBoot.workId) {
						throw new Error(`Unknown workId: ${id}`)
					}
					return sessionBoot.project
				},
				resolveModel: () => makeModel(),
				streamFn: () => {
					throw new Error('stream must not start after abort')
				},
			})
			await expect(
				chatScheduler.chatWithRole({
					workId: sessionBoot.workId,
					role: 'writer',
					message: '请写一段内容',
					anchorKind: 'chapter',
					anchorId: 'ch0001',
					signal: sessionCtrl.signal,
				}),
			).rejects.toThrow()
			expect(
				sessionBoot.project.store.findSessionByAnchor(
					sessionBoot.workId,
					'writer',
					'chapter',
					'ch0001',
				),
			).toBeFalsy()

			// (c) Inspection-rejection handling: abort while the asset write lock is
			// held elsewhere leaves version/asset rows untouched (no reject, no
			// metadata upsert, no proposal).
			const rejectBoot = await bootstrapFromText('stop-reject-fence', {
				workId: 'eeeeeeee-5555-4555-8555-555555555555',
				preset: 'full_auto',
			})
			const rejectAssetId = 'alice/casual/neutral'
			rejectBoot.project.store.upsertAsset({
				workId: rejectBoot.workId,
				assetId: rejectAssetId,
				kind: 'character',
				scopeLevel: 'work',
				scopeId: rejectBoot.workId,
				filePath: `volumes/${rejectBoot.volumeId}/works/${rejectBoot.workId}/assets/${rejectAssetId}.webp`,
				status: 'pending',
			})
			await registerPainterCandidate(rejectBoot.project, {
				candidateId: 'ver-reject-1',
				workId: rejectBoot.workId,
				volumeId: rejectBoot.volumeId,
				assetId: rejectAssetId,
				kind: 'character',
				imageData: await getValidPortraitPng(),
				promptSummary: '候选图',
			})

			const rejectPool = new ConcurrentAssetPool(1)
			const rejectCtrl = new AbortController()
			const rejectLockSpy = vi.spyOn(rejectBoot.project.locks, 'withLock')
			const releaseRejectLock = Promise.withResolvers<void>()
			const releaseInspectGate = Promise.withResolvers<void>()
			const inspectEntered = Promise.withResolvers<void>()
			void rejectBoot.project.locks.withLock(
				assetLockKey(rejectBoot.workId, rejectAssetId),
				() => releaseRejectLock.promise,
			)

			const rejectBatch = rejectPool.runBatch(
				[
					{
						assetId: rejectAssetId,
						kind: 'character',
						characterId: 'alice',
						chapterId: 'ch0001',
						promptSummary: '爱丽丝常服立绘',
					},
				],
				{
					project: rejectBoot.project,
					workId: rejectBoot.workId,
					volumeId: rejectBoot.volumeId,
					signal: rejectCtrl.signal,
					paintAsset: async ({ task }) => {
						const bytes = await getValidPortraitPng()
						const relPath = `volumes/${rejectBoot.volumeId}/works/${rejectBoot.workId}/assets/candidates/${task.assetId}-paint.png`
						await rejectBoot.project.writeFile(relPath, bytes)
						return {
							ok: true,
							versionId: 'ver-reject-1',
							filePath: relPath,
							promptSummary: '候选图',
						}
					},
					inspectAsset: async () => {
						inspectEntered.resolve()
						await releaseInspectGate.promise
						return { approved: false, feedback: '构图需要重绘' }
					},
				},
			)

			await inspectEntered.promise
			releaseInspectGate.resolve()
			// Wait for the pool to actually queue on the asset write lock (the
			// second withLock call for this key — the first is our hold), then
			// abort so its in-lock check fires once the lock is released.
			await vi.waitFor(() => {
				expect(
					rejectLockSpy.mock.calls.filter(
						([key]) => key === assetLockKey(rejectBoot.workId, rejectAssetId),
					),
				).toHaveLength(2)
			})
			rejectCtrl.abort(new Error('创作者点击硬停止'))
			releaseRejectLock.resolve()

			const rejectResult = await rejectBatch
			expect(rejectResult.abortedAssetIds).toEqual([rejectAssetId])
			expect(getAssetCandidate(rejectBoot.project, 'ver-reject-1')?.state).toBe(
				'pending',
			)
			const rejectAsset = rejectBoot.project.store.getAsset(
				rejectBoot.workId,
				rejectAssetId,
			)
			expect(rejectAsset?.status).toBe('pending')
			expect(rejectAsset?.metadata?.inspectionSummary).toBeUndefined()
			expect(rejectBoot.project.store.listProposals(rejectBoot.workId)).toEqual(
				[],
			)

			// (d) Adopt path: abort while the adopt write lock is held elsewhere —
			// no upsertAsset/insertAssetVersion/adoptAssetVersion and no 'drawn'.
			const adoptBoot = await bootstrapFromText('stop-adopt-fence', {
				workId: 'ffffffff-6666-4666-8666-666666666666',
				preset: 'full_auto',
			})
			const adoptAssetId = 'alice/casual/neutral'
			const adoptPool = new ConcurrentAssetPool(1)
			const adoptCtrl = new AbortController()
			const adoptLockSpy = vi.spyOn(adoptBoot.project.locks, 'withLock')
			const releaseAdoptLock = Promise.withResolvers<void>()
			const releasePaintGate = Promise.withResolvers<void>()
			const paintEntered = Promise.withResolvers<void>()
			void adoptBoot.project.locks.withLock(
				assetLockKey(adoptBoot.workId, adoptAssetId),
				() => releaseAdoptLock.promise,
			)

			const adoptBatch = adoptPool.runBatch(
				[
					{
						assetId: adoptAssetId,
						kind: 'character',
						characterId: 'alice',
						chapterId: 'ch0001',
						promptSummary: '爱丽丝常服立绘',
					},
				],
				{
					project: adoptBoot.project,
					workId: adoptBoot.workId,
					volumeId: adoptBoot.volumeId,
					signal: adoptCtrl.signal,
					paintAsset: async ({ task }) => {
						paintEntered.resolve()
						await releasePaintGate.promise
						const bytes = await getValidPortraitPng()
						const relPath = `volumes/${adoptBoot.volumeId}/works/${adoptBoot.workId}/assets/candidates/${task.assetId}-paint.png`
						await adoptBoot.project.writeFile(relPath, bytes)
						return {
							ok: true,
							versionId: 'ver-adopt-1',
							filePath: relPath,
							promptSummary: '候选图',
						}
					},
				},
			)

			await paintEntered.promise
			releasePaintGate.resolve()
			// Same deterministic wait: pool must be queued on the adopt write lock
			// before the abort is flagged.
			await vi.waitFor(() => {
				expect(
					adoptLockSpy.mock.calls.filter(
						([key]) => key === assetLockKey(adoptBoot.workId, adoptAssetId),
					),
				).toHaveLength(2)
			})
			adoptCtrl.abort(new Error('创作者点击硬停止'))
			releaseAdoptLock.resolve()

			const adoptResult = await adoptBatch
			expect(adoptResult.abortedAssetIds).toEqual([adoptAssetId])
			expect(adoptResult.approvedAssetIds).toEqual([])
			expect(
				adoptBoot.project.store.getAsset(adoptBoot.workId, adoptAssetId)
					?.status,
			).not.toBe('drawn')
			expect(
				listAssetCandidates(adoptBoot.project, adoptBoot.workId, adoptAssetId),
			).toEqual([])
			expect(
				adoptBoot.project.store.getChapter(adoptBoot.workId, 'ch0001')
					?.published,
			).toBe(false)
		})
	})

	describe('W2 (1): Full 7-role end-to-end flow via infra/replay strict cassette', () => {
		it('records and strictly replays full 7-role pipeline from bootstrap through ch1 gate to ch2 publication with zero network access', async () => {
			const cassetteDir = join(scratchDir, 'w2-1-cassette')
			const events: SchedulerEvent[] = []
			const producerActions: string[] = []
			let reviewAttempts = 0

			const scriptedUpstream: typeof globalThis.fetch = async (input, init) => {
				const rawBodyText =
					typeof init?.body === 'string'
						? init.body
						: input instanceof Request
							? await input.clone().text()
							: await new Request(input, init).text()
				const body = JSON.parse(rawBodyText) as {
					tools?: Array<{ function?: { name?: string } }>
					messages?: Array<{
						role?: string
						content?: unknown
						tool_calls?: Array<{
							function?: { name?: string; arguments?: string }
						}>
					}>
				}
				const toolNames = (body.tools ?? [])
					.map((t) => t.function?.name)
					.filter((name): name is string => typeof name === 'string')
				const { systemText, lastUserText, toolMessages, allText } =
					flattenRequestMessages(body)
				const toolResultCount = toolMessages.length

				// 1. Producer on work anchor
				if (toolNames.includes('workflow_update_plan')) {
					if (toolResultCount === 0) {
						producerActions.push('workflow_read_plan')
						return kernelSse('workflow_read_plan', {})
					}
					return textSse('已核查工作流计划，确认按默认节点开拍。')
				}

				// 2. Archivist on import anchor (outline step)
				if (toolNames.includes('bible_write')) {
					if (toolResultCount === 0) {
						return kernelSseTurn('先读取第一章原文并核对设定。', [
							{
								name: 'source_read',
								args: { chapterId: 'ch0001', offset: 0, limit: 20 },
							},
						])
					}
					if (toolResultCount === 1) {
						return kernelSseTurn('写入角色设定与分卷大纲。', [
							{
								name: 'bible_write',
								args: {
									collection: 'character',
									entry: {
										id: 'alice',
										name: '爱丽丝',
										aliases: ['Alice'],
										identity: '提灯少女',
										personality: '沉着勇敢',
										appearance: {
											description: '银白短发，深蓝斗篷，手持微光提灯',
											keyColors: {
												hair: '银白色',
												eyes: '琥珀金',
												clothing: '深蓝斗篷与白衬衫',
											},
										},
									},
									summary: '建立女主角爱丽丝档案',
								},
							},
							{
								name: 'bible_write',
								args: {
									collection: 'outline',
									entry: {
										overview: '提灯少女爱丽丝在雨夜与同伴开启旅程。',
										summary: '爱丽丝在雨夜遇见同伴，两人结伴启程。',
										chapters: [
											{
												chapterId: 'ch0001',
												progress: '雨夜走廊初遇',
											},
											{
												chapterId: 'ch0002',
												progress: '晨光庭院启程',
											},
										],
									},
									summary: '写入第一卷双章大纲',
								},
							},
						])
					}
					return textSse('已完成全书资料整理与角色设定集写入。')
				}

				// 3. Painter on style or asset anchor
				if (toolNames.includes('art_paint')) {
					if (toolResultCount === 0) {
						if (lastUserText.includes('首章视觉定调')) {
							return kernelSse('art_paint', {
								assetId: 'main_visual',
								kind: 'main-visual',
								subject: '雨夜走廊中手持微光提灯的银发少女',
								pose: '站在走廊尽头回眸望向镜头',
								mood: '静谧悬疑与微暖光影交织',
							})
						}
						if (lastUserText.includes('alice/casual/neutral')) {
							return kernelSse('art_paint', {
								assetId: 'alice/casual/neutral',
								kind: 'character',
								characterId: 'alice',
								subject: '银白短发少女爱丽丝全身常服立绘',
								pose: '正面自然站立，双手微提斗篷下摆',
								mood: '温和沉静',
							})
						}
						return kernelSse('art_paint', {
							assetId: 'bg-corridor/day',
							kind: 'location',
							locationId: 'bg-corridor',
							subject: '旧校舍长廊与木质窗框',
							pose: '平视透视构图，窗外晨光照入走廊',
							mood: '清澈安静',
						})
					}
					return textSse('候选美术资产已绘制并通过技术规范校验。')
				}

				// 4. Art Supervisor on style or asset anchor
				if (toolNames.includes('art_inspect')) {
					if (lastUserText.includes('首章视觉定调')) {
						if (toolResultCount === 0) {
							return kernelSse('assets_read', {
								action: 'list_candidates',
								assetId: 'main_visual',
							})
						}
						if (toolResultCount === 1) {
							const versionMatch = toolMessages[0].match(
								/候选图\s+([0-9a-f-]{36}|\[replay-uuid-\d+\])/i,
							)
							const versionId = versionMatch?.[1] ?? 'unknown'
							return kernelSse('art_inspect', {
								assetId: 'main_visual',
								versionId,
								verdict: 'pass',
								scores: {
									identity: 0.92,
									anchors: 0.9,
									description: 0.91,
									style: 0.93,
									artifacts: 0.95,
								},
								styleItems: {
									lineWeight: { pass: true, reason: '线条干净利落' },
									skin: { pass: true, reason: '肤色通透自然' },
									shadowDepth: { pass: true, reason: '明暗层次清晰' },
									fragmentTexture: { pass: true, reason: '无杂碎纹理' },
								},
								failedChecks: [],
								feedback: '主视觉符合赛璐璐质感与整体基调，予以采用。',
							})
						}
						return textSse('首章视觉定调验收通过。')
					}

					if (toolResultCount === 0) {
						const assetMatch = lastUserText.match(/资产「([^」]+)」/)
						const versionMatch = lastUserText.match(/候选版本「([^」]+)」/)
						return kernelSse('art_inspect', {
							assetId: assetMatch?.[1] ?? 'alice/casual/neutral',
							versionId: versionMatch?.[1] ?? 'v1',
							verdict: 'pass',
							scores: {
								identity: 0.94,
								anchors: 0.92,
								description: 0.9,
								style: 0.91,
								artifacts: 0.95,
							},
							styleItems: {
								lineWeight: { pass: true, reason: '线稿干净' },
								skin: { pass: true, reason: '肤色均匀' },
								shadowDepth: { pass: true, reason: '光影准确' },
								fragmentTexture: { pass: true, reason: '画面干净' },
							},
							failedChecks: [],
							feedback: '立绘与背景均符合设定集约束，验收通过。',
						})
					}
					return textSse('已完成视觉验收并采用。')
				}

				// 5. Reviewer on chapter anchor
				if (toolNames.includes('review_submit')) {
					if (toolResultCount === 0) {
						const chMatch = lastUserText.match(/（(ch\d+)[，,）]/)
						const chapterId = chMatch?.[1] ?? 'ch0001'
						return kernelSseTurn('读取原文与本章剧本进行审校。', [
							{
								name: 'source_read',
								args: { chapterId, offset: 0, limit: 20 },
							},
							{ name: 'script_read_chapter', args: { chapterId } },
						])
					}
					if (toolResultCount === 2) {
						const chMatch = allText.match(/（(ch\d+)[，,）]/)
						const chapterId = chMatch?.[1] ?? 'ch0001'
						// Ch1 round 1 requests a small revision; round 2 & ch2 pass!
						const isCh1FirstRound =
							chapterId === 'ch0001' && lastUserText.includes('第 1/')
						if (isCh1FirstRound && reviewAttempts === 0) {
							reviewAttempts += 1
							return kernelSseTurn(
								'发现第 1 句氛围描写可更贴合原文雨夜意象，退回修改。',
								[
									{
										name: 'review_return_to_writer',
										args: {
											chapterId,
											summary: '请补充雨夜敲打玻璃窗的细节。',
											requiredFixes: [
												{
													issue: '缺少雨夜环境细节承接',
													guidance: '在开场旁白中补足细雨敲窗的氛围。',
												},
											],
										},
									},
									{
										name: 'review_submit',
										args: {
											chapterId,
											verdict: 'revise',
											fidelityScore: 76,
											continuityScore: 88,
											summary: '需补充雨夜环境细节后复审。',
											issues: [
												{
													category: 'fidelity',
													severity: 'minor',
													description: '开场雨夜氛围偏简略',
													suggestion: '补写细雨敲打旧校舍玻璃窗的旁白',
												},
											],
										},
									},
								],
							)
						}
						return kernelSse('review_submit', {
							chapterId,
							verdict: 'pass',
							fidelityScore: 95,
							continuityScore: 96,
							summary: '忠实还原原作氛围与角色台词，格式规范，审校通过。',
							issues: [],
						})
					}
					return textSse('审校结论已提交。')
				}

				// 6. Director on chapter anchor
				if (toolNames.includes('art_direct')) {
					const chMatch = allText.match(/（(ch\d+)）/)
					const chapterId = chMatch?.[1] ?? 'ch0001'
					if (toolResultCount === 0) {
						return kernelSse('script_read_chapter', { chapterId })
					}
					if (toolResultCount === 1) {
						const sceneMatch = toolMessages[0].match(/--- 场景 ([0-9a-f]{8})/)
						const lineMatch = toolMessages[0].match(/#([0-9a-f]{4})/)
						const sceneId = sceneMatch?.[1] ?? 'a0000001'
						const firstLineId = lineMatch?.[1] ?? ''
						if (chapterId === 'ch0001') {
							return kernelSse('art_direct', {
								chapterId,
								scenes: [
									{
										sceneId,
										directives: [
											{
												atLineId: firstLineId,
												op: 'bg',
												asset: 'bg-corridor/day',
											},
											{
												atLineId: firstLineId,
												op: 'show',
												asset: 'alice/casual/neutral',
												slot: 'center',
											},
										],
										newAssets: [
											{
												id: 'alice/casual/neutral',
												kind: 'character',
												characterId: 'alice',
												name: '爱丽丝雨夜提灯常服立绘',
												description: '爱丽丝雨夜提灯常服立绘',
											},
											{
												id: 'bg-corridor/day',
												kind: 'location',
												locationId: 'bg-corridor',
												name: '旧校舍走廊背景',
												description: '旧校舍走廊背景',
											},
										],
									},
								],
							})
						}
						return kernelSse('art_direct', {
							chapterId,
							scenes: [
								{
									sceneId,
									directives: [
										{
											atLineId: firstLineId,
											op: 'bg',
											asset: 'bg-corridor/day',
										},
									],
								},
							],
						})
					}
					return textSse('已完成本章舞台演出调度与资产登记。')
				}

				// 7. Writer on chapter anchor (outputs plain-text .nvs script validated by finishTurn)
				if (
					toolNames.includes('edit_scene') ||
					(!toolNames.length && allText.includes('.nvs'))
				) {
					expect(toolNames).toEqual([])
					if (
						lastUserText.includes('修改意见') ||
						lastUserText.includes('修改要求')
					) {
						return textSse(
							[
								'scene 雨夜走廊（修订）',
								'source p0001-p0002',
								'',
								': 夜色沉沉，细雨不断敲打着旧校舍的玻璃窗。 #0001',
								'alice: “你终于来了。” #0002',
							].join('\n'),
						)
					}
					if (systemText.includes('ch0002') || allText.includes('ch0002')) {
						return textSse(
							[
								'scene 晨光庭院',
								'source p0001-p0002',
								'',
								': 清晨的阳光洒满庭院，风吹过古老的钟楼。 #0001',
								'alice: “我们出发吧。” #0002',
							].join('\n'),
						)
					}
					return textSse(
						[
							'scene 雨夜走廊',
							'source p0001-p0002',
							'',
							': 夜色降临，走廊尽头亮起一点微光。 #0001',
							'alice: “你终于来了。” #0002',
						].join('\n'),
					)
				}

				return textSse('已完成当前处理。')
			}

			const runPipelineWithFetch = async (
				runName: string,
				fetchImpl: typeof globalThis.fetch,
			) => {
				deterministicSceneSeq = 0
				const boot = await bootstrapFromText(runName, {
					workId: FIXED_WORK_ID,
					title: '测试作品_W2全流程',
					preset: 'default',
				})
				const imageEngine = createSyntheticImageEngine()
				const scheduler = new CrewWorkflowScheduler({
					project: boot.project,
					resolveModel: () => makeModel(),
					resolveApiKey: () => 'offline-replay-key',
					fetch: fetchImpl,
					toolContextFactory: ({ project, workId, volumeId }) => ({
						project,
						workId,
						volumeId,
						imageEngine,
					}),
					onEvent: (event) => events.push(event),
				})

				// Step 0: producer inspects plan on work anchor
				const producerChat = await scheduler.chatWithRole({
					workId: boot.workId,
					role: 'producer',
					message: '请检查当前工作流计划并确认准备开拍。',
				})
				expect(producerChat.mode).toBe('completed')

				// Step 1: start pipeline -> pauses at outline manual gate
				scheduler.enqueueWork(boot.workId, { title: boot.title })
				await scheduler.waitForIdle(boot.workId)
				expect(boot.project.store.getWork(boot.workId)?.status).toBe(
					'waiting_confirm',
				)
				expect(
					events.some(
						(e) => e.type === 'gate_paused' && e.gateKey === 'outline',
					),
				).toBe(true)
				const outlineGateEvent = events.find(
					(e) => e.type === 'gate_paused' && e.gateKey === 'outline',
				)
				const outlineProposal = boot.project.store
					.listProposals(boot.workId, { status: 'pending' })
					.find(
						(p) =>
							p.actionKind === 'workflow.gate_approve' &&
							p.targetId === 'outline',
					)
				expect(outlineProposal).toBeDefined()
				expect(outlineGateEvent?.type).toBe('gate_paused')
				if (outlineGateEvent?.type === 'gate_paused') {
					expect(outlineGateEvent.card.cardId).toBe(outlineProposal?.proposalId)
					expect(outlineGateEvent.card.actions?.[0]?.payload?.proposalId).toBe(
						outlineProposal?.proposalId,
					)
				}

				// Verify honest provenance on gate card and automated archivist session
				const archivistSession = boot.project.store.findSessionByAnchor(
					boot.workId,
					'archivist',
					'import',
					boot.archivistSession.anchorId,
				)
				expect(archivistSession?.origin).toBe('pipeline')
				const producerTimeline = loadSessionTimeline(
					boot.project,
					boot.producerSession.sessionId,
				)
				for (const entry of producerTimeline) {
					if (entry.kind === 'card') {
						const card = entry.content.card as UiCard | undefined
						if (card) {
							assertHonestProvenance(
								'pipeline',
								`${card.title}\n${card.summary}\n${(card.fields ?? []).map((f) => f.value).join('\n')}`,
							)
						}
					}
				}

				// Step 2: approve outline -> runs first_chapter_visual -> pauses at gate
				await resolvePendingGate(boot.project, boot.workId, 'outline')
				await scheduler.resumeWork(boot.workId)
				await scheduler.waitForIdle(boot.workId)
				expect(
					events.some(
						(e) =>
							e.type === 'gate_paused' && e.gateKey === 'first_chapter_visual',
					),
				).toBe(true)
				expect(
					boot.project.store.getAsset(boot.workId, 'main_visual')?.status,
				).toBe('drawn')

				// Step 3: approve first_chapter_visual -> runs ch1 (writer -> reviewer revise -> writer -> reviewer pass -> director -> painter+supervisor -> publish) -> pauses at ch1_playtest
				await resolvePendingGate(
					boot.project,
					boot.workId,
					'first_chapter_visual',
				)
				await scheduler.resumeWork(boot.workId)
				await scheduler.waitForIdle(boot.workId)
				expect(
					events.some(
						(e) => e.type === 'gate_paused' && e.gateKey === 'ch1_playtest',
					),
					JSON.stringify(events.slice(-5)),
				).toBe(true)
				const ch1PlaytestProposal = boot.project.store
					.listProposals(boot.workId, { status: 'pending' })
					.find(
						(p) =>
							p.actionKind === 'workflow.gate_approve' &&
							p.targetId === 'ch1_playtest',
					)
				expect(ch1PlaytestProposal).toBeDefined()
				expect(ch1PlaytestProposal?.entryId).toBeTruthy()
				const ch1After = boot.project.store.getChapter(boot.workId, 'ch0001')
				expect(ch1After?.status).toBe('published')
				expect(ch1After?.published).toBe(true)

				// Step 4: approve ch1_playtest -> auto-runs ch2 to publication
				const eventCountBeforeCh2 = events.length
				await resolvePendingGate(boot.project, boot.workId, 'ch1_playtest')
				await scheduler.resumeWork(boot.workId)
				await scheduler.waitForIdle(boot.workId)

				const ch2Events = events.slice(eventCountBeforeCh2)
				expect(
					ch2Events.filter(
						(e) =>
							e.type === 'step_started' && e.stepId === 'first_chapter_visual',
					),
				).toEqual([])
				expect(
					ch2Events.filter((e) => 'chapterId' in e && e.chapterId === 'ch0001'),
				).toEqual([])

				expect(
					events
						.filter((e) => e.type === 'chapter_published')
						.map((e) => e.chapterId),
				).toEqual(['ch0001', 'ch0002'])
				expect(
					events.filter(
						(e) =>
							e.type === 'step_started' &&
							e.stepId === 'first_chapter_visual' &&
							e.role === 'painter',
					),
				).toHaveLength(1)
				expect(
					events.filter(
						(e) =>
							e.type === 'step_started' &&
							e.stepId === 'first_chapter_visual' &&
							e.role === 'art_supervisor',
					),
				).toHaveLength(1)
				expect(
					listAssetCandidates(boot.project, boot.workId, 'main_visual'),
				).toHaveLength(1)

				const [visual] = listAssetCandidates(
					boot.project,
					boot.workId,
					'main_visual',
				)
				expect(
					boot.project.database
						.prepare(
							`SELECT r.request_key AS requestKey, r.state, r.result_ref AS resultRef, e.input_ref AS inputRef
					 FROM model_request r JOIN task_execution e USING (execution_id)
					 WHERE e.work_id = ? AND r.target_id = ?`,
						)
						.all(boot.workId, 'main_visual'),
				).toEqual([
					{
						requestKey: expect.stringMatching(/^[0-9a-f-]{36}$/),
						state: 'delivered',
						resultRef: visual.candidateId,
						inputRef: expect.stringContaining('"assetId":"main_visual"'),
					},
				])
				const ch2After = boot.project.store.getChapter(boot.workId, 'ch0002')
				expect(ch2After?.status).toBe('published')
				expect(ch2After?.published).toBe(true)
				expect(boot.project.store.getWork(boot.workId)?.status).toBe('done')

				return boot
			}

			// Phase A: Record deterministic offline cassette
			deterministicSceneBytesEnabled = true
			const recordFetch = createReplayFetch({
				mode: 'record',
				directory: cassetteDir,
				fetch: scriptedUpstream,
				normalizeIds: true,
				rebindIds: true,
			})
			await runPipelineWithFetch('w2-record', recordFetch)
			expect(producerActions).toEqual(['workflow_read_plan'])

			// Verify cassette files written
			const cassetteRaw = await readFile(
				join(cassetteDir, 'cassette.jsonl'),
				'utf8',
			)
			expect(cassetteRaw.trim().split('\n').length).toBeGreaterThanOrEqual(10)

			// Phase B: Replay from scratch in STRICT mode with throwing network fetch
			events.length = 0
			reviewAttempts = 0
			const throwingFetch: typeof globalThis.fetch = async () => {
				throw new Error('Strict replay must not contact network')
			}
			const strictFetch = createReplayFetch({
				mode: 'strict',
				directory: cassetteDir,
				fetch: throwingFetch,
				normalizeIds: true,
				rebindIds: true,
			})

			const strictBoot = await runPipelineWithFetch('w2-strict', strictFetch)
			deterministicSceneBytesEnabled = false

			// Verify all 7 roles have persisted sessions on their natural anchors
			const allSessions = strictBoot.project.store.listSessions(
				strictBoot.workId,
			)
			const rolesPresent = new Set<CrewRole>(allSessions.map((s) => s.role))
			expect(rolesPresent).toEqual(
				new Set<CrewRole>([
					'producer',
					'archivist',
					'writer',
					'reviewer',
					'director',
					'painter',
					'art_supervisor',
				]),
			)

			const ch1Writer = strictBoot.project.store.findSessionByAnchor(
				strictBoot.workId,
				'writer',
				'chapter',
				'ch0001',
			)
			const ch1Reviewer = strictBoot.project.store.findSessionByAnchor(
				strictBoot.workId,
				'reviewer',
				'chapter',
				'ch0001',
			)
			const ch1Director = strictBoot.project.store.findSessionByAnchor(
				strictBoot.workId,
				'director',
				'chapter',
				'ch0001',
			)
			const alicePainter = strictBoot.project.store.findSessionByAnchor(
				strictBoot.workId,
				'painter',
				'character',
				'alice',
			)
			const aliceSupervisor = strictBoot.project.store.findSessionByAnchor(
				strictBoot.workId,
				'art_supervisor',
				'character',
				'alice',
			)

			expect(ch1Writer).toBeDefined()
			expect(ch1Reviewer?.linkedSessionId).toBe(ch1Writer?.sessionId)
			expect(ch1Director).toBeDefined()
			expect(alicePainter).toBeDefined()
			expect(aliceSupervisor?.linkedSessionId).toBe(alicePainter?.sessionId)

			assertNoRawJsonInCards(strictBoot.project, strictBoot.workId)

			// Assert chapter.json and scene .nvs directives were actually read/updated (not chapter_not_found)
			const ch1Doc = await strictBoot.project.readOptional(
				projectFiles.chapter({
					volumeId: strictBoot.volumeId,
					workId: strictBoot.workId,
					chapterId: 'ch0001',
				}),
			)
			expect(ch1Doc).toBeDefined()
			expect(ch1Doc?.sceneIds.length).toBeGreaterThanOrEqual(1)
			const firstSceneId = ch1Doc?.sceneIds[0] ?? ''
			const firstSceneText = (
				await strictBoot.project.readFile(
					projectFiles.scene(
						{
							volumeId: strictBoot.volumeId,
							workId: strictBoot.workId,
							chapterId: 'ch0001',
						},
						firstSceneId,
					),
				)
			).toString('utf8')
			expect(firstSceneText).toContain('@bg')
			expect(firstSceneText).toContain('@show')

			// Phase C: 严格回放落库后，经由会话 DTO 与事件通道读取全部会话，
			// 用与 agent-crew-no-leak.test.ts 相同的全量扫描校验零外泄
			// （工具名、chNNNN、UUID、资产键仅限机器句柄字段）。
			const dtoEvents: EventEnvelope[] = []
			const dtoRuntime = createCrewAppRuntime({
				cacheDir: join(strictBoot.projectRoot, '.dto-scan-cache'),
				resolveProjectDir: async (id) =>
					id === strictBoot.workId ? strictBoot.projectRoot : null,
				publishEvent: (envelope) => dtoEvents.push(envelope),
			})
			const dtoHandlers: CrewCommandHandlers = dtoRuntime.getHandlers()
			const dtoCall = async <K extends keyof CrewCommandHandlers>(
				name: K,
				input: Parameters<CrewCommandHandlers[K]>[0],
			): Promise<Awaited<ReturnType<CrewCommandHandlers[K]>>> =>
				(await dtoHandlers[name](
					input as never,
					new AbortController().signal,
				)) as never

			const sessionList = await dtoCall('session.list', {
				workId: strictBoot.workId,
			})
			const sessionGets = []
			for (const summary of sessionList.sessions) {
				await dtoCall('session.subscribe', {
					workId: strictBoot.workId,
					sessionId: summary.sessionId,
				})
				sessionGets.push(
					await dtoCall('session.get', {
						workId: strictBoot.workId,
						sessionId: summary.sessionId,
					}),
				)
			}
			const overview = await dtoCall('crew.overview', {
				workId: strictBoot.workId,
			})

			const scanned = [
				overview,
				sessionList,
				...sessionGets,
				...dtoEvents,
			].flatMap((dto) => collectDtoStrings(dto as unknown as Jsonish))
			expect(scanned.length).toBeGreaterThan(0)
			const leaks = [
				overview,
				sessionList,
				...sessionGets,
				...dtoEvents,
			].flatMap((dto) => scanDtoForLeaks(dto as unknown as Jsonish))
			expect(leaks).toEqual([])
		})

		it('creates a pending workflow.gate_approve proposal on ch1_playtest pause and resumes production via session.proposal.resolve', async () => {
			const boot = await bootstrapFromText('w2-gate-resolve', {
				workId: FIXED_WORK_ID,
				title: '测试门禁提案放行',
				preset: 'default',
			})
			// 目录确认卡开卡前调度器会核对大纲骨架是否落盘：本用例聚焦门禁
			// 提案放行，预置已交付的分卷大纲。
			await boot.project.write(projectFiles.skeleton(boot.volumeId), {
				formatVersion,
				volumeId: boot.volumeId,
				overview: '雨夜初遇后，提灯少女与同伴启程。',
				chapters: [
					{ chapterId: 'ch0001', progress: '雨夜走廊初遇' },
					{ chapterId: 'ch0002', progress: '晨光庭院启程' },
				],
			})
			await boot.project.write(projectFiles.digest(boot.volumeId), {
				formatVersion,
				volumeId: boot.volumeId,
				summary: '雨夜相遇，两人结伴启程。',
			})
			await prepareVisualResult(boot)
			const projectDir = boot.project.root
			boot.project.close()

			const cacheDir = join(scratchDir, 'gate-cache')
			await mkdir(cacheDir, { recursive: true })
			const imageEngine = createSyntheticImageEngine()
			const eventListeners = new Set<(event: EventEnvelope['event']) => void>()
			const seenEvents: EventEnvelope['event'][] = []

			const streamFn: StreamFn = (model, context) => {
				const userMsg = [...context.messages]
					.reverse()
					.find((m) => m.role === 'user')
				const promptText =
					userMsg && Array.isArray(userMsg.content)
						? userMsg.content
								.filter((c): c is TextContent => c.type === 'text')
								.map((c) => c.text)
								.join('\n')
						: ''
				const chId =
					promptText.match(/（(ch\d+)）/u)?.[1] ??
					(promptText.includes('ch0002') ? 'ch0002' : 'ch0001')

				if (promptText.includes('备料，输出带段落出处的工作笔记'))
					return emitTextTurn(
						model as Model<'openai-completions'>,
						'按原文前两段交代场景与人物。',
					)
				if (
					promptText.includes('p0001') &&
					!promptText.includes('bible_write') &&
					!promptText.includes('review_submit') &&
					!promptText.includes('art_direct')
				) {
					return emitTextTurn(
						model as Model<'openai-completions'>,
						`scene ${chId}开场\nsource p0001-p0002\n\n: 夜色降临。\n: 故事继续推进。\n`,
					)
				}
				if (promptText.includes('review_submit')) {
					const hasToolResult = context.messages.some(
						(m) => m.role === 'toolResult',
					)
					if (!hasToolResult) {
						return emitToolCallTurn(model as Model<'openai-completions'>, [
							{
								id: `call_rev_${chId}`,
								name: 'review_submit',
								arguments: {
									chapterId: chId,
									verdict: 'pass',
									summary: `${chId} 审校通过`,
									issues: [],
								},
							},
						])
					}
					return emitTextTurn(
						model as Model<'openai-completions'>,
						`${chId} 审校完成。`,
					)
				}
				if (promptText.includes('art_direct'))
					return directFixture(model, context, chId)
				return emitTextTurn(
					model as Model<'openai-completions'>,
					'已完成当前步骤。',
				)
			}

			const appRuntime = createCrewAppRuntime({
				cacheDir,
				resolveProjectDir: async (id) =>
					id === FIXED_WORK_ID ? projectDir : null,
				publishEvent: (envelope) => {
					seenEvents.push(envelope.event)
					for (const listener of eventListeners) {
						listener(envelope.event)
					}
				},
				resolveModel: async () => ({
					model: makeModel(),
					apiKey: 'offline-test-key',
				}),
				streamFn,
				toolContextFactory: ({ project, workId, volumeId }) => ({
					project,
					workId,
					volumeId,
					imageEngine,
				}),
				paintAsset: async ({ task }) => {
					const target = await DomainProject.open(projectDir)
					try {
						const filePath = `assets/${task.assetId.replace(/\//g, '_')}.webp`
						const png = await sharp({
							create: {
								width: 64,
								height: 64,
								channels: 4,
								background: { r: 20, g: 30, b: 40, alpha: 1 },
							},
						})
							.webp()
							.toBuffer()
						await target.writeFile(filePath, png)
						return {
							ok: true,
							filePath,
							promptSummary: task.promptSummary ?? '测试画风资产',
						}
					} finally {
						target.close()
					}
				},
				inspectAsset: async () => ({
					approved: true,
					feedback: '验收通过',
				}),
			})

			const handlers: CrewCommandHandlers = appRuntime.getHandlers()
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

			const waitForGateProposal = async (
				gateKey: string,
				fromIndex: number,
			) => {
				await waitForEvent(
					(event) =>
						event.type === 'crew.alert' && event.payload.kind === 'confirm',
					fromIndex,
				)
				const overview = await call('crew.overview', {
					workId: FIXED_WORK_ID,
				})
				const producerId = overview.roles.find(
					(role) => role.role === 'producer',
				)?.activeSessionId
				if (!producerId) throw new Error('没有找到待确认门禁的制片会话。')
				const found = (
					await call('session.get', {
						workId: FIXED_WORK_ID,
						sessionId: producerId,
					})
				).relatedProposals.find(
					(p) =>
						p.actionKind === 'workflow.gate_approve' && p.targetId === gateKey,
				)
				if (!found) {
					throw new Error(`Missing gate proposal ${gateKey}`)
				}
				return found
			}

			try {
				let cursor = seenEvents.length
				await call('crew.start', { workId: FIXED_WORK_ID, autoStart: true })

				const outlineProp = await waitForGateProposal('outline', cursor)
				cursor = seenEvents.length
				await call(
					'session.proposal.resolve',
					await proposalInput(
						projectDir,
						FIXED_WORK_ID,
						outlineProp.proposalId,
					),
				)

				const visualProp = await waitForGateProposal(
					'first_chapter_visual',
					cursor,
				)
				cursor = seenEvents.length
				await call(
					'session.proposal.resolve',
					await proposalInput(projectDir, FIXED_WORK_ID, visualProp.proposalId),
				)

				const ch1Prop = await waitForGateProposal('ch1_playtest', cursor)
				expect(ch1Prop.actionKind).toBe('workflow.gate_approve')
				expect(ch1Prop.status).toBe('pending')
				cursor = seenEvents.length

				const resolved = await call(
					'session.proposal.resolve',
					await proposalInput(projectDir, FIXED_WORK_ID, ch1Prop.proposalId),
				)
				expect(['approved', 'executed']).toContain(resolved.proposal.status)

				await waitForEvent(
					(event) =>
						event.type === 'crew.alert' && event.payload.kind === 'work_done',
					cursor,
				)

				const doneOverview = await call('crew.overview', {
					workId: FIXED_WORK_ID,
				})
				expect(doneOverview.status).toBe('done')
				const { rows } = await call('crew.chapters', { workId: FIXED_WORK_ID })
				expect(rows.length).toBeGreaterThan(0)
				expect(
					rows.every((c) => c.published && c.playable && c.publicationId),
				).toBe(true)
				expect(doneOverview.totals.published).toBe(rows.length)

				const verifyProj = await DomainProject.open(projectDir)
				try {
					expect(
						listClearedGates(verifyProj, FIXED_WORK_ID).has('ch1_playtest'),
					).toBe(true)
				} finally {
					verifyProj.close()
				}
			} finally {
				await appRuntime.shutdown()
			}
		})
	})

	describe('W2 (2): Mid-loop steer() hot intervention', () => {
		it('delivers live steer() while tool call is in flight, injects into next turn context, and marks session steered', async () => {
			const boot = await bootstrapFromText('w2-steer')
			const toolStarted = Promise.withResolvers<void>()
			const allowToolReturn = Promise.withResolvers<void>()

			let turn = 0
			let nextTurnSawSteer = false

			const streamFn: StreamFn = (model, context) => {
				turn += 1
				if (turn === 1) {
					return emitToolCallTurn(model as Model<'openai-completions'>, [
						{
							id: 'call_steer_read',
							name: 'source_read',
							arguments: { chapterId: 'ch0001', offset: 0, limit: 10 },
						},
					])
				}
				nextTurnSawSteer = context.messages.some(
					(msg) =>
						msg.role === 'user' &&
						Array.isArray(msg.content) &&
						msg.content.some(
							(b) =>
								b.type === 'text' &&
								b.text.includes('请加入细雨敲窗的环境细节'),
						),
				)
				return emitTextTurn(
					model as Model<'openai-completions'>,
					'已按最新要求补充细雨敲窗的环境细节。',
				)
			}

			// Hook project.readFile to pause during source_read so chatWithRole steers mid-flight
			const origReadFile = boot.project.readFile.bind(boot.project)
			const readSpy = vi
				.spyOn(boot.project, 'readFile')
				.mockImplementation(async (relPath) => {
					const data = await origReadFile(relPath)
					if (relPath.includes('ch0001.txt')) {
						toolStarted.resolve()
						await allowToolReturn.promise
					}
					return data
				})

			const scheduler = new CrewWorkflowScheduler({
				project: boot.project,
				resolveModel: () => makeModel(),
				streamFn,
			})

			const runPromise = scheduler.chatWithRole({
				workId: boot.workId,
				role: 'writer',
				anchorKind: 'chapter',
				anchorId: 'ch0001',
				message: '请先阅读第一章原文再准备改写。',
			})

			await toolStarted.promise
			const steerOutcome = await scheduler.chatWithRole({
				workId: boot.workId,
				role: 'writer',
				anchorKind: 'chapter',
				anchorId: 'ch0001',
				message: '请加入细雨敲窗的环境细节',
			})
			allowToolReturn.resolve()

			const completed = await runPromise
			readSpy.mockRestore()

			expect(steerOutcome).toEqual({
				mode: 'steered',
				sessionId: completed.sessionId,
			})
			expect(turn).toBe(2)
			expect(nextTurnSawSteer).toBe(true)
			expect(boot.project.store.getSession(completed.sessionId)?.steered).toBe(
				true,
			)
			if (completed.mode === 'completed') {
				const textBlock = completed.result.lastAssistantMessage?.content.find(
					(b): b is TextContent => b.type === 'text',
				)
				expect(textBlock?.text).toContain('细雨敲窗')
			}
		})
	})

	describe('W2 (3): Direct writer/painter chat with Anchor + Focus, producer sync, downstream proposal & role boundaries', () => {
		it('reuses anchored writer/painter sessions with MessageFocus, syncs summaries to producer, creates downstream confirm proposal, and enforces boundaries', async () => {
			const boot = await bootstrapFromText('w2-anchor-focus')
			const sceneId = 'a0000001'
			const ref = {
				volumeId: boot.volumeId,
				workId: boot.workId,
				chapterId: 'ch0001',
			}
			// Seed existing chapter scene & writer session + character asset
			await boot.project.write(projectFiles.chapter(ref), {
				formatVersion,
				chapterId: 'ch0001',
				title: '第一章 雨夜初遇',
				paragraphIds: ['p0001'],
				sceneIds: [sceneId],
				cg: [],
			})
			await boot.project.writeFile(
				projectFiles.scene(ref, sceneId),
				'scene 雨夜走廊\nsource p0001-p0001\n\nalice: 你终于来了。 #001a\n',
			)
			const existingWriterSession = boot.project.store.createSession({
				workId: boot.workId,
				role: 'writer',
				anchorKind: 'chapter',
				anchorId: 'ch0001',
				title: '编剧 · 章节「ch0001」',
				status: 'idle',
				origin: 'pipeline',
			})
			const existingPainterSession = boot.project.store.createSession({
				workId: boot.workId,
				role: 'painter',
				anchorKind: 'character',
				anchorId: 'alice',
				title: '原画 · 角色「alice」',
				status: 'idle',
				origin: 'pipeline',
			})

			// Enforce writer cannot access director/painter/workflow tools or domains
			const writerTools = assembleRoleTools('writer', {
				project: boot.project,
				workId: boot.workId,
				volumeId: boot.volumeId,
				sessionId: existingWriterSession.sessionId,
			})
			const writerToolNames = new Set(writerTools.map((t) => t.name))
			expect(writerToolNames.has('edit_scene')).toBe(true)
			expect(writerToolNames.has('crew_sync_report')).toBe(true)
			expect(writerToolNames.has('crew_propose_downstream')).toBe(true)
			expect(writerToolNames.has('art_direct')).toBe(false)
			expect(writerToolNames.has('art_paint')).toBe(false)
			expect(writerToolNames.has('workflow_update_plan')).toBe(false)
			expect(() => assertRoleToolAllowed('writer', 'art_direct')).toThrow(
				RoleBoundaryError,
			)
			expect(() => assertRoleWriteAllowed('writer', 'staging')).toThrow(
				RoleBoundaryError,
			)

			const observedPrompts: string[] = []
			const scheduler = new CrewWorkflowScheduler({
				project: boot.project,
				resolveModel: () => makeModel(),
				streamFn: (model, context) => {
					const userText = context.messages
						.filter((m) => m.role === 'user')
						.map((m) =>
							typeof m.content === 'string'
								? m.content
								: m.content
										.map((b) => (b.type === 'text' ? b.text : ''))
										.join(''),
						)
						.join('\n')
					observedPrompts.push(userText)

					const toolResultsCount = context.messages.filter(
						(m) => m.role === 'toolResult',
					).length

					if (userText.includes('爱丽丝常服立绘')) {
						if (toolResultsCount === 0) {
							return emitToolCallTurn(model as Model<'openai-completions'>, [
								{
									id: 'call_painter_sync',
									name: 'crew_sync_report',
									arguments: {
										summary: '已调整爱丽丝常服立绘的发丝高光与斗篷折痕。',
										focusKind: 'asset',
										focusId: 'alice/casual/neutral',
										focusLabel: '爱丽丝常服立绘',
										assetId: 'alice/casual/neutral',
										changedTargets: ['alice/casual/neutral'],
									},
								},
							])
						}
						return emitTextTurn(
							model as Model<'openai-completions'>,
							'已完成爱丽丝立绘局部调整并向制片同步。',
						)
					}

					if (toolResultsCount === 0) {
						return emitToolCallTurn(model as Model<'openai-completions'>, [
							{
								id: 'call_edit_scene_1',
								name: 'edit_scene',
								arguments: {
									chapterId: 'ch0001',
									sceneId,
									mode: 'replace_lines',
									edits: [
										{
											lineId: '001a',
											newLine: 'alice: 在这漫长雨夜里，你终于来了。',
										},
									],
									summary: '润色第 1 句台词语气',
								},
							},
						])
					}
					if (toolResultsCount === 1) {
						return emitToolCallTurn(model as Model<'openai-completions'>, [
							{
								id: 'call_writer_sync_1',
								name: 'crew_sync_report',
								arguments: {
									summary: '已修改 ch0001 句 #001a 的对白语气。',
									focusKind: 'sentence',
									focusId: '001a',
									focusLabel: '第 1 句对白',
									chapterId: 'ch0001',
									changedTargets: ['ch0001'],
								},
							},
							{
								name: 'crew_propose_downstream',
								id: 'call_writer_propose_1',
								arguments: {
									actionKind: 'rerun_director_painter',
									targetKind: 'chapter',
									targetId: 'ch0001',
									title: '台词已修改，是否重跑导演演出与画师出图',
									reason:
										'ch0001 关键台词已更新，建议确认是否同步刷新演出与配图。',
									targetRole: 'director',
									affectedTargets: ['ch0001'],
								},
							},
						])
					}
					return emitTextTurn(
						model as Model<'openai-completions'>,
						'已完成台词润色、同步制片并提交下游确认提案。',
					)
				},
			})

			// 1. Writer chat with Anchor + Focus
			const writerRes = await scheduler.chatWithRole({
				workId: boot.workId,
				role: 'writer',
				anchorKind: 'chapter',
				anchorId: 'ch0001',
				focus: {
					kind: 'sentence',
					id: '001a',
					chapterId: 'ch0001',
					sceneId,
					sentenceId: '001a',
					label: '第 1 句对白',
				},
				message: '请把这句对白改得更有雨夜氛围。',
			})
			expect(writerRes.mode).toBe('completed')
			expect(writerRes.sessionId).toBe(existingWriterSession.sessionId)
			expect(observedPrompts[0]).toContain('[定位焦点]')
			expect(observedPrompts[0]).toContain('第 1 句对白')

			// Verify script edited on disk
			const updatedScene = (
				await boot.project.readFile(projectFiles.scene(ref, sceneId))
			).toString('utf8')
			expect(updatedScene).toContain('在这漫长雨夜里，你终于来了。')

			// Verify producer received sync entry AND pending confirm proposal
			const producerEntries = loadSessionTimeline(
				boot.project,
				boot.producerSession.sessionId,
			)
			const writerSync = producerEntries.find(
				(e) =>
					e.kind === 'sync' &&
					e.actor === 'writer' &&
					e.content.kind === 'crew_sync_report',
			)
			expect(writerSync).toBeDefined()
			const pendingProposals = boot.project.store.listProposals(boot.workId, {
				status: 'pending',
			})
			const downstreamProposal = pendingProposals.find(
				(p) => p.actionKind === 'rerun_director_painter',
			)
			expect(downstreamProposal).toBeDefined()
			expect(downstreamProposal?.status).toBe('pending')
			expect(downstreamProposal?.sessionId).toBe(boot.producerSession.sessionId)

			// 2. Painter chat with Character Anchor + Asset Focus
			const painterRes = await scheduler.chatWithRole({
				workId: boot.workId,
				role: 'painter',
				anchorKind: 'character',
				anchorId: 'alice',
				focus: {
					kind: 'asset',
					id: 'alice/casual/neutral',
					assetId: 'alice/casual/neutral',
					label: '爱丽丝常服立绘',
				},
				message: '请微调爱丽丝常服立绘的发丝高光。',
			})
			expect(painterRes.mode).toBe('completed')
			expect(painterRes.sessionId).toBe(existingPainterSession.sessionId)

			const producerEntriesAfter = loadSessionTimeline(
				boot.project,
				boot.producerSession.sessionId,
			)
			const painterSync = producerEntriesAfter.find(
				(e) =>
					e.kind === 'sync' &&
					e.actor === 'painter' &&
					e.content.kind === 'crew_sync_report',
			)
			expect(painterSync).toBeDefined()
		})
	})

	describe('W2 (4): Producer modifying WorkflowPlan and scheduler obeying', () => {
		it('obeys chapter-scope skip review + post-write pause gate, write_volume_then_paint batching, and full_auto preset', async () => {
			// 4a. Producer updates work/chapter plan via workflow_update_plan + insertPauseCheckpoint + patchWorkflowPlanStep
			const bootA = await bootstrapFromText('w2-plan-custom', {
				workId: '44444444-1111-4111-8111-111111111111',
				preset: 'default',
			})
			// 目录确认卡开卡前调度器会核对大纲骨架是否落盘：本用例聚焦步骤表
			// 调度顺序，预置已交付的分卷大纲。
			await bootA.project.write(projectFiles.skeleton(bootA.volumeId), {
				formatVersion,
				volumeId: bootA.volumeId,
				overview: '雨夜初遇后，提灯少女与同伴启程。',
				chapters: [
					{ chapterId: 'ch0001', progress: '雨夜走廊初遇' },
					{ chapterId: 'ch0002', progress: '晨光庭院启程' },
				],
			})
			await bootA.project.write(projectFiles.digest(bootA.volumeId), {
				formatVersion,
				volumeId: bootA.volumeId,
				summary: '雨夜相遇，两人结伴启程。',
			})
			const eventsA: SchedulerEvent[] = []
			const stepLogA: string[] = []

			await prepareVisualResult(bootA)
			const schedulerA = new CrewWorkflowScheduler({
				project: bootA.project,
				resolveModel: () => makeModel(),
				streamFn: (model, context) => {
					const toolResultsCount = context.messages.filter(
						(m) => m.role === 'toolResult',
					).length
					const allMsgText = JSON.stringify(context.messages)

					if (allMsgText.includes('写完后暂停确认')) {
						if (toolResultsCount === 0) {
							return emitToolCallTurn(model as Model<'openai-completions'>, [
								{
									id: 'call_plan_ch1',
									name: 'workflow_update_plan',
									arguments: {
										scopeKind: 'chapter',
										scopeId: 'ch0001',
										steps: [
											{
												id: 'chapter_write',
												role: 'writer',
												enabled: true,
												gate: 'manual',
											},
											{
												id: 'chapter_review',
												role: 'reviewer',
												enabled: false,
												gate: 'auto',
											},
										],
									},
								},
							])
						}
						return emitTextTurn(
							model as Model<'openai-completions'>,
							'已设置 ch0001 写完后人工确认并跳过审稿。',
						)
					}

					if (allMsgText.includes('执行卷大纲与资料整理')) {
						stepLogA.push('outline')
						return emitTextTurn(
							model as Model<'openai-completions'>,
							'大纲完成',
						)
					}
					if (allMsgText.includes('首章视觉定调与主视觉绘制')) {
						stepLogA.push('first_visual_paint')
						return emitTextTurn(
							model as Model<'openai-completions'>,
							'主视觉完成',
						)
					}
					if (allMsgText.includes('首章视觉定调候选资产')) {
						stepLogA.push('first_visual_inspect')
						return emitTextTurn(
							model as Model<'openai-completions'>,
							'主视觉验收',
						)
					}
					if (allMsgText.includes('舞台分镜调度')) {
						const ch = allMsgText.includes('ch0002') ? 'ch0002' : 'ch0001'
						if (!context.messages.some((m) => m.role === 'toolResult'))
							stepLogA.push(`direct:${ch}`)
						return directFixture(model, context, ch)
					}
					if (allMsgText.includes('审校章节')) {
						const ch = allMsgText.includes('ch0002') ? 'ch0002' : 'ch0001'
						if (!context.messages.some((m) => m.role === 'toolResult'))
							stepLogA.push(`review:${ch}`)
						return passFixture(model, context, ch)
					}
					if (
						allMsgText.includes('.nvs') ||
						allMsgText.includes('请创作章节') ||
						allMsgText.includes('正在创作')
					) {
						const ch = allMsgText.includes('ch0002') ? 'ch0002' : 'ch0001'
						stepLogA.push(`write:${ch}`)
						return emitTextTurn(
							model as Model<'openai-completions'>,
							`scene 场景_${ch}\nsource p0001-p0002\n\n: 内容_${ch}。`,
						)
					}
					return emitTextTurn(model as Model<'openai-completions'>, 'ok')
				},
				onEvent: (event) => eventsA.push(event),
			})

			// Producer modifies ch0001 plan via tool, and insertPauseCheckpoint adds pauseAfter: true
			await schedulerA.chatWithRole({
				workId: bootA.workId,
				role: 'producer',
				message: '请把第一章设置为写完后暂停确认，并跳过第一章审稿。',
			})
			insertPauseCheckpoint(bootA.project, {
				workId: bootA.workId,
				scopeKind: 'chapter',
				scopeId: 'ch0001',
				afterStepId: 'chapter_write',
				updatedBy: 'producer',
			})
			// Ensure ch0001 skips outline/first_visual manual gates for quick focus on ch1 write->direct
			patchWorkflowPlanStep(bootA.project, {
				workId: bootA.workId,
				scopeKind: 'work',
				scopeId: bootA.workId,
				stepId: 'outline',
				patch: { gate: 'auto' },
				updatedBy: 'producer',
			})
			patchWorkflowPlanStep(bootA.project, {
				workId: bootA.workId,
				scopeKind: 'work',
				scopeId: bootA.workId,
				stepId: 'first_chapter_visual',
				patch: { gate: 'auto' },
				updatedBy: 'producer',
			})

			schedulerA.enqueueWork(bootA.workId, { title: bootA.title })
			await schedulerA.waitForIdle(bootA.workId)

			expect(bootA.project.store.getWork(bootA.workId)?.status).toBe(
				'waiting_confirm',
			)
			expect(
				eventsA.some(
					(e) =>
						e.type === 'gate_paused' && e.gateKey === 'chapter_write:ch0001',
				),
			).toBe(true)

			await resolvePendingGate(
				bootA.project,
				bootA.workId,
				'chapter_write:ch0001',
			)
			await schedulerA.resumeWork(bootA.workId)
			await schedulerA.waitForIdle(bootA.workId)

			// ch0001 skipped review and went directly from write:ch0001 -> direct:ch0001!
			expect(stepLogA).not.toContain('review:ch0001')
			expect(stepLogA).toContain('direct:ch0001')
			expect(stepLogA.indexOf('write:ch0001')).toBeLessThan(
				stepLogA.indexOf('direct:ch0001'),
			)

			// 4b. write_volume_then_paint batching mode on 2-chapter volume
			const bootBatch = await bootstrapFromText('w2-batch-vol', {
				workId: '44444444-2222-4222-8222-222222222222',
				preset: 'full_auto',
			})
			// 目录步骤同样要求大纲骨架落盘：本用例聚焦批量调度顺序，预置已
			// 交付的分卷大纲。
			await bootBatch.project.write(projectFiles.skeleton(bootBatch.volumeId), {
				formatVersion,
				volumeId: bootBatch.volumeId,
				overview: '雨夜初遇后，提灯少女与同伴启程。',
				chapters: [
					{ chapterId: 'ch0001', progress: '雨夜走廊初遇' },
					{ chapterId: 'ch0002', progress: '晨光庭院启程' },
				],
			})
			await bootBatch.project.write(projectFiles.digest(bootBatch.volumeId), {
				formatVersion,
				volumeId: bootBatch.volumeId,
				summary: '雨夜相遇，两人结伴启程。',
			})
			setWorkflowBatchingMode(bootBatch.project, {
				workId: bootBatch.workId,
				batchingMode: 'write_volume_then_paint',
				updatedBy: 'producer',
			})
			const batchOrder: string[] = []
			await prepareVisualResult(bootBatch)
			await bootBatch.project.write(
				projectFiles.character(
					{
						level: 'work',
						volumeId: bootBatch.volumeId,
						workId: bootBatch.workId,
					},
					'alice',
				),
				{
					formatVersion,
					entries: [
						{ id: 'alice', name: '爱丽丝', aliases: [], status: 'confirmed' },
					],
				},
			)
			const schedulerBatch = new CrewWorkflowScheduler({
				project: bootBatch.project,
				resolveModel: () => makeModel(),
				streamFn: (model, context) => {
					const allMsgText = JSON.stringify(context.messages)
					if (allMsgText.includes('审校章节')) {
						const ch = allMsgText.includes('ch0002') ? 'ch0002' : 'ch0001'
						return passFixture(model, context, ch)
					}
					if (allMsgText.includes('舞台分镜调度')) {
						const ch = allMsgText.includes('ch0002') ? 'ch0002' : 'ch0001'
						if (!context.messages.some((m) => m.role === 'toolResult'))
							batchOrder.push(`direct:${ch}`)
						return directFixture(model, context, ch)
					}
					if (
						allMsgText.includes('.nvs') ||
						allMsgText.includes('请创作章节') ||
						allMsgText.includes('正在创作')
					) {
						const ch = allMsgText.includes('ch0002') ? 'ch0002' : 'ch0001'
						batchOrder.push(`write:${ch}`)
						return emitTextTurn(
							model as Model<'openai-completions'>,
							`scene 场景_${ch}\nsource p0001-p0002\n\n: 台词_${ch}。`,
						)
					}
					return emitTextTurn(model as Model<'openai-completions'>, 'ok')
				},
			})
			schedulerBatch.enqueueWork(bootBatch.workId, { title: bootBatch.title })
			await schedulerBatch.waitForIdle(bootBatch.workId)

			expect(bootBatch.project.store.getWork(bootBatch.workId)?.status).toBe(
				'done',
			)
			// BOTH ch0001 and ch0002 finish chapter_write BEFORE either chapter starts chapter_direct!
			expect(batchOrder.indexOf('write:ch0001')).toBeLessThan(
				batchOrder.indexOf('direct:ch0001'),
			)
			expect(batchOrder.indexOf('write:ch0002')).toBeLessThan(
				batchOrder.indexOf('direct:ch0001'),
			)
			expect(batchOrder.indexOf('write:ch0002')).toBeLessThan(
				batchOrder.indexOf('direct:ch0002'),
			)

			// 4c. full_auto preset runs start-to-finish with zero gate pauses
			const bootAuto = await bootstrapFromText('w2-full-auto', {
				workId: '44444444-3333-4333-8333-333333333333',
				preset: 'full_auto',
			})
			// 同上：预置已交付的分卷大纲，专注全自动门禁行为。
			await bootAuto.project.write(projectFiles.skeleton(bootAuto.volumeId), {
				formatVersion,
				volumeId: bootAuto.volumeId,
				overview: '雨夜初遇后，提灯少女与同伴启程。',
				chapters: [
					{ chapterId: 'ch0001', progress: '雨夜走廊初遇' },
					{ chapterId: 'ch0002', progress: '晨光庭院启程' },
				],
			})
			await bootAuto.project.write(projectFiles.digest(bootAuto.volumeId), {
				formatVersion,
				volumeId: bootAuto.volumeId,
				summary: '雨夜相遇，两人结伴启程。',
			})
			const autoEvents: SchedulerEvent[] = []
			await prepareVisualResult(bootAuto)
			await bootAuto.project.write(
				projectFiles.character(
					{
						level: 'work',
						volumeId: bootAuto.volumeId,
						workId: bootAuto.workId,
					},
					'alice',
				),
				{
					formatVersion,
					entries: [
						{ id: 'alice', name: '爱丽丝', aliases: [], status: 'confirmed' },
					],
				},
			)
			const schedulerAuto = new CrewWorkflowScheduler({
				project: bootAuto.project,
				resolveModel: () => makeModel(),
				streamFn: (model, context) => {
					const allMsgText = JSON.stringify(context.messages)
					const chapterId = allMsgText.includes('ch0002') ? 'ch0002' : 'ch0001'
					if (allMsgText.includes('审校章节'))
						return passFixture(model, context, chapterId)
					if (allMsgText.includes('舞台分镜调度'))
						return directFixture(model, context, chapterId)
					if (
						allMsgText.includes('.nvs') ||
						allMsgText.includes('请创作章节') ||
						allMsgText.includes('正在创作')
					) {
						const ch = allMsgText.includes('ch0002') ? 'ch0002' : 'ch0001'
						return emitTextTurn(
							model as Model<'openai-completions'>,
							`scene 场景_${ch}\nsource p0001-p0002\n\n: 自动_${ch}。`,
						)
					}
					return emitTextTurn(model as Model<'openai-completions'>, 'ok')
				},
				onEvent: (event) => autoEvents.push(event),
			})
			schedulerAuto.enqueueWork(bootAuto.workId, { title: bootAuto.title })
			await schedulerAuto.waitForIdle(bootAuto.workId)

			expect(autoEvents.filter((e) => e.type === 'gate_paused')).toEqual([])
			expect(bootAuto.project.store.getWork(bootAuto.workId)?.status).toBe(
				'done',
			)
			expect(
				bootAuto.project.store.getChapter(bootAuto.workId, 'ch0001')?.published,
			).toBe(true)
			expect(
				bootAuto.project.store.getChapter(bootAuto.workId, 'ch0002')?.published,
			).toBe(true)
		})

		it('does not open the outline gate for a persisted skeleton without its digest', async () => {
			const boot = await bootstrapFromText('w2-outline-missing', {
				workId: '44444444-4444-4444-8444-444444444444',
			})
			await boot.project.write(projectFiles.skeleton(boot.volumeId), {
				formatVersion,
				volumeId: boot.volumeId,
				overview: '第一卷大纲已保存，但摘要缺失。',
				chapters: [],
			})
			const events: SchedulerEvent[] = []
			let modelCalls = 0
			const scheduler = new CrewWorkflowScheduler({
				project: boot.project,
				resolveModel: () => makeModel(),
				// 虽然骨架已经落盘，摘要缺失时仍不得把目录确认卡作为交付。
				streamFn: (model) => {
					modelCalls += 1
					return emitTextTurn(
						model as Model<'openai-completions'>,
						'大纲整理完成。',
					)
				},
				onEvent: (event) => events.push(event),
			})

			scheduler.enqueueWork(boot.workId, { title: boot.title })
			await scheduler.waitForIdle(boot.workId)

			// 首轮和补派都缺少分卷摘要，转为 needs_attention，不打开目录确认卡。
			expect(modelCalls).toBe(2)
			expect(boot.project.store.getWork(boot.workId)?.status).toBe(
				'needs_attention',
			)
			expect(
				events.filter(
					(e) => e.type === 'step_started' && e.stepId === 'outline',
				),
			).toHaveLength(2)
			expect(
				events.some((e) => e.type === 'gate_paused' && e.gateKey === 'outline'),
			).toBe(false)
			expect(events.some((e) => e.type === 'work_needs_attention')).toBe(true)

			// 恢复制作会重新校验并再补派一次，不设补派次数上限。
			await scheduler.resumeWork(boot.workId)
			await scheduler.waitForIdle(boot.workId)
			expect(modelCalls).toBe(3)
			expect(boot.project.store.getWork(boot.workId)?.status).toBe(
				'needs_attention',
			)
		})

		it('stops during the outline skeleton read without retry dispatch, needs_attention, or the gate card', async () => {
			const boot = await bootstrapFromText('w2-outline-stop-read', {
				workId: '66666666-7777-4777-8777-777777777777',
			})
			const events: SchedulerEvent[] = []
			let modelCalls = 0
			const scheduler = new CrewWorkflowScheduler({
				project: boot.project,
				resolveModel: () => makeModel(),
				// 只回文本、从不写大纲的资料员：骨架读取必然返回缺失。
				streamFn: (model) => {
					modelCalls += 1
					return emitTextTurn(
						model as Model<'openai-completions'>,
						'大纲整理完成。',
					)
				},
				onEvent: (event) => events.push(event),
			})
			const skeletonPath = projectFiles.skeleton(boot.volumeId).path
			const originalReadOptional = boot.project.readOptional.bind(boot.project)
			const skeletonReadStarted = Promise.withResolvers<void>()
			const releaseSkeletonRead = Promise.withResolvers<void>()
			let skeletonReadGated = true
			vi.spyOn(boot.project, 'readOptional').mockImplementation(
				async (file) => {
					if (
						skeletonReadGated &&
						modelCalls > 0 &&
						file.path === skeletonPath
					) {
						skeletonReadGated = false
						skeletonReadStarted.resolve()
						await releaseSkeletonRead.promise
					}
					return originalReadOptional(file)
				},
			)

			scheduler.enqueueWork(boot.workId, { title: boot.title })
			await skeletonReadStarted.promise
			// hardStop 会同步置上中止位并等待本轮结束；骨架读取闸门必须与它
			// 并发放行，否则两边互相等待形成死锁。
			const stopPromise = scheduler.hardStopWork(
				boot.workId,
				'测试在大纲骨架读取期间停止',
			)
			releaseSkeletonRead.resolve()
			await stopPromise
			await scheduler.waitForIdle(boot.workId)

			// 骨架读取返回后先核对中止信号：停止后不再补派资料员（只有一次
			// 模型调用与一次 step_started），不写 needs_attention，也不开
			// 目录确认卡，整个流程停在本步不再推进。
			expect(modelCalls).toBe(1)
			expect(
				events.filter(
					(e) => e.type === 'step_started' && e.stepId === 'outline',
				),
			).toHaveLength(1)
			expect(
				events.some(
					(e) => e.type === 'step_completed' && e.stepId === 'outline',
				),
			).toBe(false)
			expect(events.some((e) => e.type === 'work_needs_attention')).toBe(false)
			expect(
				events.some((e) => e.type === 'gate_paused' && e.gateKey === 'outline'),
			).toBe(false)
			expect(events.some((e) => e.type === 'work_completed')).toBe(false)
			expect(boot.project.store.getWork(boot.workId)?.status).toBe('paused')
		})
	})

	describe('W2 (5): Concurrent painting (up to 8-way, base before variants), supervisor rejection/redraw, and retry exhaustion placeholder', () => {
		it('runs up to 8 concurrent jobs, enforces base-before-variant ordering, handles rejection/redraw, and lands exhausted or base-failed assets in consistent placeholder state', async () => {
			const boot = await bootstrapFromText('w2-asset-pool', {
				workId: '55555555-1111-4111-8111-111111111111',
			})
			const pool = new ConcurrentAssetPool(8)

			const tasks = [
				{
					assetId: 'alice/casual/neutral',
					kind: 'character_base' as const,
					characterId: 'alice',
				},
				{
					assetId: 'alice/casual/happy',
					kind: 'character_expression' as const,
					characterId: 'alice',
					baseAssetId: 'alice/casual/neutral',
				},
				{
					assetId: 'alice/casual/sad',
					kind: 'character_expression' as const,
					characterId: 'alice',
					baseAssetId: 'alice/casual/neutral',
				},
				{
					assetId: 'alice/casual/angry',
					kind: 'character_expression' as const,
					characterId: 'alice',
					baseAssetId: 'alice/casual/neutral',
				},
				{
					assetId: 'bob/school/neutral',
					kind: 'character_base' as const,
					characterId: 'bob',
				},
				{
					assetId: 'bob/school/happy',
					kind: 'character_expression' as const,
					characterId: 'bob',
					baseAssetId: 'bob/school/neutral',
				},
				{
					assetId: 'bob/school/sad',
					kind: 'character_expression' as const,
					characterId: 'bob',
					baseAssetId: 'bob/school/neutral',
				},
				{
					assetId: 'bob/school/surprised',
					kind: 'character_expression' as const,
					characterId: 'bob',
					baseAssetId: 'bob/school/neutral',
				},
				{
					assetId: 'courtyard/day',
					kind: 'location_base' as const,
					locationId: 'courtyard',
				},
				{
					assetId: 'courtyard/night',
					kind: 'location_variant' as const,
					locationId: 'courtyard',
					baseAssetId: 'courtyard/day',
				},
				{
					assetId: 'courtyard/rain',
					kind: 'location_variant' as const,
					locationId: 'courtyard',
					baseAssetId: 'courtyard/day',
				},
				{
					assetId: 'cg-opening',
					kind: 'cg' as const,
					chapterId: 'ch0001',
				},
				// Base failing all retries -> dependent variant must cleanly fall back without deadlocking
				{
					assetId: 'villain/dark/neutral',
					kind: 'character_base' as const,
					characterId: 'villain',
				},
				{
					assetId: 'villain/dark/smirk',
					kind: 'character_expression' as const,
					characterId: 'villain',
					baseAssetId: 'villain/dark/neutral',
				},
			]

			const startTimes = new Map<string, number>()
			const finishTimes = new Map<string, number>()
			const feedbacksSeenByAsset = new Map<string, string[]>()
			const baseConcurrencyGate = Promise.withResolvers<void>()
			let baseInFlight = 0
			const batchResult = await pool.runBatch(tasks, {
				project: boot.project,
				workId: boot.workId,
				volumeId: boot.volumeId,
				concurrency: 8,
				maxRetries: 2,
				onTaskStart: (task) => {
					startTimes.set(task.assetId, performance.now())
				},
				onTaskComplete: (res) => {
					finishTimes.set(res.assetId, performance.now())
				},
				paintAsset: async ({ task, attempt, retryFeedback }) => {
					if (retryFeedback) {
						const list = feedbacksSeenByAsset.get(task.assetId) ?? []
						list.push(retryFeedback)
						feedbacksSeenByAsset.set(task.assetId, list)
					}
					if (
						task.assetId === 'alice/casual/neutral' ||
						task.assetId === 'bob/school/neutral'
					) {
						baseInFlight += 1
						if (baseInFlight >= 2) {
							baseConcurrencyGate.resolve()
						}
						await baseConcurrencyGate.promise
					} else {
						await Promise.resolve()
					}
					if (
						task.assetId === 'cg-opening' ||
						task.assetId === 'villain/dark/neutral'
					)
						return {
							ok: false,
							errorMessage: `第 ${attempt} 次图片服务没有给出可用的图。`,
						}
					const isPortrait =
						task.kind === 'character_base' ||
						task.kind === 'character_expression'
					const bytes = isPortrait
						? await getValidPortraitPng()
						: await getValidLandscapePng()
					const registered = await registerPainterCandidate(boot.project, {
						workId: boot.workId,
						volumeId: boot.volumeId,
						assetId: task.assetId,
						kind:
							task.kind === 'character_base'
								? 'character'
								: task.kind === 'character_expression'
									? 'expression'
									: task.kind === 'location_base'
										? 'location'
										: task.kind === 'location_variant'
											? 'variant'
											: 'cg',
						imageData: bytes,
						baseAssetId: task.baseAssetId,
						promptSummary: `${task.assetId} 第 ${attempt} 次绘制`,
						actor: 'painter',
					})
					return {
						ok: true,
						versionId: registered.candidate.candidateId,
						filePath: registered.candidate.filePath,
						promptSummary: `${task.assetId} 第 ${attempt} 次绘制`,
					}
				},
				inspectAsset: async ({ task, attempt }) => {
					if (task.assetId === 'alice/casual/happy' && attempt === 1) {
						return {
							approved: false,
							feedback: '笑容弧度略僵硬，请调整嘴角并提亮眼神光。',
						}
					}
					return {
						approved: true,
						feedback: '构图与画风一致，验收通过。',
					}
				},
			})

			// Concurrency check: > 1 and <= 8
			expect(batchResult.peakConcurrency).toBeGreaterThan(1)
			expect(batchResult.peakConcurrency).toBeLessThanOrEqual(8)

			// Base-before-variant ordering check
			for (const task of tasks) {
				if (!task.baseAssetId) continue
				if (task.baseAssetId === 'villain/dark/neutral') continue
				const baseCompletedIdx = batchResult.completedOrder.indexOf(
					task.baseAssetId,
				)
				const variantStartedIdx = batchResult.startedOrder.indexOf(task.assetId)
				expect(baseCompletedIdx).toBeGreaterThanOrEqual(0)
				expect(variantStartedIdx).toBeGreaterThan(-1)
				expect(
					(startTimes.get(task.assetId) ?? 0) >=
						(finishTimes.get(task.baseAssetId) ?? Number.POSITIVE_INFINITY) - 1,
				).toBe(true)
			}

			// Rejection & redraw verification for alice/casual/happy
			const happyRes = batchResult.results.get('alice/casual/happy')
			expect(happyRes?.status).toBe('approved')
			expect(happyRes?.attempts).toBe(2)
			expect(feedbacksSeenByAsset.get('alice/casual/happy')).toEqual([
				'笑容弧度略僵硬，请调整嘴角并提亮眼神光。',
			])
			const happyVersions = listAssetCandidates(
				boot.project,
				boot.workId,
				'alice/casual/happy',
			)
			expect(happyVersions).toHaveLength(2)
			expect(happyVersions[0].state).toBe('rejected')
			expect(happyVersions[1].state).toBe('adopted')
			expect(
				boot.project.store.getAsset(boot.workId, 'alice/casual/happy')?.status,
			).toBe('drawn')

			// 同一角色的表情同时画，各用一对画师与监修会话。
			const supervisors = boot.project.store.listSessions(boot.workId, {
				role: 'art_supervisor',
				anchorKind: 'character',
				anchorId: 'alice',
			})
			const painters = boot.project.store
				.listSessions(boot.workId, {
					role: 'painter',
					anchorKind: 'character',
					anchorId: 'alice',
				})
				.map((session) => session.sessionId)
			expect(supervisors.map((s) => s.linkedSessionId).sort()).toEqual(
				painters.sort(),
			)
			expect(
				supervisors.some(({ sessionId }) =>
					loadSessionTimeline(boot.project, sessionId).some(
						(e) =>
							e.kind === 'card' &&
							JSON.stringify(e.content.card).includes('笑容弧度略僵硬'),
					),
				),
			).toBe(true)

			// Retry exhaustion placeholder verification for cg-opening
			expect(batchResult.needsAttention).toBe(true)
			expect(batchResult.placeholderAssetIds).toContain('cg-opening')
			expect(batchResult.placeholderAssetIds).toContain('villain/dark/neutral')
			expect(batchResult.placeholderAssetIds).toContain('villain/dark/smirk')

			const cgAsset = boot.project.store.getAsset(boot.workId, 'cg-opening')
			expect(cgAsset?.status).toBe('placeholder')
			expect(cgAsset?.metadata.needsAttention).toBe(true)
			expect(cgAsset?.filePath).toBeDefined()
			const cgPlaceholderBytes = await boot.project.readFile(
				cgAsset?.filePath ?? '',
			)
			expect(cgPlaceholderBytes.subarray(0, 4).toString('ascii')).toBe('RIFF')
			expect(cgPlaceholderBytes.subarray(8, 12).toString('ascii')).toBe('WEBP')

			// Dependent variant whose base failed cleanly lands in placeholder without hanging
			const smirkAsset = boot.project.store.getAsset(
				boot.workId,
				'villain/dark/smirk',
			)
			expect(smirkAsset?.status).toBe('placeholder')
			expect(smirkAsset?.metadata.needsAttention).toBe(true)

			// Owning painter session has localized Chinese placeholder warning card & producer has sync entry
			const cgPainter = boot.project.store.findSessionByAnchor(
				boot.workId,
				'painter',
				'chapter',
				'ch0001',
			)
			const cgPainterTimeline = loadSessionTimeline(
				boot.project,
				cgPainter?.sessionId ?? '',
			)
			expect(
				cgPainterTimeline.some((e) => {
					if (e.kind !== 'card') return false
					const card = e.content.card as UiCard | undefined
					return (
						card?.status === 'warning' &&
						card.title.includes('占位图') &&
						card.summary.includes('「插画」') &&
						!card.summary.includes('cg-opening')
					)
				}),
			).toBe(true)

			const producerSyncs = loadSessionTimeline(
				boot.project,
				boot.producerSession.sessionId,
			).filter(
				(e) =>
					e.kind === 'sync' && e.content.kind === 'asset_placeholder_fallback',
			)
			expect(producerSyncs.length).toBeGreaterThanOrEqual(2)
			assertNoRawJsonInCards(boot.project, boot.workId)
		})
	})

	describe('W2 (6): Restart recovery (interrupted session + dangling toolCall), atomic proposal approval, and input_hash step reuse', () => {
		it('recovers interrupted session with dangling toolCall across project reopen, enforces single-execution proposal approval, and enforces input_hash reuse boundary', async () => {
			const boot = await bootstrapFromText('w2-restart-reuse', {
				workId: '66666666-1111-4111-8111-111111111111',
				preset: 'default',
			})
			const projectRoot = boot.projectRoot

			// 6a. Persist a crashed 'running' session with a dangling toolCall + pending confirm proposal
			const crashedSession = boot.project.store.createSession({
				workId: boot.workId,
				role: 'writer',
				anchorKind: 'chapter',
				anchorId: 'ch0001',
				title: '编剧 · ch0001',
				status: 'running',
				origin: 'pipeline',
			})
			await persistAgentMessage(boot.project, crashedSession.sessionId, {
				role: 'user',
				content: [{ type: 'text', text: '请先读取第一章原文。' }],
				timestamp: 1000,
			})
			await persistAgentMessage(boot.project, crashedSession.sessionId, {
				role: 'assistant',
				content: [
					{
						type: 'toolCall',
						id: 'tc_crash_dangling',
						name: 'source_read',
						arguments: { chapterId: 'ch0001', offset: 0, limit: 20 },
					},
				],
				api: 'openai-completions',
				provider: 'custom',
				model: 'w2-main-model',
				usage: makeUsage(),
				stopReason: 'toolUse',
				timestamp: 2000,
			})

			const proposalCard = persistUiCard(
				boot.project,
				boot.producerSession.sessionId,
				{
					kind: 'proposal',
					status: 'pending_confirm',
					title: '确认重跑第一章导演',
					summary: '请确认是否重跑第一章导演。',
				},
			)
			const pendingProposal: ProposalRecord = boot.project.store.createProposal(
				{
					workId: boot.workId,
					sessionId: boot.producerSession.sessionId,
					entryId: proposalCard.entryId,
					actionKind: 'redo_chapter',
					status: 'pending',
					targetKind: 'chapter',
					targetId: 'ch0001',
					targetRevision: 1,
					summary: {
						title: '重跑第一章导演',
						payload: { chapterId: 'ch0001' },
					},
				},
			)

			// Simulate full process restart: close DomainProject & reopen fresh
			boot.project.close()
			const reopened = await DomainProject.open(projectRoot)
			openProjects.push(reopened)

			let modelCalls = 0
			let resumedSawSynthesizedToolResult = false
			const scheduler = new CrewWorkflowScheduler({
				project: reopened,
				resolveModel: () => makeModel(),
				streamFn: (model, context) => {
					modelCalls += 1
					const lastMsg = context.messages.at(-1)
					if (
						lastMsg?.role === 'toolResult' &&
						lastMsg.toolCallId === 'tc_crash_dangling'
					) {
						resumedSawSynthesizedToolResult = true
					}
					return emitTextTurn(
						model as Model<'openai-completions'>,
						`第 ${modelCalls} 次模型执行完成。`,
					)
				},
			})

			// Recover on startup
			const recovered = await scheduler.recoverOnStartup(boot.workId)
			expect(recovered).toHaveLength(1)
			expect(recovered[0]).toEqual({
				sessionId: crashedSession.sessionId,
				role: 'writer',
				synthesizedToolCallIds: ['tc_crash_dangling'],
			})
			expect(reopened.store.getSession(crashedSession.sessionId)?.status).toBe(
				'interrupted',
			)

			const recoveredMessages = await loadSessionMessages(
				reopened,
				crashedSession.sessionId,
			)
			const tail = recoveredMessages.at(-1)
			expect(tail?.role).toBe('toolResult')
			if (tail?.role === 'toolResult') {
				expect(tail.toolCallId).toBe('tc_crash_dangling')
				expect(tail.isError).toBe(true)
			}

			// Seamlessly continue the interrupted pi Agent without protocol error
			const runtime = scheduler.getRuntime(boot.workId)
			const resumed = await runtime.runSession({
				sessionId: crashedSession.sessionId,
				model: makeModel(),
				systemPrompt: '你是编剧。',
				tools: [],
				streamFn: (model, context) => {
					modelCalls += 1
					const lastMsg = context.messages.at(-1)
					if (
						lastMsg?.role === 'toolResult' &&
						lastMsg.toolCallId === 'tc_crash_dangling'
					) {
						resumedSawSynthesizedToolResult = true
					}
					return emitTextTurn(
						model as Model<'openai-completions'>,
						'已从中断恢复并继续完成。',
					)
				},
			})
			expect(resumedSawSynthesizedToolResult).toBe(true)
			expect(resumed.session.status).toBe('done')

			// 6b. Post-restart atomic single-execution proposal approval
			let executorCalls = 0
			const [res1, res2] = await Promise.all([
				runtime.approveProposal(pendingProposal.proposalId, {
					execute: async () => {
						executorCalls += 1
						await Promise.resolve()
						return { ok: true }
					},
				}),
				runtime.approveProposal(pendingProposal.proposalId, {
					execute: async () => {
						executorCalls += 1
						return { ok: true }
					},
				}),
			])
			expect(executorCalls).toBe(1)
			const results = [res1, res2]
			expect(results.filter((r) => r.ok)).toHaveLength(1)
			expect(results.find((r) => !r.ok)).toMatchObject({
				ok: false,
				reason: 'already_resolved',
			})
			expect(
				reopened.store.getProposal(pendingProposal.proposalId)?.status,
			).toBe('executed')

			// Also verify direct approvePendingProposal helper consistency
			expect(approvePendingProposal).toBeDefined()

			// 6c. Step-level input_hash reuse boundary via CrewWorkflowScheduler
			const reuseEvents: SchedulerEvent[] = []
			let outlineModelCalls = 0
			const reuseBoot = await bootstrapFromText('w2-step-reuse', {
				workId: '66666666-2222-4222-8222-222222222222',
				preset: 'default',
			})
			// 目录确认卡开卡前调度器会核对大纲骨架是否落盘：本用例聚焦
			// input_hash 复用边界，预置已交付的分卷大纲。
			await reuseBoot.project.write(projectFiles.skeleton(reuseBoot.volumeId), {
				formatVersion,
				volumeId: reuseBoot.volumeId,
				overview: '雨夜初遇后，提灯少女与同伴启程。',
				chapters: [
					{ chapterId: 'ch0001', progress: '雨夜走廊初遇' },
					{ chapterId: 'ch0002', progress: '晨光庭院启程' },
				],
			})
			await reuseBoot.project.write(projectFiles.digest(reuseBoot.volumeId), {
				formatVersion,
				volumeId: reuseBoot.volumeId,
				summary: '雨夜相遇，两人结伴启程。',
			})
			const reuseScheduler = new CrewWorkflowScheduler({
				project: reuseBoot.project,
				resolveModel: () => makeModel(),
				streamFn: (model) => {
					outlineModelCalls += 1
					return emitTextTurn(
						model as Model<'openai-completions'>,
						'大纲整理完成。',
					)
				},
				onEvent: (event) => reuseEvents.push(event),
			})

			// Run 1: outline runs fresh and pauses at outline manual gate
			reuseScheduler.enqueueWork(reuseBoot.workId, { title: reuseBoot.title })
			await reuseScheduler.waitForIdle(reuseBoot.workId)
			expect(outlineModelCalls).toBe(1)
			expect(reuseBoot.archivistSession.origin).toBe('pipeline')
			expect(
				reuseEvents.some(
					(e) =>
						e.type === 'step_completed' && e.stepId === 'outline' && !e.reused,
				),
			).toBe(true)

			// 队列遇阻不会擅自调模型。这里显式重算同一步，仅验证其输入摘要与复用边界。
			await reuseScheduler.resumeWork(reuseBoot.workId)
			expect(reuseScheduler.getQueueSnapshot().activeWorkId).toBeNull()
			expect(outlineModelCalls).toBe(1)
			// Run 2 (unchanged inputs): step_reused fires, model call count stays 1!
			reuseEvents.length = 0
			expect((await reuseScheduler.runWork(reuseBoot.workId)).status).toBe(
				'waiting_confirm',
			)
			await reuseScheduler.waitForIdle(reuseBoot.workId)
			expect(outlineModelCalls).toBe(1)
			expect(
				reuseEvents.some(
					(e) => e.type === 'step_reused' && e.stepId === 'outline',
				),
			).toBe(true)

			// Mark steered = true -> must NOT reuse!
			reuseBoot.project.store.markSessionSteered(
				reuseBoot.archivistSession.sessionId,
				true,
			)
			reuseEvents.length = 0
			expect((await reuseScheduler.runWork(reuseBoot.workId)).status).toBe(
				'waiting_confirm',
			)
			await reuseScheduler.waitForIdle(reuseBoot.workId)
			expect(outlineModelCalls).toBe(2)
			expect(
				reuseEvents.some(
					(e) => e.type === 'step_reused' && e.stepId === 'outline',
				),
			).toBe(false)

			// Reset steered=false -> step matches inputHash & steered=false, so it reuses!
			reuseBoot.project.store.markSessionSteered(
				reuseBoot.archivistSession.sessionId,
				false,
			)
			expect((await reuseScheduler.runWork(reuseBoot.workId)).status).toBe(
				'waiting_confirm',
			)
			await reuseScheduler.waitForIdle(reuseBoot.workId)
			expect(outlineModelCalls).toBe(2)

			// Add role rule -> changes inputHash -> runs fresh!
			reuseBoot.project.store.addRoleRule({
				workId: reuseBoot.workId,
				role: 'archivist',
				text: '保留所有地名英文注记',
			})
			expect((await reuseScheduler.runWork(reuseBoot.workId)).status).toBe(
				'waiting_confirm',
			)
			await reuseScheduler.waitForIdle(reuseBoot.workId)
			expect(outlineModelCalls).toBe(3)
		})
	})

	describe('W2 (7): Stall guard (tool doom-loop nudge+abort, stream idle/repetition), no fixed turn cap, and stateless style-library without project.db', () => {
		it('nudges then aborts tool doom-loop, detects stream idle & repetition stalls, allows 14+ productive turns without cap, and runs style-library without project.db', async () => {
			const boot = await bootstrapFromText('w2-stall-guard', {
				workId: '77777777-1111-4111-8111-111111111111',
			})
			const runtime = new RoleSessionRuntime({ project: boot.project })

			// 7a. Tool doom-loop: steer nudge then abort with AgentRuntimeError(tool_loop_stall)
			const loopSession = boot.project.store.createSession({
				workId: boot.workId,
				role: 'writer',
				anchorKind: 'chapter',
				anchorId: 'ch0001',
				title: '工具循环测试',
				status: 'idle',
				origin: 'user',
			})
			let loopTurns = 0
			let nudgeSeenInContext = false
			let nudgeCountFromHook = 0

			const inspectTool = {
				name: 'check_line',
				label: '检查台词',
				description: '检查台词',
				parameters: obj({ lineId: str() }),
				execute: async () => ({
					content: [
						{ type: 'text' as const, text: '内容完全一致，未发现变化。' },
					],
					details: undefined,
				}),
				present: () => ({
					kind: 'tool_result' as const,
					status: 'success' as const,
					title: '检查台词',
					summary: '已完成',
				}),
			}

			let loopError: unknown
			try {
				await runtime.runSession({
					sessionId: loopSession.sessionId,
					model: makeModel(),
					systemPrompt: '你是编剧。',
					tools: [inspectTool],
					prompt: '检查这句台词。',
					stallGuard: {
						onNudge: () => {
							nudgeCountFromHook += 1
						},
					},
					streamFn: (model, context) => {
						loopTurns += 1
						if (loopTurns === 4) {
							nudgeSeenInContext = context.messages.some(
								(m) =>
									m.role === 'user' &&
									Array.isArray(m.content) &&
									m.content.some(
										(b) =>
											b.type === 'text' &&
											b.text.includes('请不要再重复相同调用'),
									),
							)
						}
						return emitToolCallTurn(model as Model<'openai-completions'>, [
							{
								id: `call_loop_${loopTurns}`,
								name: 'check_line',
								arguments: { lineId: '001a' },
							},
						])
					},
				})
			} catch (err) {
				loopError = err
			}
			expect(nudgeCountFromHook).toBe(1)
			expect(nudgeSeenInContext).toBe(true)
			expect(loopTurns).toBe(4)
			expect(loopError).toBeInstanceOf(AgentRuntimeError)
			expect((loopError as AgentRuntimeError).code).toBe('tool_loop_stall')
			expect((loopError as AgentRuntimeError).message).not.toMatch(/^\s*\{/)

			// 7b. Stream idle stall detection
			const idleSession = boot.project.store.createSession({
				workId: boot.workId,
				role: 'writer',
				anchorKind: 'chapter',
				anchorId: 'ch0001',
				title: '流空闲测试',
				status: 'idle',
				origin: 'user',
			})
			let idleError: unknown
			try {
				await runtime.runSession({
					sessionId: idleSession.sessionId,
					model: makeModel(),
					systemPrompt: '你是编剧。',
					tools: [],
					prompt: '开始写作。',
					stallGuard: { streamIdleTimeoutMs: 40 },
					streamFn: (model, _ctx, opts) => {
						const typedModel = model as Model<'openai-completions'>
						const stream = createAssistantMessageEventStream()
						queueMicrotask(() => {
							stream.push({
								type: 'start',
								partial: makePendingMessage(typedModel),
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
					},
				})
			} catch (err) {
				idleError = err
			}
			expect(idleError).toBeInstanceOf(AgentRuntimeError)
			expect((idleError as AgentRuntimeError).code).toBe('model_stream_idle')

			// 7c. Stream repetition stall detection
			const repSession = boot.project.store.createSession({
				workId: boot.workId,
				role: 'writer',
				anchorKind: 'chapter',
				anchorId: 'ch0001',
				title: '复读检测测试',
				status: 'idle',
				origin: 'user',
			})
			const repeatedUnit = '雨滴不断落在旧校舍玻璃窗上。'
			let repError: unknown
			try {
				await runtime.runSession({
					sessionId: repSession.sessionId,
					model: makeModel(),
					systemPrompt: '你是编剧。',
					tools: [],
					prompt: '开始写作。',
					streamFn: (model) => {
						const typedModel = model as Model<'openai-completions'>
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
								acc += repeatedUnit
								stream.push({
									type: 'text_delta',
									contentIndex: 0,
									delta: repeatedUnit,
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
					},
				})
			} catch (err) {
				repError = err
			}
			expect(repError).toBeInstanceOf(AgentRuntimeError)
			expect((repError as AgentRuntimeError).code).toBe(
				'model_repetition_stall',
			)

			// 7d. NO fixed turn cap blocking productive long runs (14 distinct tool calls)
			const longSession = boot.project.store.createSession({
				workId: boot.workId,
				role: 'writer',
				anchorKind: 'chapter',
				anchorId: 'ch0001',
				title: '长流程无硬上限测试',
				status: 'idle',
				origin: 'user',
			})
			const executedSteps: number[] = []
			const advanceTool = {
				name: 'advance_beat',
				label: '推进场次',
				description: '推进单个场次',
				parameters: obj({ beat: int({ minimum: 1 }) }),
				execute: async (_id: string, params: { beat: number }) => {
					executedSteps.push(params.beat)
					return {
						content: [
							{ type: 'text' as const, text: `第 ${params.beat} 拍已落盘。` },
						],
						details: { beat: params.beat },
					}
				},
				present: (_args: { beat: number }) => ({
					kind: 'tool_result' as const,
					status: 'success' as const,
					title: '推进场次',
					summary: '已完成',
				}),
			}
			let longTurn = 0
			const longRes = await runtime.runSession({
				sessionId: longSession.sessionId,
				model: makeModel(),
				systemPrompt: '你是编剧。',
				tools: [advanceTool],
				prompt: '依次编写 14 个节拍。',
				streamFn: (model) => {
					longTurn += 1
					if (longTurn <= 14) {
						return emitToolCallTurn(model as Model<'openai-completions'>, [
							{
								id: `call_beat_${longTurn}`,
								name: 'advance_beat',
								arguments: { beat: longTurn },
							},
						])
					}
					return emitTextTurn(
						model as Model<'openai-completions'>,
						'14 个节拍全部顺利完成。',
					)
				},
			})
			expect(longTurn).toBe(15)
			expect(executedSteps).toEqual([
				1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14,
			])
			expect(longRes.stallNudges).toBe(0)
			expect(longRes.session.status).toBe('done')

			// 7e. Stateless style-library runs via committed strict cassette with ZERO project.db
			vi.stubEnv('NL_REPLAY', 'strict')
			vi.stubEnv('NL_CASSETTE_DIR', 'tests/fixtures/cassettes/style-library')
			vi.stubGlobal('fetch', async () => {
				throw new Error('Network forbidden in strict style-library replay')
			})

			const styleRoot = join(scratchDir, 'stateless-style-lib')
			const styleStore = createStyleLibraryStore(join(styleRoot, 'styles'))
			const style = await styleStore.create({
				name: '赛璐璐校园风',
			})
			for (const key of runnerReferenceKeys) {
				await styleStore.addReference(style.id, {
					fileName: `${key}.png`,
					bytes: new Uint8Array(
						await referencePng(key, { mono: key === 'ink' }),
					),
				})
			}

			const stepCtx: StepContext = {
				styleId: style.id,
				store: styleStore,
				signal: new AbortController().signal,
				vision: visionFor('runner-full'),
				render: undefined,
				progress: () => {},
				recordUsage: { text() {}, image() {} },
			}

			await runClassify(stepCtx)
			await runDescribe(stepCtx)

			const finalStyle = await styleStore.get(style.id)
			expect(finalStyle.steps.classify.state).toBe('done')
			expect(finalStyle.steps.describe.state).toBe('done')
			expect(finalStyle.references.every((r) => r.classified)).toBe(true)
			expect(finalStyle.generatedDescription).toBe(
				formatDescriptionWire(scriptedDescription),
			)
			const styleFiles = await collectFileNamesRecursive(styleRoot)
			expect(styleFiles).not.toContain('project.db')
		})
	})
})
