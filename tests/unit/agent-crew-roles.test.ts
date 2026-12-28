import fs from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentToolResult, StreamFn } from '@earendil-works/pi-agent-core'
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type Model,
	type TextContent,
	type Usage,
} from '@earendil-works/pi-ai'
import {
	type Chapter,
	type Character,
	formatVersion,
	projectFiles,
	type Series,
	type Work,
} from '@novelive/format/model'
import { compileScript } from '@novelive/format/script'
import sharp from 'sharp'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
	type CrewTool,
	presentCrewToolCall,
	RoleSessionRuntime,
	type UiCard,
} from '../../packages/creator/src/agent-runtime'
import {
	applyReplacements,
	roleModelDefaults,
} from '../../packages/creator/src/config'
import { defaultConfig } from '../../packages/creator/src/config/resolve'
import type { Config } from '../../packages/creator/src/contract/config-schema'
import {
	ALL_CREW_TOOL_NAMES,
	ALL_ROLE_DEFINITIONS,
	type ArtImageEngine,
	type ArtPaintReference,
	assembleRoleSession,
	assembleRoleTools,
	buildAppearanceLock,
	buildColorLock,
	buildRoleSystemPrompt,
	buildWriterDraftContext,
	type CrewConfigLike,
	type CrewToolsetContext,
	compileArtPrompt,
	createAllCrewTools,
	createWriterChapterDraftHook,
	formatMessageFocusContext,
	getRoleDefinition,
	isAnchorAllowedForRole,
	listRolePromptTemplates,
	loadRolePromptTemplate,
	PAINTER_VARIANT_DEFAULT_SLOT,
	ROLE_TOOL_NAMES,
	RoleBoundaryError,
	resolveCrewRoleModel,
	type WriterConfigSnapshot,
	type WriterConfigStore,
} from '../../packages/creator/src/crew'
import {
	clearRolePromptTemplateCache,
	EMBEDDED_ROLE_PROMPTS,
} from '../../packages/creator/src/crew/roles/prompts'
import {
	type AnchorKind,
	CREW_ROLES,
	type CrewRole,
	DomainProject,
	saveSceneScript,
} from '../../packages/creator/src/domain'
import {
	adoptFormalAssetCandidate,
	listAssetCandidates,
} from '../../packages/creator/src/domain/assets'
import { resolveInheritedBible } from '../../packages/creator/src/domain/bible'
import { evaluateWorkflowPlan } from '../../packages/creator/src/domain/settings'
import {
	indexImportedSource,
	SourceIndex,
} from '../../packages/creator/src/domain/source'

const VOLUME_ID = 'v1'
const WORK_ID = '2c5944d1-f965-4db5-bfd9-ffb3863f041b'
const CHAPTER_1 = 'ch1'
const CHAPTER_2 = 'ch2'

const baseSeries: Series = {
	formatVersion,
	seriesId: 'agent-crew-roles-series',
	title: '制作组角色测试系列',
	volumeIds: [VOLUME_ID],
}

const tempRoots: string[] = []

afterEach(async () => {
	while (tempRoots.length > 0) {
		const dir = tempRoots.pop()
		if (dir) {
			await rm(dir, { recursive: true, force: true })
		}
	}
})

function requirePresent<T>(value: T | undefined | null, label: string): T {
	if (value === undefined || value === null) {
		throw new Error(`Expected defined value for ${label}`)
	}
	return value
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

async function makeTempProject(
	prefix: string,
	options?: {
		chapters?: Array<{ id: string; title: string; seq: number }>
		targetLanguage?: string
	},
): Promise<{ root: string; project: DomainProject }> {
	const tempParent = await mkdtemp(join(tmpdir(), `novelive-${prefix}-`))
	tempRoots.push(tempParent)
	const root = join(tempParent, 'project')
	const project = await DomainProject.create(root, baseSeries)

	const chapters = options?.chapters ?? [
		{ id: CHAPTER_1, title: '第一章：初遇', seq: 1 },
		{ id: CHAPTER_2, title: '第二章：重逢', seq: 2 },
	]
	const targetLanguage = options?.targetLanguage ?? '简体中文'

	await project.write(projectFiles.volume(VOLUME_ID), {
		formatVersion,
		volumeId: VOLUME_ID,
		title: '第一卷',
		workIds: [WORK_ID],
	})

	const workDoc: Work = {
		formatVersion,
		workId: WORK_ID,
		title: '星海测试作品',
		chapterIds: chapters.map((c) => c.id),
		version: 1,
		minReaderVersion: formatVersion,
		appVersion: '0.1.0',
		language: targetLanguage,
		settings: {
			adaptation: 'balanced',
			stagingDensity: 'standard',
			requirements: '',
			rules: [],
			chapterRules: {},
			fidelityReview: true,
			styleReview: true,
			autoFinalize: false,
			confirmFirstChapter: true,
			customMarks: {},
			outputResolution: '2K',
		},
	}
	await project.write(projectFiles.work(VOLUME_ID, WORK_ID), workDoc)
	project.store.upsertWork({
		workId: WORK_ID,
		volumeId: VOLUME_ID,
		title: '星海测试作品',
		status: 'running',
	})

	for (const ch of chapters) {
		const chDoc: Chapter = {
			formatVersion,
			chapterId: ch.id,
			title: ch.title,
			sceneIds: [],
			paragraphIds: [],
			cg: [],
		}
		await project.write(
			projectFiles.chapter({
				volumeId: VOLUME_ID,
				workId: WORK_ID,
				chapterId: ch.id,
			}),
			chDoc,
		)
		project.store.upsertChapter({
			workId: WORK_ID,
			chapterId: ch.id,
			volumeId: VOLUME_ID,
			title: ch.title,
			seq: ch.seq,
			status: 'writing',
			revision: 1,
		})
	}

	return { root, project }
}
function createRoleSession(
	project: DomainProject,
	role: CrewRole,
	anchorKind: AnchorKind,
	anchorId: string,
) {
	return project.store.createSession({
		workId: WORK_ID,
		role,
		anchorKind,
		anchorId,
		title: `${role}-${anchorKind}-${anchorId}`,
		origin: 'user',
	})
}

function makeToolbox(ctx: CrewToolsetContext) {
	const tools = createAllCrewTools(ctx)
	const byName = new Map(tools.map((tool) => [tool.name, tool]))
	return {
		tool(name: string): CrewTool {
			return requirePresent(byName.get(name), `tool ${name}`)
		},
		exec(
			name: string,
			callId: string,
			args: Record<string, unknown>,
			signal?: AbortSignal,
		) {
			return requirePresent(byName.get(name), `tool ${name}`).execute(
				callId,
				args,
				signal,
			)
		},
	}
}

function getDetails<T>(result: AgentToolResult<unknown>): T {
	return result.details as T
}

async function makeValidTransparentSpritePng(
	width = 256,
	height = 384,
): Promise<Buffer> {
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
		<rect x="64" y="48" width="${width - 128}" height="${height - 48}" fill="#4a7c9b" rx="24"/>
		<circle cx="${width / 2}" cy="108" r="34" fill="#f2d2bd"/>
	</svg>`
	return sharp(Buffer.from(svg)).png().toBuffer()
}

async function makeOpaquePng(width = 256, height = 384): Promise<Buffer> {
	return sharp({
		create: {
			width,
			height,
			channels: 3,
			background: { r: 80, g: 120, b: 160 },
		},
	})
		.png()
		.toBuffer()
}

async function makeEdgeTouchingSpritePng(
	width = 256,
	height = 384,
): Promise<Buffer> {
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
		<rect x="0" y="0" width="${width}" height="240" fill="#4a7c9b"/>
	</svg>`
	return sharp(Buffer.from(svg)).png().toBuffer()
}

function collectUiCardStrings(card: UiCard): string[] {
	const texts: string[] = [card.title, card.summary]
	if (card.fields) {
		for (const field of card.fields) {
			texts.push(field.label, field.value)
		}
	}
	if (card.badges) {
		texts.push(...card.badges)
	}
	if (card.actions) {
		for (const action of card.actions) {
			texts.push(action.label)
		}
	}
	if (card.error) {
		texts.push(card.error.title, card.error.message, card.error.suggestion)
	}
	return texts
}

describe('agent-crew roles, tools, wiring, and safety audit', () => {
	describe('1. 7-role declarative registry, prompts, anchors, focus, and tool subsets', () => {
		it('loads non-empty Chinese prompt templates for all 7 roles and renders placeholders', () => {
			expect(ALL_ROLE_DEFINITIONS).toHaveLength(7)
			const templates = listRolePromptTemplates()
			expect(Object.keys(templates).sort()).toEqual([...CREW_ROLES].sort())

			for (const role of CREW_ROLES) {
				const raw = loadRolePromptTemplate(role)
				expect(raw.trim().length).toBeGreaterThan(50)
				expect(raw).toMatch(/[\u4e00-\u9fff]/)

				const rendered = buildRoleSystemPrompt(role, {
					targetLanguage: '简体中文',
					workTitle: '星海测试作品',
				})
				expect(rendered).not.toContain('{{targetLanguage}}')
				expect(rendered).not.toContain('{{workTitle}}')
			}
		})

		it('keeps EMBEDDED_ROLE_PROMPTS byte-identical to on-disk .md templates and falls back when .md is missing', async () => {
			const promptsDir = join(
				process.cwd(),
				'packages/creator/src/crew/roles/prompts',
			)
			for (const role of CREW_ROLES) {
				const onDisk = await readFile(join(promptsDir, `${role}.md`), 'utf8')
				expect(EMBEDDED_ROLE_PROMPTS[role]).toBe(onDisk)
			}

			clearRolePromptTemplateCache()
			const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation(() => {
				const err = Object.assign(new Error('ENOENT: no such file'), {
					code: 'ENOENT',
				})
				throw err
			})
			try {
				for (const role of CREW_ROLES) {
					const loaded = loadRolePromptTemplate(role)
					expect(loaded).toBe(EMBEDDED_ROLE_PROMPTS[role])
				}
			} finally {
				readSpy.mockRestore()
				clearRolePromptTemplateCache()
			}
		})

		it('enforces exact SessionAnchor boundaries per role including 1:1 art_supervisor link', async () => {
			const { project } = await makeTempProject('anchors')
			const producerSession = createRoleSession(
				project,
				'producer',
				'work',
				WORK_ID,
			)

			expect(isAnchorAllowedForRole('writer', 'chapter')).toBe(true)
			expect(isAnchorAllowedForRole('writer', 'rule_topic')).toBe(true)
			expect(isAnchorAllowedForRole('writer', 'style')).toBe(false)
			expect(isAnchorAllowedForRole('writer', 'work')).toBe(false)

			expect(isAnchorAllowedForRole('producer', 'work')).toBe(true)
			expect(isAnchorAllowedForRole('producer', 'rule_topic')).toBe(false)
			expect(isAnchorAllowedForRole('producer', 'chapter')).toBe(false)

			expect(isAnchorAllowedForRole('archivist', 'import')).toBe(true)
			expect(isAnchorAllowedForRole('archivist', 'volume')).toBe(true)
			expect(isAnchorAllowedForRole('archivist', 'bible')).toBe(true)
			expect(isAnchorAllowedForRole('archivist', 'chapter')).toBe(false)

			expect(isAnchorAllowedForRole('reviewer', 'chapter')).toBe(true)
			expect(isAnchorAllowedForRole('reviewer', 'style')).toBe(false)
			expect(isAnchorAllowedForRole('director', 'chapter')).toBe(true)
			expect(isAnchorAllowedForRole('director', 'work')).toBe(false)

			expect(isAnchorAllowedForRole('painter', 'style')).toBe(true)
			expect(isAnchorAllowedForRole('painter', 'character')).toBe(true)
			expect(isAnchorAllowedForRole('painter', 'location')).toBe(true)
			expect(isAnchorAllowedForRole('painter', 'cg')).toBe(true)
			expect(isAnchorAllowedForRole('painter', 'chapter')).toBe(true)
			expect(isAnchorAllowedForRole('painter', 'work')).toBe(false)

			expect(isAnchorAllowedForRole('art_supervisor', 'style')).toBe(true)
			expect(isAnchorAllowedForRole('art_supervisor', 'character')).toBe(true)
			expect(isAnchorAllowedForRole('art_supervisor', 'work')).toBe(false)
			expect(getRoleDefinition('art_supervisor').linkedToRole).toBe('painter')

			const baseCtx = {
				project,
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				sessionId: producerSession.sessionId,
			}

			expect(() =>
				assembleRoleSession({
					role: 'writer',
					anchorKind: 'style',
					anchorId: 'default',
					context: baseCtx,
				}),
			).toThrow(RoleBoundaryError)

			expect(() =>
				assembleRoleSession({
					role: 'producer',
					anchorKind: 'chapter',
					anchorId: CHAPTER_1,
					context: baseCtx,
				}),
			).toThrow(RoleBoundaryError)

			const validWriter = assembleRoleSession({
				role: 'writer',
				anchorKind: 'chapter',
				anchorId: CHAPTER_1,
				context: baseCtx,
				promptVars: { targetLanguage: '简体中文' },
				focus: {
					kind: 'sentence',
					id: 'a1b2',
					label: '女主初登场台词',
					chapterId: CHAPTER_1,
					sceneId: '00000001',
					sentenceId: 'a1b2',
				},
			})
			expect(validWriter.definition.id).toBe('writer')
			const painter = (requirements?: string) =>
				assembleRoleSession({
					role: 'painter',
					anchorKind: 'chapter',
					anchorId: CHAPTER_1,
					context: baseCtx,
					requirements,
				}).systemPrompt
			expect(painter('故事搬到异世界王都')).toContain('故事搬到异世界王都')
			expect(painter()).not.toContain('改编要求\n')
			expect(validWriter.focusContext).toContain('[定位焦点]')
			expect(validWriter.focusContext).toContain('女主初登场台词（a1b2）')
			expect(validWriter.focusContext).toContain('#a1b2')
			expect(validWriter.focusContext).toContain('场次：00000001')

			const sceneFocus = formatMessageFocusContext({
				kind: 'scene',
				id: '00000002',
				chapterId: CHAPTER_2,
				sceneId: '00000002',
			})
			expect(sceneFocus).toContain('类型：场次')
			expect(sceneFocus).toContain('章节：ch2')

			const assetFocus = formatMessageFocusContext({
				kind: 'asset',
				id: 'lin/neutral',
				assetId: 'lin/neutral',
			})
			expect(assetFocus).toContain('类型：视觉素材')
			expect(assetFocus).toContain('素材：lin/neutral')

			const charFocus = formatMessageFocusContext({
				kind: 'character',
				id: 'lin',
				label: '林晚',
			})
			expect(charFocus).toContain('类型：角色')
			expect(charFocus).toContain('林晚（lin）')
		})

		it('wires exact tool subsets via assembleRoleTools for every single one of the 7 roles', async () => {
			const { project } = await makeTempProject('tool-subsets')
			const session = createRoleSession(project, 'producer', 'work', WORK_ID)
			const baseCtx = {
				project,
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				sessionId: session.sessionId,
			}

			for (const role of CREW_ROLES) {
				const roleTools = assembleRoleTools(role, baseCtx)
				const actualNames = roleTools.map((t) => t.name).sort()
				const expectedNames = [...ROLE_TOOL_NAMES[role]].sort()
				expect(actualNames).toEqual(expectedNames)
			}

			const byRole = Object.fromEntries(
				CREW_ROLES.map((role) => [
					role,
					new Set(assembleRoleTools(role, baseCtx).map((t) => t.name)),
				]),
			) as Record<CrewRole, Set<string>>

			expect(byRole.reviewer.has('edit_scene')).toBe(false)
			expect(byRole.reviewer.has('crew_propose_downstream')).toBe(true)

			expect(byRole.producer.has('edit_scene')).toBe(true)
			expect(byRole.producer.has('art_paint')).toBe(true)
			expect(byRole.producer.has('bible_write')).toBe(true)
			expect(byRole.producer.has('art_direct')).toBe(false)
			expect(byRole.producer.has('art_inspect')).toBe(false)
			expect(byRole.producer.has('review_submit')).toBe(false)

			expect(byRole.writer.has('bible_write')).toBe(false)
			expect(byRole.writer.has('art_paint')).toBe(false)
			expect(byRole.writer.has('source_read_notes')).toBe(false)

			expect(byRole.painter.has('art_paint')).toBe(true)
			expect(byRole.painter.has('assets_read')).toBe(true)
			expect(byRole.painter.has('art_inspect')).toBe(false)

			expect(byRole.art_supervisor.has('art_inspect')).toBe(true)
			expect(byRole.art_supervisor.has('assets_read')).toBe(true)
			expect(byRole.art_supervisor.has('art_paint')).toBe(false)
		})
	})

	describe('2. converged 7-role config wiring & model fallback chain', () => {
		it('accepts real Config directly as CrewConfigLike and resolves role slots, overrides, painterVariant, and vision guard', () => {
			const cfg: Config = defaultConfig()
			cfg.models.main = {
				format: 'openai-completions',
				compat: 'auto',
				baseUrl: 'https://relay.invalid/v1',
				model: 'gpt-4o',
				contextWindow: 128_000,
				apiKey: 'sk-main',
				inheritFast: false,
			}

			const crewCfg: CrewConfigLike = cfg
			expect(roleModelDefaults.painterVariant).toBe(
				PAINTER_VARIANT_DEFAULT_SLOT,
			)

			const archivistRes = resolveCrewRoleModel(crewCfg, 'archivist')
			expect(archivistRes.ok).toBe(true)
			if (archivistRes.ok) {
				expect(archivistRes.slot).toBe('main')
				expect(archivistRes.fallbackFrom).toBe('fast')
				expect(archivistRes.resolved.model).toBe('gpt-4o')
			}

			const writerRes = resolveCrewRoleModel(crewCfg, 'writer')
			expect(writerRes.ok).toBe(true)
			if (writerRes.ok) {
				expect(writerRes.slot).toBe('main')
				expect(writerRes.fallbackFrom).toBe('writing')
			}

			const variantRes = resolveCrewRoleModel(crewCfg, 'painter', {
				isPainterVariant: true,
			})
			expect(variantRes.ok).toBe(true)
			if (variantRes.ok) {
				expect(variantRes.isPainterVariant).toBe(true)
				expect(variantRes.slot).toBe('main')
				expect(variantRes.fallbackFrom).toBe('fast')
			}

			const cfgWithOverrides: Config = {
				...cfg,
				providers: [
					{
						id: 'p1',
						name: 'Provider1',
						format: 'openai-completions',
						compat: 'openai',
						baseUrl: 'https://p1.invalid/v1',
						apiKey: 'sk-p1',
						models: [
							{
								id: 'global-writer',
								name: 'global-writer',
								kind: 'text',
								vision: false,
							},
							{
								id: 'work-writer',
								name: 'work-writer',
								kind: 'text',
								vision: false,
							},
							{
								id: 'non-vision-main',
								name: 'deepseek-chat',
								kind: 'text',
								vision: false,
							},
						],
					},
				],
				production: {
					roleModels: {
						writer: { providerId: 'p1', modelId: 'global-writer' },
					},
					writer: {
						style: '',
						constraints: '',
						replacements: [],
					},
				},
			}

			const globalRes = resolveCrewRoleModel(cfgWithOverrides, 'writer')
			expect(globalRes.ok).toBe(true)
			if (globalRes.ok) {
				expect(globalRes.resolved.model).toBe('global-writer')
			}

			const workOverrideRes = resolveCrewRoleModel(cfgWithOverrides, 'writer', {
				workOverrides: {
					writer: { providerId: 'p1', modelId: 'work-writer' },
				},
			})
			expect(workOverrideRes.ok).toBe(true)
			if (workOverrideRes.ok) {
				expect(workOverrideRes.resolved.model).toBe('work-writer')
			}

			const supervisorFallbackRes = resolveCrewRoleModel(
				cfgWithOverrides,
				'art_supervisor',
			)
			expect(supervisorFallbackRes.ok).toBe(true)
			if (supervisorFallbackRes.ok) {
				expect(supervisorFallbackRes.slot).toBe('main')
				expect(supervisorFallbackRes.fallbackFrom).toBe('visual')
				expect(supervisorFallbackRes.resolved.vision).toBe(true)
			}

			const noVisionCfg: CrewConfigLike = {
				models: {
					main: {
						format: 'openai-completions',
						compat: 'deepseek',
						baseUrl: 'https://ds.invalid/v1',
						model: 'deepseek-chat',
						contextWindow: 64_000,
						apiKey: 'sk-ds',
						inheritFast: false,
					},
				},
			}
			const noVisionRes = resolveCrewRoleModel(noVisionCfg, 'art_supervisor')
			expect(noVisionRes.ok).toBe(false)
			if (!noVisionRes.ok) {
				expect(noVisionRes.reason).toBe('vision_required')
				expect(noVisionRes.canSkipSupervisor).toBe(true)
				expect(noVisionRes.userMessage).toMatch(/[\u4e00-\u9fff]/)
			}
		})
	})

	describe('3. all 8 domain tool groups & role write boundaries', () => {
		it('source tools: paginated reads via SourceIndex and disk fallback, .notes separation, search, volume edits, illustrations, and writer boundary', async () => {
			const { project } = await makeTempProject('source-tools')
			const archivistSession = createRoleSession(
				project,
				'archivist',
				'volume',
				VOLUME_ID,
			)
			const writerSession = createRoleSession(
				project,
				'writer',
				'chapter',
				CHAPTER_1,
			)

			const paragraphs = Array.from({ length: 65 }, (_, i) => ({
				id: `p${String(i + 1).padStart(4, '0')}`,
				text:
					i === 12
						? '星港的晨雾中，林晚看见银色飞船停泊在码头。'
						: `这是第一章第 ${i + 1} 段正文内容。`,
			}))

			await project.writeFile(
				projectFiles.chapterText(CHAPTER_1),
				paragraphs.map((p) => p.text).join('\n\n'),
			)
			await project.writeFile(
				projectFiles.chapterNotes(CHAPTER_1),
				'译注1：星港为本作主要舞台。\n校注2：此段切勿混入剧本正文。',
			)
			const reportDoc = {
				formatVersion: 1 as const,
				volumeSuggestions: [],
				check: {
					title: '星海测试作品',
					language: '简体中文',
					chapterFindings: [],
				},
				illustrations: [
					{
						id: 'ill-01',
						cachePath: 'source/imports/illustrations/ill-01.png',
						volume: 0,
						chapter: 0,
					},
				],
			}
			await project.write(projectFiles.importReport, reportDoc)
			await project.writeFile(
				reportDoc.illustrations[0].cachePath,
				await makeOpaquePng(),
			)

			project.database.exec(`
				CREATE VIRTUAL TABLE IF NOT EXISTS source_paragraph USING fts5(
					text,
					work_id UNINDEXED,
					chapter_id UNINDEXED,
					paragraph_id UNINDEXED,
					tokenize = 'trigram'
				);
			`)
			const sourceIndex = new SourceIndex(project.database)
			indexImportedSource(
				project.database,
				[
					{
						workId: WORK_ID,
						volumeId: VOLUME_ID,
						chapters: [
							{ chapterId: CHAPTER_1, title: '星港', paragraphs },
							{
								chapterId: CHAPTER_2,
								title: '第二章',
								paragraphs: [{ id: 'p0001', text: '最后一段。' }],
							},
						],
					},
				],
				reportDoc.illustrations,
			)

			const indexedBox = makeToolbox({
				project,
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				sessionId: archivistSession.sessionId,
				role: 'archivist',
				sourceIndex,
			})

			const readPage1 = await indexedBox.exec('source_read', 'tc1', {
				chapterId: CHAPTER_1,
				offset: 0,
				limit: 50,
			})
			const readDetails1 = getDetails<{
				ok: boolean
				returnedCount: number
				totalParagraphs: number
				hasMore: boolean
				targetLanguage?: string
				paragraphs: Array<{ id: string; text: string }>
			}>(readPage1)
			expect(readDetails1.ok).toBe(true)
			expect(readDetails1.returnedCount).toBe(50)
			expect(readDetails1.totalParagraphs).toBe(65)
			expect(readDetails1.hasMore).toBe(true)
			expect(readDetails1.targetLanguage).toBe('简体中文')
			const readCard = indexedBox
				.tool('source_read')
				.present({ chapterId: CHAPTER_1 }, readPage1, {
					toolName: 'source_read',
					toolCallId: 'tc1',
					status: 'success',
				})
			expect(JSON.stringify(readCard)).not.toMatch(/\bp\d{4}\b/)
			const allReadText = readDetails1.paragraphs.map((p) => p.text).join('\n')
			expect(allReadText).not.toContain('译注1')
			expect(allReadText).not.toContain('切勿混入剧本正文')

			const diskBox = makeToolbox({
				project,
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				sessionId: archivistSession.sessionId,
				role: 'archivist',
			})
			const diskPage2 = await diskBox.exec('source_read', 'tc2', {
				chapterId: CHAPTER_1,
				offset: 50,
				limit: 50,
			})
			const diskDetails2 = getDetails<{
				ok: boolean
				returnedCount: number
				hasMore: boolean
			}>(diskPage2)
			expect(diskDetails2.ok).toBe(true)
			expect(diskDetails2.returnedCount).toBe(15)
			expect(diskDetails2.hasMore).toBe(false)

			const catalog = await diskBox.exec('source_read', 'catalog', {})
			expect(catalog.details).toMatchObject({
				ok: true,
				availableChapterIds: [CHAPTER_1, CHAPTER_2],
				volumeChapterIds: [CHAPTER_1, CHAPTER_2],
			})
			await project.writeFile(projectFiles.chapterText(CHAPTER_2), '最后一段。')
			const last = await diskBox.exec('source_read', 'last', {
				chapterId: CHAPTER_2,
			})
			expect(last.details).toMatchObject({
				hasMore: false,
				isLastChapterInVolume: true,
				isLastChapterInWork: true,
			})
			expect(last.content).toContainEqual({
				type: 'text',
				text: expect.stringContaining('已到末章（本卷） | 已到末章（全书）'),
			})
			expect(last.content).toContainEqual({
				type: 'text',
				text: expect.stringContaining('下一步保存分卷大纲，不要读取清单外章节'),
			})
			const missing = await indexedBox.exec('source_read', 'missing', {
				chapterId: 'ch3',
			})
			expect(missing.isError).toBe(true)
			expect(missing.content).toContainEqual({
				type: 'text',
				text: expect.stringContaining(
					'全书现有章节：ch1、ch2。请从清单中选择章节后重试。',
				),
			})

			const notesRes = await indexedBox.exec('source_read_notes', 'tc3', {
				chapterId: CHAPTER_1,
			})
			const notesDetails = getDetails<{ ok: boolean; notes: string[] }>(
				notesRes,
			)
			expect(notesDetails.ok).toBe(true)
			expect(notesDetails.notes.join('\n')).toContain('译注1：星港')

			const searchRes = await indexedBox.exec('source_search', 'tc4', {
				query: '银色飞船',
				limit: 10,
			})
			const searchDetails = getDetails<{
				ok: boolean
				hits: Array<{ paragraphId: string }>
			}>(searchRes)
			expect(searchDetails.ok).toBe(true)
			expect(searchDetails.hits.some((h) => h.paragraphId === 'p0013')).toBe(
				true,
			)

			const renameRes = await indexedBox.exec('source_edit_volumes', 'tc5', {
				action: 'rename_chapter',
				chapterId: CHAPTER_1,
				title: '第一章：星港初遇',
			})
			expect(
				getDetails<{ ok: boolean; proposalId?: string }>(renameRes).ok,
			).toBe(true)
			expect(project.store.getChapter(WORK_ID, CHAPTER_1)?.title).toBe(
				'第一章：星港初遇',
			)

			const splitRes = await indexedBox.exec('source_edit_volumes', 'tc6', {
				action: 'split_chapter',
				chapterId: CHAPTER_1,
				splitBeforeParagraphId: 'p0040',
				newChapterId: 'ch1b',
				newChapterTitle: '第一章下：登船',
			})
			expect(getDetails<{ ok: boolean }>(splitRes).ok).toBe(true)
			expect(project.store.getChapter(WORK_ID, 'ch1b')?.title).toBe(
				'第一章下：登船',
			)

			const screen = indexedBox.tool('source_screen_illustrations')
			screen.onModelInput?.(true, [])
			const listIll = await indexedBox.exec(
				'source_screen_illustrations',
				'tc7',
				{ action: 'list' },
			)
			expect(
				getDetails<{ ok: boolean; illustrations?: Array<{ id: string }> }>(
					listIll,
				).illustrations,
			).toHaveLength(1)

			screen.onModelInput?.(true, [
				{ toolCallId: 'tc7', content: listIll.content },
			])
			const assignIll = await indexedBox.exec(
				'source_screen_illustrations',
				'tc8',
				{
					action: 'assign',
					illustrationId: 'ill-01',
					category: 'location',
					subjects: [{ id: 'starport' }],
				},
			)
			expect(getDetails<{ ok: boolean }>(assignIll).ok).toBe(true)

			const rejectIll = await indexedBox.exec(
				'source_screen_illustrations',
				'tc9',
				{
					action: 'reject',
					illustrationId: 'ill-01',
					note: '分辨率过低',
				},
			)
			expect(getDetails<{ ok: boolean }>(rejectIll).ok).toBe(true)

			const writerBox = makeToolbox({
				project,
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				sessionId: writerSession.sessionId,
				role: 'writer',
			})
			const denied = await writerBox.exec('source_edit_volumes', 'tc10', {
				action: 'rename_chapter',
				chapterId: CHAPTER_1,
				title: '越权修改',
			})
			expect(denied.isError).toBe(true)
		})

		it('bible tools: write character/location/glossary/outline, read with provenance & spoiler filter, search, resolve conflict, and enforce write boundary', async () => {
			const { project } = await makeTempProject('bible-tools')
			const archivistSession = createRoleSession(
				project,
				'archivist',
				'bible',
				WORK_ID,
			)
			const writerSession = createRoleSession(
				project,
				'writer',
				'chapter',
				CHAPTER_1,
			)
			const painterSession = createRoleSession(
				project,
				'painter',
				'character',
				'lin',
			)

			const archivistBox = makeToolbox({
				project,
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				sessionId: archivistSession.sessionId,
				role: 'archivist',
			})

			const missingLocation = await archivistBox.exec(
				'bible_write',
				'invalid',
				{
					collection: 'location',
					entry: { id: 'dock', name: '码头' },
				},
			)
			expect(missingLocation.isError).toBe(true)
			expect(missingLocation.content).toContainEqual({
				type: 'text',
				text: expect.stringContaining('字段「描述」缺少必填字段'),
			})
			expect(missingLocation.content).toContainEqual({
				type: 'text',
				text: expect.stringContaining('entry.description'),
			})
			const validationCard = presentCrewToolCall(
				archivistBox.tool('bible_write'),
				{ collection: 'location' },
				missingLocation,
				{
					toolName: 'bible_write',
					toolCallId: 'invalid',
					status: 'error',
				},
			)
			expect(collectUiCardStrings(validationCard).join(' ')).not.toContain(
				'entry.description',
			)

			const event = {
				id: 'departure',
				chapterId: CHAPTER_1,
				event: '船离开码头',
			}
			const first = await archivistBox.exec('bible_write', 'event-first', {
				collection: 'timeline',
				entry: event,
			})
			const revision = project.store.getWork(WORK_ID)?.revision
			const retry = await archivistBox.exec('bible_write', 'event-retry', {
				collection: 'timeline',
				entry: { event: event.event, chapterId: event.chapterId, id: event.id },
			})
			expect(first.details).toHaveProperty('proposalId', expect.any(String))
			expect(retry.details).toMatchObject({
				ok: true,
				changed: false,
				workRevision: revision,
			})
			expect(retry.details).not.toHaveProperty('proposalId')
			const timeline = projectFiles.timeline({
				level: 'work',
				workId: WORK_ID,
				volumeId: VOLUME_ID,
			})
			expect((await project.read(timeline)).entries).toEqual([
				{ ...event, status: 'confirmed' },
			])
			expect(retry.content).toContainEqual({
				type: 'text',
				text: expect.stringContaining(
					'尚缺类别：分卷大纲、角色、地点、关系、伏笔、画风、术语表',
				),
			})
			await archivistBox.exec('bible_write', 'event-update', {
				collection: 'timeline',
				entry: { id: event.id, event: '船驶向潮口' },
			})
			expect((await project.read(timeline)).entries).toEqual([
				{ ...event, event: '船驶向潮口', status: 'confirmed' },
			])

			await archivistBox.exec('bible_write', 'bw1', {
				collection: 'character',
				entry: {
					id: 'lin',
					name: '林晚',
					identity: '星港见习领航员',
					firstSeenChapter: CHAPTER_1,
					revealedChapter: CHAPTER_1,
					appearance: {
						description: '银白短发少女，穿深蓝制服',
						anchorFeatures: ['左耳银色星徽耳夹', '袖口金色航徽'],
						keyColors: {
							hair: 'silver-white hair',
							eyes: 'amber eyes',
							clothing: 'navy pilot coat',
						},
					},
				},
			})

			await archivistBox.exec('bible_write', 'bw2', {
				collection: 'character',
				entry: {
					id: 'hidden_antagonist',
					name: '零号幕后人',
					identity: '后期揭示的幕后主使',
					firstSeenChapter: CHAPTER_2,
					revealedChapter: CHAPTER_2,
				},
			})

			await archivistBox.exec('bible_write', 'bw3', {
				collection: 'location',
				entry: {
					id: 'starport',
					name: '星港码头',
					description: '晨雾缭绕的轨道泊位',
				},
			})

			await archivistBox.exec('bible_write', 'bw4', {
				collection: 'glossary',
				entry: {
					id: 'star_gate',
					original: 'Star Gate',
					translated: '星门',
					ruby: 'スターゲート',
					category: 'term',
				},
			})

			await archivistBox.exec('bible_write', 'bw5', {
				collection: 'outline',
				entry: {
					summary: '第一卷围绕星港启航展开。',
				},
				targetScope: 'volume',
			})
			const outlineRetry = await archivistBox.exec('bible_write', 'bw5-retry', {
				collection: 'outline',
				entry: { summary: '第一卷围绕星港启航展开。' },
				targetScope: 'volume',
			})
			expect(outlineRetry.details).toMatchObject({ ok: true, changed: false })

			const readCh1 = await archivistBox.exec('bible_read', 'br1', {
				collection: 'all',
				revealedUpToChapterSeq: 1,
			})
			const readDetails = getDetails<{
				ok: boolean
				entries: Array<{
					collection: string
					provenance: string
					entry: { id: string }
				}>
			}>(readCh1)
			expect(readDetails.ok).toBe(true)
			const ids = readDetails.entries.map((item) => item.entry.id)
			expect(ids).toContain('lin')
			expect(ids).toContain('starport')
			expect(ids).toContain('star_gate')
			expect(ids).not.toContain('hidden_antagonist')
			expect(readDetails.entries[0]?.provenance).toBeTruthy()

			const searchRes = await archivistBox.exec('bible_search', 'bs1', {
				query: '星门',
			})
			expect(
				getDetails<{ ok: boolean; hits: Array<{ id: string }> }>(
					searchRes,
				).hits.some((h) => h.id === 'star_gate'),
			).toBe(true)

			const conflictRes = await archivistBox.exec(
				'bible_resolve_conflict',
				'bc1',
				{
					collection: 'location',
					entryId: 'starport',
					resolution: 'adopt_incoming',
					incomingEntry: {
						id: 'starport',
						name: '星港一号泊位',
						description: '晨雾缭绕的轨道一号泊位',
					},
					reason: '统一采用最新章称呼',
				},
			)
			expect(getDetails<{ ok: boolean }>(conflictRes).ok).toBe(true)

			const writerBox = makeToolbox({
				project,
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				sessionId: writerSession.sessionId,
				role: 'writer',
			})
			const painterBox = makeToolbox({
				project,
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				sessionId: painterSession.sessionId,
				role: 'painter',
			})
			expect(
				(
					await writerBox.exec('bible_write', 'bw_deny_w', {
						collection: 'character',
						entry: { id: 'x', name: 'X' },
					})
				).isError,
			).toBe(true)
			expect(
				(
					await painterBox.exec('bible_write', 'bw_deny_p', {
						collection: 'character',
						entry: { id: 'x', name: 'X' },
					})
				).isError,
			).toBe(true)
		})

		it('按章查人物知情、关系和依据；匹配前先剔除未来字段和卷末摘要', async () => {
			const { project } = await makeTempProject('bible-by-chapter')
			const s = createRoleSession(project, 'archivist', 'volume', VOLUME_ID)
			const box = makeToolbox({
				project,
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				role: 'archivist',
				sessionId: s.sessionId,
			})
			const write = async (
				collection: string,
				entry: Record<string, unknown>,
			) => {
				const r = await box.exec('bible_write', 'set-' + entry.id, {
					collection,
					entry,
				})
				expect(r.isError, JSON.stringify(r.content)).not.toBe(true)
			}
			await write('character', {
				id: 'ning',
				name: '阿宁',
				firstSeenChapter: CHAPTER_1,
				knows: [
					{ chapterId: CHAPTER_1, fact: '藏在茶罐' },
					{ chapterId: CHAPTER_2, fact: '井底的秘密' },
				],
				costumes: [
					{
						id: 'cape',
						name: '红斗篷',
						description: '红斗篷',
						fromChapter: CHAPTER_2,
					},
				],
				evidence: [
					{ chapterId: CHAPTER_1, paragraphId: 'p0001' },
					{ chapterId: CHAPTER_2, paragraphId: 'p0002' },
				],
			})
			await write('character', {
				id: 'han',
				name: '韩先生',
				firstSeenChapter: CHAPTER_1,
			})
			await write('relation', {
				id: 'ferry',
				from: 'ning',
				to: 'han',
				description: '雇主',
				changes: [
					{ chapterId: CHAPTER_2, field: 'description', value: '旧师徒' },
				],
			})
			await write('foreshadowing', {
				id: 'key',
				description: '钥匙',
				plantedChapter: CHAPTER_1,
				resolvedChapter: CHAPTER_2,
			})
			await write('outline', {
				overview: '大结局',
				summary: '井底的秘密',
				chapters: [
					{ chapterId: CHAPTER_1, progress: '初遇' },
					{ chapterId: CHAPTER_2, progress: '真相' },
				],
			})
			const throughChapterId = CHAPTER_1
			const read = (collection: string, id?: string) =>
				box.exec('bible_read', 'bounded-' + collection, {
					collection,
					throughChapterId,
					...(id ? { id } : {}),
				})
			const early = await read('character', '阿宁')
			expect(JSON.stringify(early.content)).toContain('藏在茶罐')
			expect(JSON.stringify(early.content)).toContain('p0001')
			const rel = await box.exec('bible_search', 'by-name', {
				query: '阿宁',
				collections: ['relation'],
				throughChapterId,
			})
			expect(JSON.stringify(rel.content)).toContain('雇主')
			const plot = await read('outline')
			expect(JSON.stringify(plot.content)).toContain('初遇')
			const crumb = await read('foreshadowing', 'key')
			expect(JSON.stringify(crumb.content)).toContain('钥匙')
			expect(JSON.stringify([early, rel, plot, crumb])).not.toMatch(
				/真相|大结局|井底|p0002|旧师徒|红斗篷|resolvedChapter/u,
			)
			const find = (chapter: string) =>
				box.exec('bible_search', 'fact-' + chapter, {
					query: '井底',
					throughChapterId: chapter,
				})
			expect((await find(throughChapterId)).details).toMatchObject({
				totalMatches: 0,
			})
			expect(JSON.stringify((await find(CHAPTER_2)).content)).toContain(
				'井底的秘密',
			)
			expect((await find(CHAPTER_2)).details).toMatchObject({
				hits: [{ id: 'ning' }],
			})
			expect((await find('missing')).isError).toBe(true)
		})

		it('accepts Chinese entry ids and character names, and keeps them stable across writes', async () => {
			const { project } = await makeTempProject('archivist-chinese-ids')
			const session = createRoleSession(
				project,
				'archivist',
				'volume',
				VOLUME_ID,
			)
			const toolbox = makeToolbox({
				project,
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				sessionId: session.sessionId,
				role: 'archivist',
			})
			const write = async (args: Record<string, unknown>) => {
				const result = await toolbox.tool('bible_write').execute('w', args)
				expect(result.isError).not.toBe(true)
			}
			await write({
				collection: 'character',
				entries: [{ id: 'lin', name: '林晚' }, { name: '韩师父' }],
			})
			await write({
				collection: 'relation',
				entry: { id: '师徒', from: '韩师父', to: '林晚', description: '授艺' },
			})
			for (const event of ['归还徽章', '当众归还徽章'])
				await write({
					collection: 'timeline',
					entry: { id: '徽章归还', chapterId: CHAPTER_1, event },
				})
			const bible = await resolveInheritedBible(project, {
				level: 'work',
				volumeId: VOLUME_ID,
				workId: WORK_ID,
			})
			const han = bible.character.find((c) => c.name === '韩师父')
			expect(bible.relation).toMatchObject([{ from: han?.id, to: 'lin' }])
			expect(bible.timeline.map((t) => t.event)).toEqual(['当众归还徽章'])
			const read = await toolbox
				.tool('bible_read')
				.execute('r', { collection: 'character', id: '林晚' })
			expect(read.details).toMatchObject({ ok: true, returnedCount: 1 })
		})

		it('keeps a change note out of the volume digest and lets the archivist fill only the missing summary', async () => {
			const { project } = await makeTempProject('outline-gap')
			const session = createRoleSession(
				project,
				'archivist',
				'volume',
				VOLUME_ID,
			)
			const box = makeToolbox({
				project,
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				sessionId: session.sessionId,
				role: 'archivist',
			})
			const entry = {
				overview: '师徒启航',
				chapters: [
					{ chapterId: CHAPTER_1, progress: '师徒初遇' },
					{ chapterId: CHAPTER_2, progress: '从星港启航' },
				],
			}
			for (const id of ['initial', 'retry']) {
				const result = await box.exec('bible_write', id, {
					collection: 'outline',
					entry,
					summary: '更新大纲',
				})
				expect(result.content).toContainEqual({
					type: 'text',
					text: expect.stringContaining('entry.summary'),
				})
			}
			const read = await box.exec('bible_read', 'read-gap', {
				collection: 'outline',
			})
			expect(read.content).toContainEqual({
				type: 'text',
				text: expect.stringContaining('分卷摘要尚未保存'),
			})
			expect(
				await project.readOptional(projectFiles.digest(VOLUME_ID)),
			).toBeUndefined()
			const before = await project.read(projectFiles.skeleton(VOLUME_ID))
			const summary = '师徒二人从星港启航。'
			const saved = await box.exec('bible_write', 'digest', {
				collection: 'outline',
				entry: { summary },
			})
			expect(saved.content).toContainEqual({
				type: 'text',
				text: expect.stringContaining('已保存分卷大纲'),
			})
			expect(await project.read(projectFiles.digest(VOLUME_ID))).toMatchObject({
				summary,
			})
			expect(await project.read(projectFiles.skeleton(VOLUME_ID))).toEqual(
				before,
			)
		})

		it('guides the archivist from a malformed timeline write through an identical retry to completion', async () => {
			const { project } = await makeTempProject('archivist-write-receipt')
			const session = createRoleSession(
				project,
				'archivist',
				'volume',
				VOLUME_ID,
			)
			const toolbox = makeToolbox({
				project,
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				sessionId: session.sessionId,
				role: 'archivist',
			})
			const writer = toolbox.tool('bible_write')
			const savedEntries = [
				{
					collection: 'outline',
					entry: {
						overview: '师徒启航',
						summary: '两人离开星港',
						chapters: [
							{ chapterId: CHAPTER_1, progress: '师徒初遇' },
							{ chapterId: CHAPTER_2, progress: '从星港启航' },
						],
					},
				},
				{ collection: 'character', entry: { id: 'lin', name: '林晚' } },
				{ collection: 'character', entry: { id: 'han', name: '韩师父' } },
				{
					collection: 'location',
					entry: { id: 'dock', name: '星港', description: '轨道泊位' },
				},
				{
					collection: 'relation',
					entry: {
						id: 'training',
						from: 'han',
						to: 'lin',
						description: '教导航行',
					},
				},
				{
					collection: 'foreshadowing',
					entry: {
						id: 'letter',
						plantedChapter: CHAPTER_1,
						description: '船长收到无名信。',
					},
				},
				{
					collection: 'style',
					entry: { id: 'visual', description: '星空与剪影' },
				},
				{
					collection: 'glossary',
					entry: {
						id: 'port',
						original: '星港',
						written: '星港',
						category: 'place',
					},
				},
			]
			for (const [index, args] of savedEntries.entries()) {
				const result = await writer.execute(`seed-${index}`, args)
				expect(result.isError).not.toBe(true)
			}
			const revision = project.store.getWork(WORK_ID)?.revision ?? 0
			const event = {
				id: 'departure',
				chapterId: CHAPTER_2,
				event: '船离开码头',
			}
			const malformed = {
				collection: 'timeline',
				entry: { id: event.id, events: [event] },
			}
			const canonical = {
				collection: 'timeline',
				entry: event,
				summary: '更新航行记录',
			}
			const model = makeModel()
			const script = [malformed, canonical, canonical]
			let turn = 0
			const streamFn: StreamFn = (_model, { messages }) => {
				const prior = messages.findLast((msg) => msg.role === 'toolResult')
				if (prior?.role === 'toolResult') {
					const text = prior.content
						.map((block) => (block.type === 'text' ? block.text : ''))
						.join('\n')
					if (turn === 1) {
						expect(prior.isError).toBe(true)
						expect(text).toContain('entry.chapterId')
						expect(text).toContain('entry.event')
					} else {
						expect(prior.isError).toBe(false)
						expect(text).toContain('时间线（1 条）')
						expect(text).toContain('尚缺类别：无')
						expect(text).toContain('用一两句话说明结果并结束本轮')
						expect(text).toContain(
							turn === 2 ? '已保存时间线条目' : '内容完全相同，未重复写入',
						)
					}
				}
				const args = script[turn++]
				if (!args) return emitTextTurn(model, '整理完成。')
				const stream = createAssistantMessageEventStream()
				const toolCall = {
					type: 'toolCall' as const,
					id: `timeline-${turn}`,
					name: writer.name,
					arguments: args,
				}
				const partial = makePendingMessage(model, [toolCall])
				queueMicrotask(() => {
					stream.push({ type: 'start', partial: makePendingMessage(model) })
					stream.push({ type: 'toolcall_start', contentIndex: 0, partial })
					stream.push({
						type: 'toolcall_end',
						contentIndex: 0,
						toolCall,
						partial,
					})
					stream.push({
						type: 'done',
						reason: 'toolUse',
						message: { ...partial, stopReason: 'toolUse' },
					})
				})
				return stream
			}
			const runtime = new RoleSessionRuntime({ project })
			const result = await runtime.runSession({
				sessionId: session.sessionId,
				model,
				systemPrompt: buildRoleSystemPrompt('archivist', {
					targetLanguage: '简体中文',
				}),
				prompt: '请补齐时间线。',
				tools: [writer],
				streamFn,
			})
			expect(result.lastAssistantMessage?.content).toContainEqual({
				type: 'text',
				text: '整理完成。',
			})
			expect(project.store.getWork(WORK_ID)?.revision).toBe(revision + 1)
			const proposals = project.store.listProposals(WORK_ID, {
				sessionId: session.sessionId,
			})
			expect(
				proposals.filter(
					({ actionKind }) => actionKind === 'bible_write:timeline',
				),
			).toHaveLength(1)
			expect(
				(
					await project.read(
						projectFiles.timeline({
							level: 'work',
							volumeId: VOLUME_ID,
							workId: WORK_ID,
						}),
					)
				).entries,
			).toEqual([{ ...event, status: 'confirmed' }])
		})

		it('stopping while bible_write reaches persistence leaves no bible or proposal rows', async () => {
			const { project } = await makeTempProject('bible-stop')
			const session = createRoleSession(project, 'archivist', 'bible', WORK_ID)
			const box = makeToolbox({
				project,
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				sessionId: session.sessionId,
				role: 'archivist',
			})
			const controller = new AbortController()
			const scope = {
				level: 'work' as const,
				volumeId: VOLUME_ID,
				workId: WORK_ID,
			}
			const target = projectFiles.character(scope, 'late_entry')
			project.database.function('abort_bible_write', () => {
				controller.abort()
				return null
			})
			project.database.exec(`CREATE TEMP TRIGGER stop_bible_write
				AFTER INSERT ON bible_object WHEN NEW.object_id='late_entry'
				BEGIN SELECT abort_bible_write(); END`)

			const result = await box.exec(
				'bible_write',
				'stop-bible',
				{
					collection: 'character',
					entry: { id: 'late_entry', name: '迟到条目', identity: '测试角色' },
				},
				controller.signal,
			)

			expect(controller.signal.aborted).toBe(true)
			expect(result.isError).toBe(true)
			expect(await project.readOptional(target)).toBeUndefined()
			expect(
				project.database.prepare('SELECT COUNT(*) AS n FROM proposal').get()?.n,
			).toBe(0)
			expect(project.store.getSession(session.sessionId)?.status).toBe('idle')
		})
		it.each([false, true])(
			'rolls back an aborted outline write (previous outline: %s)',
			async (hasPrevious) => {
				const { project } = await makeTempProject('outline-stop-atomic')
				const session = createRoleSession(
					project,
					'archivist',
					'bible',
					WORK_ID,
				)
				const box = makeToolbox({
					project,
					workId: WORK_ID,
					volumeId: VOLUME_ID,
					sessionId: session.sessionId,
					role: 'archivist',
				})
				const controller = new AbortController()
				const skeleton = projectFiles.skeleton(VOLUME_ID)
				const digest = projectFiles.digest(VOLUME_ID)
				if (hasPrevious) {
					await project.write(skeleton, {
						formatVersion,
						volumeId: VOLUME_ID,
						overview: '原有分卷大纲。',
						chapters: [],
					})
					await project.write(digest, {
						formatVersion,
						volumeId: VOLUME_ID,
						summary: '原有分卷摘要。',
					})
				}
				const previousSkeleton = await project.readOptional(skeleton)
				const previousDigest = await project.readOptional(digest)
				const writeFile = project.writeFile.bind(project)
				vi.spyOn(project, 'writeFile').mockImplementation(
					async (path, value, signal) => {
						await writeFile(path, value, signal)
						if (path === skeleton.path) controller.abort()
					},
				)

				const result = await box.exec(
					'bible_write',
					'stop-outline-atomic',
					{
						collection: 'outline',
						entry: {
							overview: '第一卷围绕星港启航展开。',
							chapters: [],
							summary: '第一卷的核心设定。',
						},
					},
					controller.signal,
				)

				expect(result.isError).toBe(true)
				expect(controller.signal.aborted).toBe(true)
				expect(await project.readOptional(skeleton)).toEqual(previousSkeleton)
				expect(await project.readOptional(digest)).toEqual(previousDigest)
			},
		)

		it('discards a late image result after the painter session is stopped', async () => {
			const { project } = await makeTempProject('late-image-stop')
			const session = createRoleSession(
				project,
				'painter',
				'chapter',
				CHAPTER_1,
			)
			const started = Promise.withResolvers<void>()
			const finishImage = Promise.withResolvers<Buffer>()
			const box = makeToolbox({
				project,
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				sessionId: session.sessionId,
				role: 'painter',
				imageEngine: {
					async renderImage() {
						started.resolve()
						return { bytes: await finishImage.promise, mimeType: 'image/png' }
					},
				},
				targetDimensions: {
					portrait: { width: 256, height: 384 },
					landscape: { width: 320, height: 180 },
				},
			})
			const controller = new AbortController()
			const pending = box.exec(
				'art_paint',
				'late-image',
				{
					assetId: 'cg-stop-probe',
					kind: 'cg',
					subject: '星港上的航船',
					pose: '停泊在码头',
					mood: '宁静',
				},
				controller.signal,
			)
			await started.promise
			controller.abort()
			finishImage.resolve(await makeOpaquePng(320, 180))
			await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
			expect(project.store.getAsset(WORK_ID, 'cg-stop-probe')).toBeUndefined()
			expect(
				project.database
					.prepare('SELECT COUNT(*) AS n FROM asset_candidate')
					.get()?.n,
			).toBe(0)
			expect(project.store.getSession(session.sessionId)?.status).toBe('idle')
		})
		it('只改一处时把正在用的图当底图，不再带画风参考重想一张', async () => {
			const { project } = await makeTempProject('paint-change')
			const session = createRoleSession(
				project,
				'painter',
				'chapter',
				CHAPTER_1,
			)
			const sent: { prompt: string; bytes: Buffer[] }[] = []
			const box = makeToolbox({
				project,
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				sessionId: session.sessionId,
				role: 'painter',
				imageEngine: {
					async renderImage(req) {
						sent.push({
							prompt: req.prompt,
							bytes: req.references.map((r) => r.bytes),
						})
						return {
							bytes: await makeOpaquePng(320, 180),
							mimeType: 'image/png',
						}
					},
				},
				targetDimensions: {
					portrait: { width: 256, height: 384 },
					landscape: { width: 320, height: 180 },
				},
			})
			const draw = (change?: string) =>
				box.exec('art_paint', 'paint', {
					assetId: 'cg-change-probe',
					kind: 'cg',
					subject: '星港上的航船',
					pose: '停泊在码头',
					mood: '宁静',
					...(change ? { change } : {}),
				})
			const first = getDetails<{ versionId: string }>(await draw())
			await adoptFormalAssetCandidate(project, {
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				assetId: 'cg-change-probe',
				candidateId: first.versionId,
			})
			await draw('船帆改成红色')
			const path = project.store.getAsset(WORK_ID, 'cg-change-probe')
				?.currentContent?.path
			if (!path) throw new Error('采用后没有正式图')
			expect(sent[1].bytes).toEqual([await project.readFile(path)])
			expect(sent[1].prompt).toContain('Edit Image 1')
			expect(sent[1].prompt).toContain('船帆改成红色')
		})
		it('script & review tools: targeted edit preserves #xxxx IDs, rejects bad NVS cleanly, detects downstream conflict, and review never modifies .nvs or revision', async () => {
			const { project } = await makeTempProject('script-review')
			const writerSession = createRoleSession(
				project,
				'writer',
				'chapter',
				CHAPTER_1,
			)
			const reviewerSession = createRoleSession(
				project,
				'reviewer',
				'chapter',
				CHAPTER_1,
			)
			const producerSession = createRoleSession(
				project,
				'producer',
				'work',
				WORK_ID,
			)
			const directorSession = createRoleSession(
				project,
				'director',
				'chapter',
				CHAPTER_1,
			)
			project.store.updateSessionStatus(directorSession.sessionId, 'running')

			const ch1Ref = {
				volumeId: VOLUME_ID,
				workId: WORK_ID,
				chapterId: CHAPTER_1,
			}
			const ch2Ref = {
				volumeId: VOLUME_ID,
				workId: WORK_ID,
				chapterId: CHAPTER_2,
			}

			await saveSceneScript(project, {
				ref: ch1Ref,
				sceneId: '00000001',
				actor: 'writer',
				source: [
					'scene 星港晨雾',
					'source p0001-p0001',
					': 晨雾笼罩着旧码头。 #1111',
					'lin: 准备好了吗？ #2222',
				].join('\n'),
			})
			await saveSceneScript(project, {
				ref: ch2Ref,
				sceneId: '00000002',
				actor: 'writer',
				source: ['scene 启航', 'source p0001-p0001', ': 引擎轰鸣。 #3333'].join(
					'\n',
				),
			})

			const writerBox = makeToolbox({
				project,
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				sessionId: writerSession.sessionId,
				role: 'writer',
			})

			const readCh = await writerBox.exec('script_read_chapter', 'sr1', {
				chapterId: CHAPTER_1,
			})
			expect(
				getDetails<{ ok: boolean; scenes: Array<{ sceneId: string }> }>(readCh)
					.scenes[0]?.sceneId,
			).toBe('00000001')

			const readCtx = await writerBox.exec('script_read_context', 'sr2', {
				chapterId: CHAPTER_1,
			})
			expect(
				getDetails<{
					ok: boolean
					nextChapter?: { chapterId: string; lines: string[] }
				}>(readCtx).nextChapter?.chapterId,
			).toBe(CHAPTER_2)

			const revBeforeEdit =
				project.store.getChapter(WORK_ID, CHAPTER_1)?.revision ?? 0

			const editRes = await writerBox.exec('edit_scene', 'ed1', {
				chapterId: CHAPTER_1,
				sceneId: '00000001',
				mode: 'replace_lines',
				edits: [{ lineId: '2222', newLine: 'lin: 我们已经准备好启航了。' }],
				summary: '润色林晚对白',
			})
			const editDetails = getDetails<{
				ok: boolean
				revision: number
				downstreamConflict?: {
					hasConflict: boolean
					activeSessions: Array<{ role: string }>
				}
			}>(editRes)
			expect(editDetails.ok).toBe(true)
			expect(editDetails.revision).toBeGreaterThan(revBeforeEdit)
			expect(editDetails.downstreamConflict?.hasConflict).toBe(true)
			expect(
				editDetails.downstreamConflict?.activeSessions.some(
					(s) => s.role === 'director',
				),
			).toBe(true)

			const sceneRel = projectFiles.scene(ch1Ref, '00000001')
			const savedNvsAfterEdit = await readFile(
				join(project.root, sceneRel),
				'utf8',
			)
			expect(savedNvsAfterEdit).toContain('#1111')
			expect(savedNvsAfterEdit).toContain('lin: 我们已经准备好启航了。 #2222')

			const badEditRes = await writerBox.exec('edit_scene', 'ed2', {
				chapterId: CHAPTER_1,
				sceneId: '00000001',
				mode: 'replace_scene',
				script: 'not a valid scene header',
			})
			expect(badEditRes.isError).toBe(true)
			const nvsAfterBadEdit = await readFile(
				join(project.root, sceneRel),
				'utf8',
			)
			expect(nvsAfterBadEdit).toBe(savedNvsAfterEdit)

			const reviewerBox = makeToolbox({
				project,
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				sessionId: reviewerSession.sessionId,
				role: 'reviewer',
			})
			const pendingBefore = project.store.listProposals(WORK_ID)
			for (const [actionKind, targetId] of [
				['rerun_director_painter', CHAPTER_1],
				['restage_chapter', CHAPTER_2],
			]) {
				await expect(
					reviewerBox.exec('crew_propose_downstream', 'review-scope', {
						actionKind,
						targetKind: 'chapter',
						targetId,
						reason: '请调整大门前的站位。',
					}),
				).rejects.toThrow('审稿只能')
			}
			expect(project.store.listProposals(WORK_ID)).toEqual(pendingBefore)
			const producerBox = makeToolbox({
				project,
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				sessionId: producerSession.sessionId,
				role: 'producer',
			})
			expect(
				(
					await reviewerBox.exec('edit_scene', 'ed_deny_rev', {
						chapterId: CHAPTER_1,
						sceneId: '00000001',
						mode: 'replace_lines',
						edits: [{ lineId: '2222', newLine: '越权' }],
					})
				).isError,
			).toBe(true)
			expect(
				(
					await producerBox.exec('edit_scene', 'ed_deny_prod', {
						chapterId: CHAPTER_1,
						sceneId: '00000001',
						mode: 'replace_lines',
						edits: [{ lineId: '2222', newLine: '越权' }],
					})
				).isError,
			).toBe(true)

			const bytesBeforeReview = await readFile(join(project.root, sceneRel))
			const revBeforeReview = project.store.getChapter(
				WORK_ID,
				CHAPTER_1,
			)?.revision

			const submitTool = reviewerBox.tool('review_submit')
			const submitRes = await submitTool.execute('rev1', {
				chapterId: CHAPTER_1,
				verdict: 'revise',
				summary: '节奏偏快，建议补足环境描写。',
				issues: [
					{
						category: 'pacing',
						severity: 'major',
						sceneId: '00000001',
						lineId: '2222',
						description: '开场转场略急促',
						suggestion: '在林晚台词前补充一句雾气描摹',
					},
				],
			})
			expect(submitRes.isError).toBeFalsy()
			const reviewCard = presentCrewToolCall(
				submitTool,
				{ chapterId: CHAPTER_1, verdict: 'revise', summary: '...', issues: [] },
				submitRes,
				{ toolName: 'review_submit', toolCallId: 'rev1', status: 'success' },
			)
			expect(reviewCard.kind).toBe('review')

			const returnRes = await reviewerBox.exec(
				'review_return_to_writer',
				'rev2',
				{
					chapterId: CHAPTER_1,
					summary: '请按意见补充开场氛围',
					requiredFixes: [
						{
							sceneId: '00000001',
							lineId: '2222',
							issue: '开场转场略急促',
							guidance: '增加一句港湾雾气描写',
						},
					],
				},
			)
			expect(returnRes.isError).toBeFalsy()

			const writerEntries = project.store.listSessionEntries(
				writerSession.sessionId,
			)
			const producerEntries = project.store.listSessionEntries(
				producerSession.sessionId,
			)
			expect(writerEntries.some((e) => e.kind === 'sync')).toBe(true)
			expect(producerEntries.some((e) => e.kind === 'sync')).toBe(true)

			expect(await readFile(join(project.root, sceneRel))).toEqual(
				bytesBeforeReview,
			)
			expect(project.store.getChapter(WORK_ID, CHAPTER_1)?.revision).toBe(
				revBeforeReview,
			)

			expect(
				(
					await writerBox.exec('review_submit', 'rev_deny', {
						chapterId: CHAPTER_1,
						verdict: 'pass',
						summary: '自审通过',
						issues: [],
					})
				).isError,
			).toBe(true)
		})

		it('art tools: art_direct merges expressions & guards IDs, art_paint compiles prompt & checks PNG, art_inspect handles pass/reject/desensitize_proposal', async () => {
			const { project } = await makeTempProject('art-tools')
			const producerSession = createRoleSession(
				project,
				'producer',
				'work',
				WORK_ID,
			)
			const directorSession = createRoleSession(
				project,
				'director',
				'chapter',
				CHAPTER_1,
			)
			const painterSession = createRoleSession(
				project,
				'painter',
				'character',
				'lin',
			)
			const supervisorSession = createRoleSession(
				project,
				'art_supervisor',
				'character',
				'lin',
			)
			const writerSession = createRoleSession(
				project,
				'writer',
				'chapter',
				CHAPTER_1,
			)

			const styleRefPath = `volumes/v1/works/${WORK_ID}/assets/style-ref-1.png`
			await project.writeFile(
				styleRefPath,
				await makeValidTransparentSpritePng(128, 128),
			)
			const scope = {
				level: 'work' as const,
				volumeId: VOLUME_ID,
				workId: WORK_ID,
			}
			const linChar: Character = {
				id: 'lin',
				status: 'confirmed',
				name: '林晚',
				aliases: [],
				identity: '星港领航员',
				appearance: {
					description: '银白短发少女',
					anchorFeatures: ['左耳星徽耳夹', '领口铜质徽章'],
					keyColors: {
						hair: 'silver-white hair',
						eyes: 'amber eyes',
						clothing: 'navy coat',
					},
				},
			}
			await project.write(projectFiles.character(scope, 'lin'), {
				formatVersion,
				entries: [linChar],
			})
			await project.write(projectFiles.style(scope), {
				formatVersion,
				entries: [
					{
						id: 'main_style',
						status: 'confirmed',
						description: '清新透明感赛璐璐平涂日系画风',
						references: [{ path: styleRefPath, description: '赛璐璐样张' }],
					},
				],
			})

			const ch1Ref = {
				volumeId: VOLUME_ID,
				workId: WORK_ID,
				chapterId: CHAPTER_1,
			}
			await saveSceneScript(project, {
				ref: ch1Ref,
				sceneId: '00000001',
				actor: 'writer',
				source: [
					'scene 星港晨雾',
					'source p0001-p0001',
					': 晨雾散去。 #aaaa',
					'lin: 出发吧。 #bbbb',
				].join('\n'),
			})

			const directorBox = makeToolbox({
				project,
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				sessionId: directorSession.sessionId,
				role: 'director',
			})

			const badIdDirect = await directorBox.exec('art_direct', 'ad_bad', {
				chapterId: CHAPTER_1,
				summary: '星港以晨雾开场，突出林晚出发时的表情。',
				scenes: [
					{
						sceneId: '00000001',
						directives: [],
						newAssets: [
							{
								id: 'invalid_character_id_without_slash',
								kind: 'character',
								name: '错误 ID',
								description: '错误 ID',
							},
						],
					},
				],
			})
			expect(badIdDirect.isError).toBe(true)

			const directRes = await directorBox.exec('art_direct', 'ad1', {
				chapterId: CHAPTER_1,
				summary: '星港以晨雾开场，突出林晚出发时的表情。',
				scenes: [
					{
						sceneId: '00000001',
						directives: [
							{ atLineId: 'aaaa', op: 'bg', asset: 'starport/day' },
							{
								atLineId: 'aaaa',
								op: 'show',
								asset: 'lin/default/smile',
								slot: 'center',
							},
							{
								atLineId: 'bbbb',
								op: 'face',
								target: 'lin',
								asset: 'lin/default/happy',
							},
						],
						merges: { 'lin/default/happy': 'lin/default/smile' },
						newAssets: [
							{
								id: 'lin/default/neutral',
								kind: 'character',
								characterId: 'lin',
								name: '林晚基准立绘',
								description: '林晚基准立绘',
							},
							{
								id: 'lin/default/smile',
								kind: 'expression',
								characterId: 'lin',
								name: 'gentle smile with bright eyes',
								description: 'gentle smile with bright eyes',
							},
							{
								// 造型编号写错的表情改挂到已有造型
								id: 'lin/neutral/warm_smile',
								kind: 'expression',
								characterId: 'lin',
								name: '  Gentle   Smile With Bright Eyes ',
								description: '  Gentle   Smile With Bright Eyes ',
							},
							{
								id: 'starport/day',
								kind: 'location',
								locationId: 'starport',
								name: '星港清晨泊位',
								description: '星港清晨泊位',
							},
							{
								id: 'starport/night',
								kind: 'variant',
								locationId: 'starport',
								name: '星港夜间泊位',
								description: '星港夜间泊位',
							},
							{
								// 同一地点只换时间：照白天那张改，不另起一处
								id: 'starport/dusk',
								kind: 'location',
								locationId: 'starport',
								name: '星港黄昏泊位',
								description: '星港黄昏泊位',
							},
						],
					},
				],
			})
			const directDetails = getDetails<{
				sceneUpdated: boolean
				plannedAssetIds: string[]
				mergedExpressions: Record<string, string>
			}>(directRes)
			expect(directRes.isError).toBeFalsy()
			expect(directDetails.sceneUpdated).toBe(true)
			expect(directDetails.plannedAssetIds).toContain('lin/default/neutral')
			expect(directDetails.plannedAssetIds).toContain('lin/default/smile')
			expect(directDetails.plannedAssetIds).not.toContain(
				'lin/default/warm_smile',
			)
			expect(directDetails.mergedExpressions['lin/default/warm_smile']).toBe(
				'lin/default/smile',
			)
			expect(
				project.store.getAsset(WORK_ID, 'starport/night')?.baseAssetId,
			).toBe('starport/day')
			expect(project.store.getAsset(WORK_ID, 'starport/dusk')).toMatchObject({
				kind: 'variant',
				baseAssetId: 'starport/day',
			})

			const artScene = projectFiles.scene(ch1Ref, '00000001')
			const addedNvs = await readFile(join(project.root, artScene), 'utf8')
			expect(addedNvs).toContain('@bg starport/day')
			expect(addedNvs).toContain('@show lin/default/smile center')

			const moved = await directorBox.exec('art_direct', 'ad_move', {
				chapterId: CHAPTER_1,
				summary: '星港以晨雾开场，突出林晚出发时的表情。',
				scenes: [
					{
						sceneId: '00000001',
						directives: [
							{
								atLineId: 'aaaa',
								op: 'show',
								asset: 'lin/default/smile',
								slot: 'left',
							},
						],
					},
				],
			})
			expect(moved.isError).toBeFalsy()
			expect(await readFile(join(project.root, artScene), 'utf8')).toContain(
				'@hide center\n@show lin/default/smile left',
			)

			await saveSceneScript(project, {
				ref: ch1Ref,
				sceneId: '00000001',
				source: [
					'scene 星港晨雾',
					'source p0001-p0001',
					'@show lin/default/smile left',
					'@move left center',
					'@particle rain intensity 0.6',
					'@camera push-in',
					': 晨雾散去。 #aaaa',
					'lin: 出发吧。 #bbbb',
				].join('\n'),
			})

			const original = await readFile(join(project.root, artScene), 'utf8')
			const invalidHide = await directorBox.exec('art_direct', 'ad_hide', {
				chapterId: CHAPTER_1,
				summary: '星港以晨雾开场，突出林晚出发时的表情。',
				scenes: [
					{
						sceneId: '00000001',
						replaceScene: true,
						directives: [
							{
								atLineId: '',
								op: 'show',
								asset: 'lin/default/smile',
								slot: 'left',
							},
							{ atLineId: '', op: 'hide', target: 'left ' },
						],
					},
				],
			})
			expect(invalidHide.isError).toBe(true)
			expect(await readFile(join(project.root, artScene), 'utf8')).toBe(
				original,
			)
			const replaceRes = await directorBox.exec('art_direct', 'ad_replace', {
				chapterId: CHAPTER_1,
				summary: '星港以晨雾开场，突出林晚出发时的表情。',
				scenes: [
					{
						sceneId: '00000001',
						replaceScene: true,
						directives: [
							{ atLineId: '', op: 'bg', asset: 'starport/night' },
							{
								atLineId: '',
								op: 'show',
								asset: 'lin/default/neutral',
								slot: 'left',
							},
						],
					},
				],
			})
			expect(replaceRes.isError).toBeFalsy()
			const replacedNvs = await readFile(join(project.root, artScene), 'utf8')
			expect(replacedNvs).toContain('@bg starport/night')
			expect(replacedNvs).not.toContain('@bg starport/day')
			expect(replacedNvs).not.toContain('@show lin/default/smile')
			expect(replacedNvs).not.toContain('@face')
			expect(replacedNvs).toContain('晨雾散去。 #aaaa')
			const preservedActions = [
				'@bg starport/night',
				'@show lin/default/neutral left',
				'@move left center',
				'@particle rain intensity 0.6',
				'@camera push-in',
			]
			for (const line of preservedActions) expect(replacedNvs).toContain(line)
			const locations = preservedActions.map((line) =>
				replacedNvs.indexOf(line),
			)
			expect(locations).toEqual([...locations].sort((a, b) => a - b))
			const checkedStage = compileScript(replacedNvs, {
				paragraphIds: ['p0001'],
				speakers: ['lin'],
				assets: [
					{
						id: 'lin/default/neutral',
						type: 'character',
						path: 'lin.webp',
						status: 'pending',
						aliases: [],
					},
					{
						id: 'starport/night',
						type: 'variant',
						path: 'night.webp',
						status: 'pending',
						aliases: [],
					},
				],
			})
			expect(checkedStage.ok, JSON.stringify(checkedStage.diagnostics)).toBe(
				true,
			)

			await saveSceneScript(project, {
				ref: ch1Ref,
				sceneId: '00000001',
				source: addedNvs,
			})

			// replaceScene + directives: [] 应能真正清空舞台调度。
			const clearRes = await directorBox.exec('art_direct', 'ad_clear', {
				chapterId: CHAPTER_1,
				summary: '星港以晨雾开场，突出林晚出发时的表情。',
				scenes: [{ sceneId: '00000001', replaceScene: true, directives: [] }],
			})
			expect(clearRes.isError).toBeFalsy()
			const clearedNvs = await readFile(join(project.root, artScene), 'utf8')
			expect(clearedNvs).not.toContain('@bg')
			expect(clearedNvs).not.toContain('@show')
			expect(clearedNvs).toContain('lin: 出发吧。 #bbbb')

			const writerBox = makeToolbox({
				project,
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				sessionId: writerSession.sessionId,
				role: 'writer',
			})
			expect(
				(
					await writerBox.exec('art_direct', 'ad_deny', {
						chapterId: CHAPTER_1,
						summary: '星港以晨雾开场，突出林晚出发时的表情。',
						scenes: [{ sceneId: '00000001', directives: [] }],
					})
				).isError,
			).toBe(true)

			const charFile = await project.read(projectFiles.character(scope, 'lin'))
			const character = requirePresent(charFile.entries[0], 'lin character')
			expect(buildAppearanceLock(character)).toContain('左耳星徽耳夹')
			expect(buildColorLock(character)).toBe(
				'silver-white hair, amber eyes, navy coat',
			)
			const compiled = compileArtPrompt({
				kind: 'character',
				description: '林晚基准立绘',
				style: '赛璐璐平涂',
				slots: {
					subject: '银白短发少女，不要背景杂物',
					pose: '自然站姿，no extra limbs',
					mood: '明亮温和',
				},
				references: [
					{
						path: styleRefPath,
						role: 'style',
						label: 'style reference',
					},
				],
				characters: [character],
			})
			const lookOnly = compileArtPrompt({
				kind: 'character',
				description: '林晚睡衣',
				style: '赛璐璐平涂',
				slots: { subject: '银白短发少女', pose: '站姿', mood: '安静' },
				references: [],
				characters: [character],
				outfit: '白色棉睡衣',
			})
			expect(lookOnly).toContain('one specific look: 白色棉睡衣')
			expect(lookOnly).not.toContain('navy coat')
			expect(compiled).toContain('Image 1 is a style reference only')
			expect(compiled).toContain('silver-white hair, amber eyes, navy coat')
			expect(compiled).toContain('Leave clear empty space above the head')
			expect(compiled).toContain('even, neutral light from the front')
			expect(compiled).toContain('Finish this as a final, fully cleaned-up')
			expect(compiled).not.toContain('不要背景杂物')
			expect(compiled).not.toContain('no extra limbs')

			const validSprite = await makeValidTransparentSpritePng(256, 384)
			const opaqueSprite = await makeOpaquePng(256, 384)
			const edgeSprite = await makeEdgeTouchingSpritePng(256, 384)

			let nextBytes: Buffer = validSprite
			let capturedPrompt = ''
			let capturedRefs: readonly ArtPaintReference[] = []

			const mockEngine: ArtImageEngine = {
				postprocessEnabled: true,
				async renderImage(req) {
					capturedPrompt = req.prompt
					capturedRefs = req.references
					return { bytes: nextBytes }
				},
				async upscaleImage(req) {
					return sharp(req.bytes)
						.resize(req.targetWidth, req.targetHeight, { fit: 'fill' })
						.png()
						.toBuffer()
				},
			}

			const painterBox = makeToolbox({
				project,
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				sessionId: painterSession.sessionId,
				role: 'painter',
				imageEngine: mockEngine,
				targetDimensions: {
					portrait: { width: 256, height: 384 },
					landscape: { width: 320, height: 180 },
				},
			})

			const paintOk = await painterBox.exec('art_paint', 'ap1', {
				assetId: 'lin/default/neutral',
				kind: 'character',
				subject: '银白短发少女领航员',
				pose: '正面微笑站姿',
				mood: '温暖清爽',
				characterId: 'lin',
			})
			const paintDetails = getDetails<{
				assetId: string
				versionId?: string
				checkPassed: boolean
				referenceCount: number
			}>(paintOk)
			expect(paintOk.isError).toBeFalsy()
			expect(paintDetails.checkPassed).toBe(true)
			const v1Id = requirePresent(paintDetails.versionId, 'v1 versionId')
			expect(capturedRefs[0]?.role).toBe('style')
			expect(capturedPrompt).toContain('Image 1 is a style reference only')

			nextBytes = opaqueSprite
			const paintOpaque = await painterBox.exec('art_paint', 'ap2', {
				assetId: 'lin/default/neutral',
				kind: 'character',
				subject: '银白短发少女领航员',
				pose: '正面站姿',
				mood: '清爽',
				characterId: 'lin',
			})
			expect(paintOpaque.isError).toBe(true)
			expect(
				getDetails<{ unsupported?: boolean }>(paintOpaque).unsupported,
			).toBe(true)

			nextBytes = edgeSprite
			const paintEdge = await painterBox.exec('art_paint', 'ap3', {
				assetId: 'lin/default/neutral',
				kind: 'character',
				subject: '银白短发少女领航员',
				pose: '正面站姿',
				mood: '清爽',
				characterId: 'lin',
			})
			expect(paintEdge.isError).toBe(true)
			expect(getDetails<{ checkPassed: boolean }>(paintEdge).checkPassed).toBe(
				false,
			)

			const supervisorBox = makeToolbox({
				project,
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				sessionId: supervisorSession.sessionId,
				role: 'art_supervisor',
				imageEngine: mockEngine,
			})
			expect(
				(
					await supervisorBox.exec('art_paint', 'ap_deny', {
						assetId: 'lin/default/neutral',
						kind: 'character',
						subject: 'X',
						pose: 'Y',
						mood: 'Z',
					})
				).isError,
			).toBe(true)

			expect(
				(
					await painterBox.exec('art_inspect', 'ai_deny', {
						assetId: 'lin/default/neutral',
						versionId: v1Id,
						verdict: 'pass',
						scores: {
							identity: 0.9,
							anchors: 0.9,
							description: 0.9,
							style: 0.9,
							artifacts: 0.9,
						},
						styleItems: {
							lineWeight: { pass: true, reason: 'ok' },
							skin: { pass: true, reason: 'ok' },
							shadowDepth: { pass: true, reason: 'ok' },
							fragmentTexture: { pass: true, reason: 'ok' },
						},
						failedChecks: [],
						feedback: 'ok',
					})
				).isError,
			).toBe(true)

			const inspectPass = await supervisorBox.exec('art_inspect', 'ai1', {
				assetId: 'lin/default/neutral',
				versionId: v1Id,
				verdict: 'pass',
				scores: {
					identity: 0.95,
					anchors: 0.92,
					description: 0.9,
					style: 0.91,
					artifacts: 0.94,
				},
				styleItems: {
					lineWeight: { pass: true, reason: '线宽一致' },
					skin: { pass: true, reason: '肤色自然' },
					shadowDepth: { pass: true, reason: '阴影层次清晰' },
					fragmentTexture: { pass: true, reason: '无碎块噪点' },
				},
				failedChecks: [],
				feedback: '完全符合画风与设定。',
			})
			expect(inspectPass.isError).toBeFalsy()
			expect(
				project.store.getAsset(WORK_ID, 'lin/default/neutral')?.status,
			).toBe('drawn')

			nextBytes = validSprite
			const paint2 = await painterBox.exec('art_paint', 'ap4', {
				assetId: 'lin/default/neutral',
				kind: 'character',
				subject: '银白短发少女领航员',
				pose: '正面站姿',
				mood: '清爽',
				characterId: 'lin',
			})
			const v2Id = requirePresent(
				getDetails<{ versionId?: string }>(paint2).versionId,
				'v2 versionId',
			)

			const inspectReject = await supervisorBox.exec('art_inspect', 'ai2', {
				assetId: 'lin/default/neutral',
				versionId: v2Id,
				verdict: 'reject',
				scores: {
					identity: 0.4,
					anchors: 0.5,
					description: 0.6,
					style: 0.7,
					artifacts: 0.8,
				},
				styleItems: {
					lineWeight: { pass: true, reason: 'ok' },
					skin: { pass: true, reason: 'ok' },
					shadowDepth: { pass: false, reason: '阴影偏脏' },
					fragmentTexture: { pass: true, reason: 'ok' },
				},
				failedChecks: ['identity', 'style'],
				feedback: '多次重试仍偏离设定',
				retriesExhausted: true,
			})
			expect(inspectReject.isError).toBeFalsy()
			expect(
				project.store.getAsset(WORK_ID, 'lin/default/neutral')?.status,
			).toBe('drawn')

			const inspectDesensitize = await supervisorBox.exec(
				'art_inspect',
				'ai3',
				{
					assetId: 'lin/default/neutral',
					versionId: v2Id,
					verdict: 'desensitize_proposal',
					scores: {
						identity: 0.8,
						anchors: 0.8,
						description: 0.8,
						style: 0.8,
						artifacts: 0.8,
					},
					styleItems: {
						lineWeight: { pass: true, reason: 'ok' },
						skin: { pass: true, reason: 'ok' },
						shadowDepth: { pass: true, reason: 'ok' },
						fragmentTexture: { pass: true, reason: 'ok' },
					},
					failedChecks: [],
					feedback: '建议调整服装领口表述以通过模型策略',
					desensitizeProposal: {
						reason: '服装细节触发内容策略',
						originalVisual: '低领紧身飞行服',
						proposedVisual: '高领标准领航员制服外套',
					},
				},
			)
			expect(inspectDesensitize.isError).toBeFalsy()
			const producerProposals = project.store.listProposals(WORK_ID, {
				sessionId: producerSession.sessionId,
				status: 'pending',
			})
			expect(
				producerProposals.some((p) => p.actionKind === 'art.desensitize'),
			).toBe(true)

			const starportDayPath = `volumes/${VOLUME_ID}/works/${WORK_ID}/assets/starport/day.webp`
			await project.writeFile(starportDayPath, await makeOpaquePng(320, 180))
			nextBytes = await makeOpaquePng(320, 180)
			const paintVariant = await painterBox.exec('art_paint', 'ap_var', {
				assetId: 'starport/night',
				kind: 'variant',
				subject: '星港夜间泊位',
				pose: '广角静止机位',
				mood: '静谧深蓝夜色',
			})
			expect(paintVariant.isError).toBeFalsy()
			expect(capturedRefs[0]?.role).toBe('base')
			expect(capturedRefs[0]?.label).toContain('starport/day')

			// 阿诺只画过立绘、没有设定条目；插图也得照他的立绘画，改图时同样带上。
			const guestPath = `volumes/${VOLUME_ID}/works/${WORK_ID}/assets/arno/war/neutral.webp`
			await project.writeFile(guestPath, validSprite)
			project.store.upsertAsset({
				workId: WORK_ID,
				assetId: 'arno/war/neutral',
				kind: 'character',
				scopeLevel: 'work',
				scopeId: WORK_ID,
				filePath: guestPath,
				status: 'drawn',
				currentContent: { contentId: 'a'.repeat(64), path: guestPath },
				metadata: { name: '阿诺' },
			})
			const scenePath = `volumes/${VOLUME_ID}/works/${WORK_ID}/assets/cg-duel.webp`
			await project.writeFile(scenePath, nextBytes)
			project.store.upsertAsset({
				workId: WORK_ID,
				assetId: 'cg-duel',
				kind: 'cg',
				scopeLevel: 'work',
				scopeId: WORK_ID,
				filePath: scenePath,
				status: 'drawn',
				currentContent: { contentId: 'b'.repeat(64), path: scenePath },
				depicts: { characters: ['lin', 'arno'] },
				metadata: { characterId: 'lin', chapterId: CHAPTER_1 },
			})
			const duel = {
				assetId: 'cg-duel',
				kind: 'cg',
				subject: '两人对峙',
				pose: '拔剑相向',
				mood: '紧张',
			}
			expect(
				(await painterBox.exec('art_paint', 'cg1', duel)).isError,
			).toBeFalsy()
			expect(capturedRefs.map((r) => r.label)).toContain(
				'阿诺 design reference',
			)
			expect(
				(
					await painterBox.exec('art_paint', 'cg2', {
						...duel,
						change: '阿诺的衣服改成和立绘一样',
					})
				).isError,
			).toBeFalsy()
			expect(capturedRefs[0]?.role).toBe('base')
			expect(capturedRefs.map((r) => r.label)).toContain(
				'阿诺 design reference',
			)

			// 有的模型把可选字段全填上：没有附图、基准没画过、候选编号是编的，都照样出图，
			// 「只改一处」仍在现在这张上改。
			const surplus = {
				attachedAs: 'look',
				originals: [],
				candidateId: 'cg-duel',
				expressionCue: '',
				retryNote: '',
				keep: [],
			}
			expect(
				(
					await painterBox.exec('art_paint', 'cg3', {
						...duel,
						...surplus,
						baseAssetId: 'lin/unpainted/neutral',
					})
				).isError,
			).toBeFalsy()
			expect(
				(
					await painterBox.exec('art_paint', 'cg4', {
						...duel,
						...surplus,
						change: '天色改成黄昏',
					})
				).isError,
			).toBeFalsy()
			expect(capturedRefs[0]?.label).toBe('picture to edit')
			expect(
				(
					await painterBox.exec('art_paint', 'ap_var2', {
						assetId: 'starport/night',
						kind: 'variant',
						subject: '星港夜间泊位',
						pose: 'none',
						mood: '静谧深蓝夜色',
						...surplus,
					})
				).isError,
			).toBeFalsy()
			// 在没定稿的变体上再改一处，仍认得它照的是哪张基准，否则验收通过也换不上。
			await painterBox.exec('art_paint', 'ap_var3', {
				assetId: 'starport/night',
				kind: 'variant',
				subject: '星港夜间泊位',
				pose: 'none',
				mood: '静谧深蓝夜色',
				change: '灯光再暗一些',
			})
			const [firstNight, ...laterNights] = listAssetCandidates(
				project,
				WORK_ID,
				'starport/night',
			)
			expect(firstNight.baseRef).toBeTruthy()
			for (const { baseRef } of laterNights)
				expect(baseRef?.contentId).toBe(firstNight.baseRef?.contentId)

			const inspectDesensitizeNoVersion = await supervisorBox.exec(
				'art_inspect',
				'ai_no_ver',
				{
					assetId: 'cg-sensitive',
					verdict: 'desensitize_proposal',
					scores: {
						identity: 0.8,
						anchors: 0.8,
						description: 0.8,
						style: 0.8,
						artifacts: 0.8,
					},
					styleItems: {
						lineWeight: { pass: true, reason: 'ok' },
						skin: { pass: true, reason: 'ok' },
						shadowDepth: { pass: true, reason: 'ok' },
						fragmentTexture: { pass: true, reason: 'ok' },
					},
					failedChecks: [],
					feedback: '出图前即被安全策略拦截，无候选版本，建议调整画面描述',
					desensitizeProposal: {
						reason: '初始提示词触发安全策略拦截',
						originalVisual: '危险冲突近景',
						proposedVisual: '远景剪影构图',
					},
				},
			)
			expect(inspectDesensitizeNoVersion.isError).toBeFalsy()
			const noVerProposals = project.store.listProposals(WORK_ID, {
				sessionId: producerSession.sessionId,
				status: 'pending',
			})
			expect(
				noVerProposals.some(
					(p) =>
						p.actionKind === 'art.desensitize' &&
						p.targetKind === 'asset' &&
						p.targetId === 'cg-sensitive' &&
						p.targetRevision === 0,
				),
			).toBe(true)
		})

		it('workflow tools: retired canvas finalization cannot revise the work or record a successful action', async () => {
			const { project } = await makeTempProject('workflow-retired-dispatch')
			project.store.updateWorkStatus(WORK_ID, 'idle')
			const { sessionId } = createRoleSession(
				project,
				'producer',
				'work',
				WORK_ID,
			)
			const producer = makeToolbox({
				project,
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				sessionId,
				role: 'producer',
			})
			const before = project.store.getWork(WORK_ID)
			const proposals = project.store.listProposals(WORK_ID)
			const entries = project.store.listSessionEntries(sessionId)
			await expect(
				producer.exec('workflow_dispatch', 'retired', {
					actionKind: 'finalize_canvas',
					targetKind: 'work',
					targetId: WORK_ID,
					reason: '完成当前画布的定稿',
				}),
			).rejects.toThrow(/不支持/)
			expect(project.store.getWork(WORK_ID)).toEqual(before)
			expect(project.store.listProposals(WORK_ID)).toEqual(proposals)
			expect(project.store.listSessionEntries(sessionId)).toEqual(entries)
		})

		it('workflow tools: read/update plan presets & chapter overrides, update work.json settings, control hooks, high-cost confirm proposal, and producer boundary', async () => {
			const { project } = await makeTempProject('workflow-tools')
			const producerSession = createRoleSession(
				project,
				'producer',
				'work',
				WORK_ID,
			)
			const writerSession = createRoleSession(
				project,
				'writer',
				'chapter',
				CHAPTER_1,
			)

			const hookCalls: string[] = []
			const producerBox = makeToolbox({
				project,
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				sessionId: producerSession.sessionId,
				role: 'producer',
				controlHooks: {
					onPause: (wId) => {
						hookCalls.push(`pause:${wId}`)
					},
					onResume: (wId) => {
						hookCalls.push(`resume:${wId}`)
					},
					onPriorityChange: (wId, priority) => {
						hookCalls.push(`priority:${wId}:${priority}`)
					},
				},
			})

			const initialPlan = await producerBox.exec(
				'workflow_read_plan',
				'wf1',
				{},
			)
			expect(
				getDetails<{ workStatus: string | null }>(initialPlan).workStatus,
			).toBe('running')

			await producerBox.exec('workflow_update_plan', 'wf2', {
				preset: 'full_auto',
			})
			const readPlanAfter = await producerBox.exec(
				'workflow_read_plan',
				'wf2b',
				{},
			)
			expect(
				getDetails<{ steps: unknown[] }>(readPlanAfter).steps.length,
			).toBeGreaterThan(0)
			const wf3Res = await producerBox.exec('workflow_update_plan', 'wf3', {
				scopeKind: 'chapter',
				scopeId: CHAPTER_1,
				preset: 'default',
			})
			const wf3Details = getDetails<{ proposalId: string }>(wf3Res)
			expect(
				project.store.getWorkflowPlan(WORK_ID, 'chapter', CHAPTER_1)?.steps
					.length,
			).toBeGreaterThan(0)
			expect(project.store.getProposal(wf3Details.proposalId)?.status).toBe(
				'executed',
			)

			const updSettings = await producerBox.exec(
				'workflow_update_work_settings',
				'wf4',
				{
					adaptation: 'faithful',
					density: 'aggressive',
					targetLanguage: '繁體中文',
					resolution: '4K',
					accentColor: '#3b82f6',
				},
			)
			expect(updSettings.isError).toBeFalsy()
			const workAfter = await project.read(
				projectFiles.work(VOLUME_ID, WORK_ID),
			)
			expect(workAfter.settings.adaptation).toBe('faithful')
			expect(workAfter.language).toBe('繁體中文')
			expect(workAfter.settings.outputResolution).toBe('4K')

			const pauses = () =>
				evaluateWorkflowPlan(project, {
					workId: WORK_ID,
					volumeId: VOLUME_ID,
					chapterId: CHAPTER_2,
				}).stepMap.chapter_publish?.pauseAfter
			for (const [action, expected] of [
				['stop_after', true],
				['cancel_stop_after', false],
			] as const) {
				const set = await producerBox.exec('workflow_control', action, {
					action,
					chapterId: CHAPTER_2,
				})
				expect(set.isError).toBeFalsy()
				expect(pauses()).toBe(expected)
			}

			await producerBox.exec('workflow_control', 'wf5', {
				action: 'pause',
				reason: '等待创作者确认',
			})
			await producerBox.exec('workflow_control', 'wf6', {
				action: 'set_priority',
				priority: 90,
			})
			await producerBox.exec('workflow_control', 'wf7', {
				action: 'resume',
			})
			expect(hookCalls).toEqual([
				`pause:${WORK_ID}`,
				`priority:${WORK_ID}:90`,
				`resume:${WORK_ID}`,
			])

			const dispatchRedo = await producerBox.exec('workflow_dispatch', 'wf8', {
				actionKind: 'redo_chapter',
				targetId: CHAPTER_1,
				reason: '重做第一章以对齐新设定',
			})
			const dispatchDetails = getDetails<{
				mode: string
				proposalId: string
			}>(dispatchRedo)
			expect(dispatchDetails.mode).toBe('confirm_proposal')
			expect(
				project.store.getProposal(dispatchDetails.proposalId)?.status,
			).toBe('pending')

			const writerBox = makeToolbox({
				project,
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				sessionId: writerSession.sessionId,
				role: 'writer',
			})
			expect(
				(
					await writerBox.exec('workflow_update_plan', 'wf_deny', {
						preset: 'full_auto',
					})
				).isError,
			).toBe(true)
		})

		it('rules & crew-sync tools: role-scoped rule permissions, regex validation compatible with config.applyReplacements, sync report & downstream confirm proposal', async () => {
			const { project } = await makeTempProject('rules-sync')
			const producerSession = createRoleSession(
				project,
				'producer',
				'work',
				WORK_ID,
			)
			const writerSession = createRoleSession(
				project,
				'writer',
				'chapter',
				CHAPTER_1,
			)

			let writerCfgState: WriterConfigSnapshot = {
				style: '简洁克制',
				constraints: '不要现代网络梗',
				replacements: [],
			}
			const writerConfigStore: WriterConfigStore = {
				read: () => writerCfgState,
				update: (change, options) => {
					options?.signal?.throwIfAborted()
					const updated = change(writerCfgState)
					options?.onCommit?.(writerCfgState)
					writerCfgState = updated
					return updated
				},
			}

			const writerBox = makeToolbox({
				project,
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				sessionId: writerSession.sessionId,
				role: 'writer',
				writerConfigStore,
			})
			const producerBox = makeToolbox({
				project,
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				sessionId: producerSession.sessionId,
				role: 'producer',
				writerConfigStore,
			})

			const addOwn = await writerBox.exec('rules_write', 'ru1', {
				action: 'add',
				targetRole: 'writer',
				text: '对白尽量短促有力。',
			})
			expect(addOwn.isError).toBeFalsy()
			const proposed = getDetails<{ proposalId: string }>(addOwn)
			expect(project.store.getProposal(proposed.proposalId)?.status).toBe(
				'pending',
			)
			expect(project.store.listRoleRules(WORK_ID)).toEqual([])
			const { ruleId } = project.store.addRoleRule({
				workId: WORK_ID,
				role: 'writer',
				text: '保留专用称呼。',
			})
			const toggleOwn = await writerBox.exec('rules_write', 'ru2', {
				action: 'toggle',
				ruleId,
				enabled: false,
			})
			expect(toggleOwn.isError).toBeFalsy()
			expect(project.store.listRoleRules(WORK_ID)).toMatchObject([
				{ ruleId, enabled: true },
			])

			expect(
				(
					await writerBox.exec('rules_write', 'ru_deny1', {
						action: 'add',
						targetRole: 'director',
						text: '越权规则',
					})
				).isError,
			).toBe(true)
			expect(
				(
					await writerBox.exec('rules_write', 'ru_deny2', {
						action: 'add',
						targetRole: 'all',
						text: '越权全员规则',
					})
				).isError,
			).toBe(true)

			expect(
				(
					await producerBox.exec('rules_write', 'ru_prod', {
						action: 'add',
						targetRole: 'all',
						text: '全员遵守简体中文标点规范。',
					})
				).isError,
			).toBeFalsy()

			const badRegexRes = await writerBox.exec(
				'writer_config_write',
				'wc_bad',
				{
					replacements: [{ find: '[unclosed', replace: 'x', enabled: true }],
				},
			)
			expect(badRegexRes.isError).toBe(true)

			const validWcRes = await writerBox.exec('writer_config_write', 'wc_ok', {
				replacements: [
					{
						name: '统一称呼',
						find: '林晚晚',
						flags: 'g',
						replace: '林晚',
						enabled: true,
					},
				],
			})
			expect(validWcRes.isError).toBeFalsy()
			expect(
				applyReplacements(
					'林晚晚走进星港，林晚晚看向天空。',
					writerCfgState.replacements,
				),
			).toBe('林晚走进星港，林晚看向天空。')

			const syncRes = await writerBox.exec('crew_sync_report', 'cs1', {
				summary: '已完成第一章台词微调',
				chapterId: CHAPTER_1,
				changedTargets: ['scene:00000001'],
			})
			expect(syncRes.isError).toBeFalsy()
			expect(
				project.store
					.listSessionEntries(producerSession.sessionId)
					.some((e) => e.kind === 'sync'),
			).toBe(true)

			const propRes = await writerBox.exec('crew_propose_downstream', 'cs2', {
				actionKind: 'restage_chapter',
				targetKind: 'chapter',
				targetId: CHAPTER_1,
				reason: '第一章新增出场人物，需导演重新调度',
				targetRole: 'director',
			})
			expect(propRes.isError).toBeFalsy()
			const propDetails = getDetails<{
				proposal: { proposalId: string; status: string }
			}>(propRes)
			expect(propDetails.proposal.status).toBe('pending')
			expect(project.store.getSession(producerSession.sessionId)?.status).toBe(
				'waiting_confirm',
			)
			await expect(
				writerBox.exec('crew_propose_downstream', 'cs-invalid-action', {
					actionKind: '请求画师新增美术资产',
					targetKind: 'chapter',
					targetId: CHAPTER_1,
					reason: '用中文自造动作类型的调用必须被拒绝。',
				}),
			).rejects.toThrow('actionKind')
			expect(
				project.store
					.listProposals(WORK_ID)
					.some((proposal) => proposal.actionKind.includes('请求画师')),
			).toBe(false)
		})
		it('crew_sync_report / crew_propose_downstream strip meta-instructions addressed to other roles/system from creator-facing summaries and cards', async () => {
			const { project } = await makeTempProject('sync-meta-strip')
			const producerSession = createRoleSession(
				project,
				'producer',
				'work',
				WORK_ID,
			)
			const archivistSession = createRoleSession(
				project,
				'archivist',
				'import',
				WORK_ID,
			)
			const archivistBox = makeToolbox({
				project,
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				sessionId: archivistSession.sessionId,
				role: 'archivist',
			})

			// 模型把「请向创作者展示目录确认卡」这类给其他角色/系统的指令混进
			// 汇报摘要时，落库前的摘要与两张卡片状态都必须剥离指令句、保留成果描述。
			const instructionSummary =
				'已整理第一卷大纲与核心设定。请向创作者展示目录确认卡，并请制片确认后进入下一步。'
			const syncRes = await archivistBox.exec('crew_sync_report', 'ms1', {
				summary: instructionSummary,
			})
			expect(syncRes.isError).toBeFalsy()
			const syncDetails = getDetails<{ summary: string }>(syncRes)
			expect(syncDetails.summary).toBe('已整理第一卷大纲与核心设定。')
			const ordinaryReport = await archivistBox.exec(
				'crew_sync_report',
				'ms1-ordinary',
				{ summary: '建议后续补充地点设定' },
			)
			expect(getDetails<{ summary: string }>(ordinaryReport).summary).toBe(
				'建议后续补充地点设定',
			)
			const directiveOnlyReport = await archivistBox.exec(
				'crew_sync_report',
				'ms1-directive-only',
				{ summary: '请调用 bible_write' },
			)
			expect(getDetails<{ summary: string }>(directiveOnlyReport).summary).toBe(
				'本次汇报未提供可展示的进展摘要。',
			)

			const filteredLabelReport = await archivistBox.exec(
				'crew_sync_report',
				'ms1-label',
				{
					summary: '已补充地点设定。',
					focusLabel: '请制片确认门禁',
					focusKind: 'chapter',
					focusId: CHAPTER_1,
				},
			)
			expect(
				getDetails<{ focusLabel?: string }>(filteredLabelReport),
			).not.toHaveProperty('focusLabel')

			// 同步条目写入制片会话时间线，创作者可见摘要同样不得携带指令。
			const lastSync = project.store
				.listSessionEntries(producerSession.sessionId)
				.filter((entry) => entry.kind === 'sync')
				.find(
					(entry) => entry.content.summary === '已整理第一卷大纲与核心设定。',
				)
			expect(lastSync?.content.summary).toBe('已整理第一卷大纲与核心设定。')

			const reportTool = archivistBox.tool('crew_sync_report')
			const successCard = reportTool.present(
				{ summary: instructionSummary },
				syncRes,
				{
					toolName: 'crew_sync_report',
					toolCallId: 'ms1',
					status: 'success',
				},
			)
			const runningCard = reportTool.present(
				{ summary: instructionSummary },
				undefined,
				{
					toolName: 'crew_sync_report',
					toolCallId: 'ms1',
					status: 'running',
				},
			)
			for (const [state, card] of [
				['success', successCard],
				['running', runningCard],
			] as const) {
				for (const text of collectUiCardStrings(card)) {
					expect(text, `${state} card meta leak: ${text}`).not.toMatch(
						/确认卡|请制片|向创作者展示|进入下一步/u,
					)
				}
			}

			// 下游提请理由走同一条剥离规则。
			const propRes = await archivistBox.exec(
				'crew_propose_downstream',
				'ms2',
				{
					actionKind: 're_review_chapter',
					targetKind: 'chapter',
					targetId: CHAPTER_1,
					reason: '第一章伏笔表有更新。请制片向创作者发起确认卡。',
					title: '请制片展示确认卡',
				},
			)
			expect(propRes.isError).toBeFalsy()
			const propDetails = getDetails<{ summary: string; title: string }>(
				propRes,
			)
			expect(propDetails.summary).toBe('第一章伏笔表有更新。')
			expect(propDetails.title).toBe('提请重新审校章节剧本')
		})
	})

	describe('4. writer initial chapter draft flow (RoleSessionRuntime + finishTurn + steer)', () => {
		it('builds clean writer context excluding .notes.txt and future spoilers, steers syntax repair on Turn 1, and saves valid NVS on Turn 2', async () => {
			const { project } = await makeTempProject('writer-draft-flow')
			const ch1Ref = {
				volumeId: VOLUME_ID,
				workId: WORK_ID,
				chapterId: CHAPTER_1,
			}
			const ch2Ref = {
				volumeId: VOLUME_ID,
				workId: WORK_ID,
				chapterId: CHAPTER_2,
			}

			await project.writeFile(
				projectFiles.chapterText(CHAPTER_1),
				'第一夜的风穿过港口。',
			)
			await project.writeFile(
				projectFiles.chapterText(CHAPTER_2),
				'林晚推开控制室的门，看见雷达闪烁。',
			)
			await project.writeFile(
				projectFiles.chapterNotes(CHAPTER_2),
				'绝密批注：本章暗藏伏笔，不要出现在剧本里。',
			)

			await saveSceneScript(project, {
				ref: ch1Ref,
				sceneId: '00000001',
				actor: 'writer',
				source: [
					'scene 港口夜风',
					'source p0001-p0001',
					': 港口归于寂静。 #a001',
				].join('\n'),
			})

			project.store.upsertChapter({
				workId: WORK_ID,
				chapterId: 'ch3',
				volumeId: VOLUME_ID,
				title: '第三章',
				seq: 3,
				status: 'pending',
			})

			const scope = {
				level: 'work' as const,
				volumeId: VOLUME_ID,
				workId: WORK_ID,
			}
			await project.write(projectFiles.character(scope, 'lin'), {
				formatVersion,
				entries: [
					{
						id: 'lin',
						status: 'confirmed',
						name: '林晚',
						aliases: [],
						identity: '领航员',
						firstSeenChapter: CHAPTER_1,
						revealedChapter: CHAPTER_1,
					},
				],
			})
			// 本章登场，名字到第三章才揭晓。
			await project.write(projectFiles.character(scope, 'keeper'), {
				formatVersion,
				entries: [
					{
						id: 'keeper',
						status: 'confirmed',
						name: '沈砚',
						aliases: [],
						firstSeenChapter: CHAPTER_2,
					},
				],
			})
			new SourceIndex(project.database).updateChapter(WORK_ID, 'ch3', [
				{ id: 'p0001', text: '「我叫沈砚。」守塔人说。' },
			])
			await project.write(projectFiles.character(scope, 'secret_boss'), {
				formatVersion,
				entries: [
					{
						id: 'secret_boss',
						status: 'confirmed',
						name: '未知幕后人',
						aliases: [],
						identity: '终章角色',
						firstSeenChapter: 'ch3',
						revealedChapter: 'ch3',
					},
				],
			})

			const draftCtx = await buildWriterDraftContext(project, {
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				chapterId: CHAPTER_2,
				writerStyle: '简洁明快',
			})
			expect(draftCtx.userPrompt).toContain(
				'林晚推开控制室的门，看见雷达闪烁。',
			)
			expect(draftCtx.userPrompt).not.toContain('绝密批注')
			expect(draftCtx.userPrompt).toContain('林晚')
			expect(draftCtx.revealedCharacterIds).toContain('lin')
			expect(draftCtx.userPrompt).toMatch(/沈砚｜称呼：本章原文还没出现/)
			expect(draftCtx.userPrompt).not.toMatch(/林晚｜称呼/)
			expect(draftCtx.userPrompt).toContain('港口归于寂静')
			expect(draftCtx.revealedCharacterIds).not.toContain('secret_boss')
			expect(draftCtx.userPrompt).not.toContain('secret_boss')
			expect(draftCtx.userPrompt).not.toContain('未知幕后人')

			const writerSession = createRoleSession(
				project,
				'writer',
				'chapter',
				CHAPTER_2,
			)
			const runtime = new RoleSessionRuntime({ project })

			const steeredPrompts: string[] = []
			let savedInfo: { sceneIds: string[]; revision: number } | undefined
			let pendingSteer: Promise<unknown> | undefined

			const rawHook = createWriterChapterDraftHook({
				project,
				ref: ch2Ref,
				knownCharacterIds: new Set(['lin']),
				replacements: [
					{
						find: '雷达灯',
						flags: 'g',
						replace: '雷达屏幕',
						enabled: true,
					},
				],
				onSteerFix: (fixPrompt) => {
					steeredPrompts.push(fixPrompt)
					pendingSteer = runtime.steer(writerSession.sessionId, fixPrompt)
				},
				onSaved: (saved) => {
					savedInfo = { sceneIds: saved.sceneIds, revision: saved.revision }
				},
			})

			let turn = 0
			let turn2SawRepairSteer = false
			const streamFn: StreamFn = (m, context) => {
				turn += 1
				if (turn === 1) {
					return emitTextTurn(
						m as Model<'openai-completions'>,
						[
							'scene 控制室微光',
							'source p0001-p0001',
							'unknown_speaker: 雷达灯在闪烁。',
							'lin as 母亲: 你在做什么？',
							'lin: 看灯。',
							'lin as 母亲: 早点睡。',
						].join('\n'),
					)
				}
				turn2SawRepairSteer = context.messages.some(
					(msg) =>
						msg.role === 'user' &&
						Array.isArray(msg.content) &&
						msg.content.some(
							(b): b is TextContent =>
								b.type === 'text' && b.text.includes('校验未通过'),
						),
				)
				return emitTextTurn(
					m as Model<'openai-completions'>,
					[
						'scene 控制室微光',
						'source p0001-p0001',
						': 林晚推开控制室的门。',
						'lin: 雷达灯一直在闪烁。',
					].join('\n'),
				)
			}

			const runRes = await runtime.runSession({
				sessionId: writerSession.sessionId,
				model: makeModel(),
				systemPrompt: `${buildRoleSystemPrompt('writer', { targetLanguage: '简体中文' })}\n${draftCtx.systemAddendum}`,
				tools: [],
				prompt: draftCtx.userPrompt,
				streamFn,
				finishTurn: async (turnState, signal) => {
					const decision = await rawHook(turnState, signal)
					if (pendingSteer) {
						await pendingSteer
						pendingSteer = undefined
					}
					return decision ?? undefined
				},
			})

			expect(turn).toBe(2)
			expect(turn2SawRepairSteer).toBe(true)
			expect(steeredPrompts).toHaveLength(1)
			expect(steeredPrompts[0]).toContain('「母亲」')
			expect(steeredPrompts[0]).toMatch(/[\u4e00-\u9fff]/)
			expect(steeredPrompts[0]).not.toMatch(/\bE_[A-Z_]+\b/)
			expect(runRes.session.status).toBe('done')
			const saved = requirePresent(savedInfo, 'savedInfo')
			expect(saved.sceneIds).toHaveLength(1)
			expect(saved.revision).toBeGreaterThan(1)

			const savedScenePath = join(
				project.root,
				projectFiles.scene(ch2Ref, saved.sceneIds[0]),
			)
			const savedSceneText = await readFile(savedScenePath, 'utf8')
			expect(savedSceneText).toContain('雷达屏幕一直在闪烁')
			expect(savedSceneText).not.toContain('雷达灯')
		})
	})

	describe('5. exhaustive CrewTool.present() audit across all tools', () => {
		it('never leaks raw JSON, stack trace frames, or raw English error codes across running, success, and error states', async () => {
			const { project } = await makeTempProject('present-audit')
			const session = createRoleSession(project, 'producer', 'work', WORK_ID)
			const tools = createAllCrewTools({
				project,
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				sessionId: session.sessionId,
				role: 'producer',
			})

			expect(tools.map((t) => t.name).sort()).toEqual(
				[...ALL_CREW_TOOL_NAMES].sort(),
			)

			const RAW_JSON_RE = /^\s*(?:\{[\s\S]*\}|\[[\s\S]*\])$/
			const STACK_FRAME_RE = /\bat\s+\S+\s*\(/
			const ENGLISH_ERROR_CODE_RE =
				/\b(?:ENOENT|EACCES|EISDIR|EEXIST|E_SYNTAX|E_PARSE|E_UNKNOWN_\w+|TypeError|ReferenceError|SyntaxError|SQLITE_\w+)\b/

			const nastyJsonError = '{ "code": "ENOENT", "rawJson": true }'
			const nastyStackError =
				'TypeError: E_SYNTAX at foo.ts:12\n    at runTool (packages/creator/src/foo.ts:12:4)'

			const show = {
				action: 'result',
				title: '本卷核对',
				summary: '已核对原文。',
				fields: [{ label: '首章', value: '人物关系一致。' }],
			}
			const sampleArgsByTool: Record<string, Record<string, unknown>> = {
				crew_show_card: show,
				crew_delegate: {
					tasks: [{ task: '查阅第一章', summary: '核对第一章' }],
				},
				source_read: { chapterId: CHAPTER_1, offset: 0, limit: 20 },
				source_read_notes: { chapterId: CHAPTER_1 },
				source_search: { query: '星港' },
				source_edit_volumes: {
					action: 'rename_chapter',
					chapterId: CHAPTER_1,
					title: '新标题',
				},
				source_screen_illustrations: { action: 'list' },
				bible_read: { collection: 'all' },
				bible_search: { query: '林晚' },
				bible_write: {
					collection: 'character',
					entry: { id: 'lin', name: '林晚' },
				},
				bible_resolve_conflict: {
					collection: 'character',
					entryId: 'lin',
					resolution: 'keep_existing',
					reason: '保持一致',
				},
				script_read_chapter: { chapterId: CHAPTER_1 },
				script_read_context: { chapterId: CHAPTER_1 },
				script_search: { query: '星港' },
				edit_scene: {
					chapterId: CHAPTER_1,
					sceneId: '00000001',
					mode: 'replace_lines',
					edits: [{ lineId: '1111', newLine: ': 测试。' }],
				},
				review_submit: {
					chapterId: CHAPTER_1,
					verdict: 'pass',
					summary: '通过审校',
					issues: [],
				},
				review_return_to_writer: {
					chapterId: CHAPTER_1,
					summary: '需补充细节',
					requiredFixes: [
						{
							sceneId: '00000001',
							issue: '环境描写不足',
							guidance: '补写环境',
						},
					],
				},
				assets_read: { action: 'list' },
				assets_adopt: { assetId: 'rin/coat/neutral' },
				text_replace: { find: '凛', replace: '铃' },
				art_direct: {
					chapterId: CHAPTER_1,
					summary: '星港以晨雾开场，突出林晚出发时的表情。',
					scenes: [{ sceneId: '00000001', directives: [] }],
				},
				art_paint: {
					assetId: 'lin/default/neutral',
					kind: 'character',
					subject: '银白短发少女',
					pose: '正面站姿',
					mood: '平和',
				},
				art_inspect: {
					assetId: 'lin/default/neutral',
					versionId: 'v1',
					verdict: 'pass',
					scores: {
						identity: 0.9,
						anchors: 0.9,
						description: 0.9,
						style: 0.9,
						artifacts: 0.9,
					},
					styleItems: {
						lineWeight: { pass: true, reason: 'ok' },
						skin: { pass: true, reason: 'ok' },
						shadowDepth: { pass: true, reason: 'ok' },
						fragmentTexture: { pass: true, reason: 'ok' },
					},
					failedChecks: [],
					feedback: '视觉验收通过',
				},
				workflow_read_plan: {},
				workflow_update_plan: { preset: 'default' },
				workflow_update_work_settings: { targetLanguage: '简体中文' },
				workflow_control: { action: 'pause', reason: '暂停核查' },
				workflow_dispatch: {
					actionKind: 'redo_chapter',
					targetId: CHAPTER_1,
					reason: '重做章节',
				},
				craft_read: { topic: 'foreshadowing' },
				rules_list: {},
				rules_write: {
					action: 'add',
					targetRole: 'writer',
					text: '保持简短对白。',
				},
				writer_config_read: {},
				writer_config_write: { style: '简洁' },
				crew_sync_report: { summary: '已完成核对' },
				crew_propose_downstream: {
					actionKind: 'restage_chapter',
					targetKind: 'chapter',
					targetId: CHAPTER_1,
					reason: '请导演复核',
				},
			}

			const sampleSuccessDetailsByTool: Record<string, unknown> = {
				crew_show_card: show,
				crew_delegate: {
					children: [
						{
							sessionId: 'child:test',
							linkedSessionId: session.sessionId,
							summary: '核对第一章',
						},
					],
				},
				source_read: {
					ok: true,
					chapterId: CHAPTER_1,
					title: '第一章',
					paragraphs: [{ id: 'p0001', text: '正文' }],
					totalParagraphs: 1,
					returnedCount: 1,
					offset: 0,
					hasMore: false,
					fromSourceIndex: true,
					noteCount: 0,
				},
				source_read_notes: {
					ok: true,
					chapterId: CHAPTER_1,
					title: '第一章',
					separateReferenceOnly: true,
					notes: ['批注一'],
					totalNotes: 1,
					returnedCount: 1,
					hasMore: false,
				},
				source_search: {
					ok: true,
					query: '星港',
					hits: [
						{
							chapterId: CHAPTER_1,
							paragraphId: 'p0001',
							text: '星港',
							snippet: '星港',
							rank: 1,
						},
					],
					totalReturned: 1,
				},
				source_edit_volumes: {
					ok: true,
					action: 'rename_chapter',
					proposalId: 'prop-1',
					workRevision: 2,
					affectedChapterIds: [CHAPTER_1],
					summaryText: '已将章节重命名为「新标题」。',
				},
				source_screen_illustrations: {
					ok: true,
					action: 'list',
					illustrations: [],
				},
				bible_read: {
					ok: true,
					collection: 'all',
					entries: [],
					total: 0,
					returnedCount: 0,
					hasMore: false,
				},
				bible_search: {
					ok: true,
					query: '林晚',
					hits: [],
					totalMatches: 0,
				},
				bible_write: {
					ok: true,
					collection: 'character',
					entryId: 'lin',
					scopeLevel: 'work',
					workRevision: 2,
					staleAssetIds: [],
					proposalId: 'prop-2',
					summaryText: '已更新角色「林晚」设定。',
				},
				bible_resolve_conflict: {
					ok: true,
					collection: 'character',
					entryId: 'lin',
					resolution: 'keep_existing',
					proposalId: 'prop-3',
					summaryText: '已保留既有设定。',
				},
				script_read_chapter: {
					ok: true,
					chapterId: CHAPTER_1,
					title: '第一章',
					revision: 1,
					scenes: [],
					sceneCount: 0,
					returnedCount: 0,
					hasMore: false,
				},
				script_search: { query: '星港', total: 0, hits: [] },
				script_read_context: {
					ok: true,
					chapterId: CHAPTER_1,
					title: '第一章',
					seq: 1,
					revision: 1,
				},
				edit_scene: {
					ok: true,
					chapterId: CHAPTER_1,
					sceneId: '00000001',
					revision: 2,
					proposalId: 'prop-4',
					downstreamConflict: {
						hasConflict: false,
						requiresProducerDecision: false,
						activeSessions: [],
					},
					summaryText: '已保存剧本场景修改。',
				},
				review_submit: {
					ok: true,
					chapterId: CHAPTER_1,
					record: {
						chapterId: CHAPTER_1,
						chapterTitle: '第一章',
						chapterRevision: 1,
						verdict: 'pass',
						summary: '审校通过',
						issues: [],
						submittedAt: Date.now(),
					},
				},
				review_return_to_writer: {
					ok: true,
					chapterId: CHAPTER_1,
					chapterTitle: '第一章',
					chapterRevision: 1,
					summary: '已退回编剧修改',
					requiredFixes: [
						{
							sceneId: '00000001',
							issue: '环境描写不足',
							guidance: '补写环境',
						},
					],
					syncEntryIds: [],
				},
				assets_read: {
					action: 'list',
					assets: [],
					registryMatches: [],
				},
				assets_adopt: { assetId: 'rin/coat/neutral', versionId: 'v1' },
				text_replace: {
					find: '凛',
					replace: '铃',
					count: 1,
					chapterIds: [CHAPTER_1],
					chapters: [{ chapterId: CHAPTER_1, title: '第一章', count: 1 }],
					entries: [],
				},
				art_direct: {
					chapterId: CHAPTER_1,
					summary: '星港以晨雾开场，突出林晚出发时的表情。',
					scenes: [
						{
							sceneId: '00000001',
							directivesApplied: 0,
							sceneUpdated: false,
						},
					],
					directivesApplied: 0,
					sceneUpdated: false,
					plannedAssetIds: [],
					mergedExpressions: {},
				},
				art_paint: {
					assetId: 'lin/default/neutral',
					versionId: 'v1',
					width: 1024,
					height: 1536,
					checkPassed: true,
					referenceCount: 1,
				},
				art_inspect: {
					assetId: 'lin/default/neutral',
					versionId: 'v1',
					verdict: 'pass',
					feedback: '视觉验收通过',
				},
				workflow_read_plan: {
					steps: [],
					workStatus: 'running',
					settings: null,
					volumeId: VOLUME_ID,
				},
				workflow_update_plan: {
					plan: {
						planId: 'plan-1',
						workId: WORK_ID,
						scopeKind: 'work',
						scopeId: WORK_ID,
						steps: [],
						updatedBy: 'producer',
						updatedAt: Date.now(),
					},
					proposalId: 'prop-5',
					preset: 'default',
					scopeLabel: '整部作品',
				},
				workflow_update_work_settings: {
					settings: {
						adaptation: 'balanced',
						density: 'standard',
						targetLanguage: '简体中文',
						resolution: '2K',
						customMarks: {},
					},
					changedFields: ['目标语言'],
					proposalId: 'prop-6',
				},
				workflow_control: {
					action: 'pause',
					work: {
						workId: WORK_ID,
						volumeId: VOLUME_ID,
						title: '星港测试作品',
						status: 'paused',
						revision: 1,
						metadata: {},
						createdAt: Date.now(),
						updatedAt: Date.now(),
					},
					reason: '暂停核查',
				},
				workflow_dispatch: {
					mode: 'confirm_proposal',
					actionKind: 'redo_chapter',
					targetId: CHAPTER_1,
					proposalId: 'prop-7',
					title: '重做章节确认',
					summary: '等待确认重做第一章',
					fields: [{ label: '目标', value: CHAPTER_1 }],
				},
				craft_read: {
					title: '推理伏笔',
					method: '留下可见线索。',
					example: '钟比船笛早响。',
					check: '真相揭晓前有依据吗？',
				},
				rules_list: {
					rules: [],
				},
				rules_write: (
					await requirePresent(
						tools.find((t) => t.name === 'rules_write'),
						'规则建议',
					).execute('rules-audit', sampleArgsByTool.rules_write)
				).details,
				writer_config_read: {
					config: { style: '简洁', constraints: '', replacements: [] },
				},
				writer_config_write: {
					config: { style: '简洁', constraints: '', replacements: [] },
					proposalId: 'prop-9',
					changedFields: ['文风'],
				},
				crew_sync_report: {
					producerSessionId: session.sessionId,
					entryIds: ['e1'],
					actorRole: 'writer',
					summary: '已完成核对',
					changedTargets: [],
				},
				crew_propose_downstream: {
					proposal: {
						proposalId: 'prop-10',
						workId: WORK_ID,
						sessionId: session.sessionId,
						entryId: null,
						actionKind: 'restage_chapter',
						status: 'pending',
						targetKind: 'chapter',
						targetId: CHAPTER_1,
						targetRevision: 1,
						summary: {},
						createdAt: Date.now(),
						resolvedAt: null,
					},
					producerSessionId: session.sessionId,
					title: '下游重排确认',
					summary: '请确认下游导演重排',
					fields: [{ label: '目标', value: CHAPTER_1 }],
				},
			}

			const assertCardClean = (
				toolName: string,
				state: string,
				card: UiCard,
			) => {
				const texts = collectUiCardStrings(card)
				for (const text of texts) {
					expect(text, `${toolName} [${state}] raw JSON: ${text}`).not.toMatch(
						RAW_JSON_RE,
					)
					expect(
						text,
						`${toolName} [${state}] rawJson key: ${text}`,
					).not.toContain('"rawJson"')
					expect(text, `${toolName} [${state}] {" leak: ${text}`).not.toContain(
						'{"',
					)
					expect(
						text,
						`${toolName} [${state}] stack frame: ${text}`,
					).not.toMatch(STACK_FRAME_RE)
					expect(
						text,
						`${toolName} [${state}] English error code: ${text}`,
					).not.toMatch(ENGLISH_ERROR_CODE_RE)
				}
			}

			for (const tool of tools) {
				const args = sampleArgsByTool[tool.name]
				expect(args, `Missing sample args for ${tool.name}`).toBeDefined()

				const runningCard = presentCrewToolCall(tool, args, undefined, {
					toolName: tool.name,
					toolCallId: `tc-run-${tool.name}`,
					status: 'running',
				})
				assertCardClean(tool.name, 'running', runningCard)

				const successCard = presentCrewToolCall(
					tool,
					args,
					{
						content: [{ type: 'text', text: '操作已完成。' }],
						details: sampleSuccessDetailsByTool[tool.name],
					},
					{
						toolName: tool.name,
						toolCallId: `tc-ok-${tool.name}`,
						status: 'success',
					},
				)
				assertCardClean(tool.name, 'success', successCard)
				expect(successCard.status, `${tool.name} [success] status`).not.toBe(
					'error',
				)
				expect(successCard.status, `${tool.name} [success] status`).not.toBe(
					'running',
				)

				const errorJsonCard = presentCrewToolCall(
					tool,
					args,
					{
						content: [{ type: 'text', text: nastyJsonError }],
						details: undefined,
						isError: true,
					},
					{
						toolName: tool.name,
						toolCallId: `tc-err-json-${tool.name}`,
						status: 'error',
					},
				)
				assertCardClean(tool.name, 'error-json', errorJsonCard)

				const errorStackCard = presentCrewToolCall(
					tool,
					args,
					{
						content: [{ type: 'text', text: nastyStackError }],
						details: undefined,
						isError: true,
					},
					{
						toolName: tool.name,
						toolCallId: `tc-err-stack-${tool.name}`,
						status: 'error',
					},
				)
				assertCardClean(tool.name, 'error-stack', errorStackCard)
			}

			const sourceReadTool = requirePresent(
				tools.find((t) => t.name === 'source_read'),
				'source_read tool',
			)
			const missingChapterResult = await sourceReadTool.execute('tc-real-err', {
				chapterId: 'missing_chapter_999',
			})
			const missingChapterCard = presentCrewToolCall(
				sourceReadTool,
				{ chapterId: 'missing_chapter_999' },
				missingChapterResult,
				{ toolName: 'source_read', toolCallId: 'tc-real-err', status: 'error' },
			)
			assertCardClean('source_read', 'real-error', missingChapterCard)
		})
	})
})
