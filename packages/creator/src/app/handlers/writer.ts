import { randomUUID } from 'node:crypto'
import { createRoleContextTransform } from '../../agent-runtime'
import { dropLegacyWriterSampling } from '../../config'
import type { CommandInput, CommandOutput } from '../../contract'
import { validateReplacementRegex } from '../../contract/config-replacements'
import {
	type WriterCatalog,
	type WriterPreset,
	writerPreset,
} from '../../contract/writer'
import {
	buildWriterDraftContext,
	renderRolePrompt,
	sampleWriterDraft,
} from '../../crew/roles'
import { composeWriting, selectedPreset } from '../../crew/writer'
import {
	createDisplayTextResolver,
	paragraphDisplayLabel,
} from '../../domain/assets'
import { DomainProject } from '../../domain/project'
import {
	preferences,
	rolePreference,
	writePreferences,
} from '../../domain/settings'
import { sampleWorkId } from '../../domain/usage'
import { withUsage } from '../../usage'
import { CREW_TOOL_DISPLAY_OPTIONS } from './dto'
import type { CapabilityHandlerModule, CrewHandlerContext } from './types'

function invalid(message: string): never {
	throw { code: 'invalid_config', message }
}
function validate(preset: WriterPreset) {
	if (!preset.name.trim() || !preset.id.trim())
		invalid('预设名称与标识不能为空。')
	const seen = new Set<string>()
	for (const [index, b] of preset.blocks.entries()) {
		if (seen.has(b.id)) invalid(`第 ${index + 1} 个提示块的标识重复。`)
		seen.add(b.id)
		if (b.position === 'system_start' && b.role !== 'system')
			invalid(`第 ${index + 1} 个提示块的系统首段必须使用系统角色。`)
		if (b.position === 'message_depth' && b.depth === undefined)
			invalid(`第 ${index + 1} 个提示块缺少深度。`)
	}
	for (const [index, r] of preset.writerSettings.replacements.entries()) {
		const issue = validateReplacementRegex(r.find, r.flags)
		if (issue) invalid(`第 ${index + 1} 条正则无效：${issue}`)
	}
	return {
		...preset,
		blocks: preset.blocks.map((b) =>
			b.source === 'custom' ? b : { ...b, content: '' },
		),
	}
}
function lookup(c: WriterCatalog, id: string) {
	return c.presets.find((p) => p.id === id) ?? invalid('找不到指定编剧预设。')
}
type Preview = CommandInput<'writer.presets.preview'>

async function previewMessages(
	ctx: CrewHandlerContext,
	input: Preview,
	signal: AbortSignal,
	project?: DomainProject,
): Promise<CommandOutput<'writer.presets.preview'>> {
	const { workId, chapterId, sampleText, sceneId, preset } = input
	const config = await ctx.deps.readCrewConfig?.()
	const defaults = config?.creationDefaults
	const global = config?.production?.roleSettings?.writer
	const local =
		project && workId
			? preferences(project, workId).roleOverrides?.writer
			: undefined
	const chapter =
		project && workId
			? chapterId
				? project.store.getChapter(workId, chapterId)
				: project.store.listChapters(workId)[0]
			: undefined
	if (workId && !chapter) invalid('找不到试写章节。')
	const draft =
		project && chapter
			? await buildWriterDraftContext(project, {
					workId: chapter.workId,
					volumeId: chapter.volumeId,
					chapterId: chapter.chapterId,
					sampleText,
					sceneId,
					creationDefaults: defaults,
					blocks: preset.blocks,
					writerStyle: preset.writerSettings.style,
					writerConstraints: preset.writerSettings.constraints,
				})
			: sampleWriterDraft(preset, sampleText, defaults)
	// 预览没有备料轮，不引用旧笔记或虚构助手消息。
	const writing = composeWriting(preset, draft, '')
	const prompt = renderRolePrompt(
		'writer',
		{ targetLanguage: draft.targetLanguage },
		rolePreference(global, local).systemPrompt,
	)
	const system = [writing.prefix, prompt, draft.systemAddendum]
		.filter(Boolean)
		.join('\n\n')
	const base = [
		{ role: 'system' as const, content: system, timestamp: Date.now() },
		{ role: 'user' as const, content: draft.userPrompt, timestamp: Date.now() },
	]
	const selected =
		project && chapter
			? await createRoleContextTransform({
					project,
					workId: chapter.workId,
					chapterId: chapter.chapterId,
					role: 'writer',
					sessionId: '',
				})(base, signal)
			: base
	const display =
		project && chapter
			? createDisplayTextResolver(
					project,
					chapter.workId,
					CREW_TOOL_DISPLAY_OPTIONS,
				)
			: (text: string) =>
					text
						.replace(/\bp\d{4,}\b/g, paragraphDisplayLabel)
						.replace(/\b[a-z]+(?:_[a-z]+)+\b/g, (name) =>
							CREW_TOOL_DISPLAY_OPTIONS.toolNames.some((tool) => tool === name)
								? (CREW_TOOL_DISPLAY_OPTIONS.toolLabel(name) ?? '对应工具')
								: name,
						)
	const messages: CommandOutput<'writer.presets.preview'>['messages'] = []
	for (const message of writing.inject(selected)) {
		if (
			(message.role === 'system' || message.role === 'user') &&
			typeof message.content === 'string'
		) {
			const text = message.content.replace(/<\/?role-rules>/g, '')
			messages.push({
				role: message.role,
				content: display(
					chapter ? text.replaceAll(`（\`${chapter.chapterId}\`）`, '') : text,
				),
			})
		}
	}
	return { messages }
}

/** 这部作品眼下生效的文风、约束和替换规则：作品自己改过的优先，其次是选用的预设。 */
export async function writerSettingsOf(
	deps: CrewHandlerContext['deps'],
	project: DomainProject,
	workId: string,
) {
	const prefs = preferences(project, workId)
	return selectedPreset(
		await deps.writerCatalog?.readWriterCatalog(),
		prefs.writerPresetId,
		prefs.writerOverride,
		await deps.readWriterConfig?.(),
	).writerSettings
}

export const writerHandlerModule: CapabilityHandlerModule<CrewHandlerContext> =
	{
		capability: 'writer',
		register(registry, ctx) {
			const store = () =>
				ctx.deps.writerCatalog ?? invalid('当前运行时未连接编剧预设存储。')
			const save = async (input: WriterPreset) => {
				const preset = validate(input)
				await store().updateWriterCatalog((c) => ({
					...c,
					presets: c.presets.some((p) => p.id === preset.id)
						? c.presets.map((p) => (p.id === preset.id ? preset : p))
						: [...c.presets, preset],
				}))
				return preset
			}
			registry.register('writer.presets.list', async ({ workId }) => {
				const c = await store().readWriterCatalog()
				const id = workId
					? preferences(await ctx.openProjectForWork(workId), workId)
							.writerPresetId
					: undefined
				const overrideId = c.presets.find((p) => p.id === id)?.id ?? null
				return { ...c, overrideId, selectedId: overrideId ?? c.defaultId }
			})
			registry.register('writer.presets.save', ({ preset }) => save(preset))
			registry.register('writer.presets.copy', async ({ id, name }) => {
				const preset = lookup(await store().readWriterCatalog(), id)
				return save({
					...preset,
					id: randomUUID(),
					name,
					blocks: preset.blocks.map((b) => ({ ...b, id: randomUUID() })),
				})
			})
			registry.register('writer.presets.delete', ({ id }) =>
				store().updateWriterCatalog((c) => {
					lookup(c, id)
					return {
						presets: c.presets.filter((p) => p.id !== id),
						defaultId: c.defaultId === id ? null : c.defaultId,
					}
				}),
			)
			registry.register('writer.presets.default', ({ id }) =>
				store().updateWriterCatalog((c) => {
					if (id) lookup(c, id)
					return { ...c, defaultId: id }
				}),
			)
			registry.register('writer.presets.select', async ({ id, workId }) => {
				if (id) lookup(await store().readWriterCatalog(), id)
				const project = await ctx.openProjectForWork(workId)
				if (!project.store.getWork(workId)) invalid('找不到指定作品。')
				writePreferences(project, workId, { writerPresetId: id ?? undefined })
				return { id }
			})
			registry.register('writer.presets.import', async ({ json }) => {
				let value: unknown
				try {
					value = JSON.parse(json.replace(/^\uFEFF/, ''))
				} catch (error) {
					if (!(error instanceof SyntaxError)) throw error
					invalid('预设文件 JSON 无效：' + error.message)
				}
				dropLegacyWriterSampling((value as WriterPreset | null)?.writerSettings)
				if (!writerPreset.check(value))
					invalid('文件须包含单份预设的标识、名称、编剧设置和提示块。')
				return save(value)
			})
			registry.register('writer.presets.export', async ({ id }) => {
				const preset = lookup(await store().readWriterCatalog(), id)
				return {
					fileName: preset.name.replace(/[\\/:*?"<>|]/g, '_') + '.json',
					json: JSON.stringify(preset, null, 2) + '\n',
				}
			})
			registry.register('writer.presets.preview', async (input, signal) => {
				const request = { ...input, preset: validate(input.preset) }
				const { workId, chapterId, sceneId, sampleText } = request
				if (sceneId && (!chapterId || sampleText))
					invalid('选场试写需要指定章节，不能混入其他片段。')
				if (chapterId && !workId) invalid('请选择作品。')
				if (!workId) return previewMessages(ctx, request, signal)
				if (workId === sampleWorkId) invalid('请选择作品。')
				// openProjectForWork 会恢复调度，resolveProjectDir 对样例库会建库。
				const open = ctx.runtimes.get(workId)?.project
				if (open) return previewMessages(ctx, request, signal, open)
				const dir = await ctx.deps.resolveProjectDir(workId)
				if (!dir) invalid('找不到指定作品。')
				using project = DomainProject.openReadOnly(dir)
				return await previewMessages(ctx, request, signal, project)
			})
			registry.register('writer.presets.test', async (input, signal) =>
				ctx.runWrapped(async () => {
					const { chapterId, sceneId, sampleText } = input
					const preset = validate(input.preset)
					if (!input.workId && !sampleText)
						invalid('请选择作品章节或输入试写片段。')
					if (sceneId && (!chapterId || sampleText))
						invalid('选场试写需要指定章节，不能混入其他片段。')
					const workId = input.workId ?? sampleWorkId
					const project = await ctx.openProjectForWork(workId)
					const chapter = chapterId
						? project.store.getChapter(workId, chapterId)
						: project.store.listChapters(workId)[0]
					if (!chapter) invalid('找不到试写章节。')
					const scheduler = ctx.ensureScheduler(workId, project)
					return withUsage(
						project,
						workId,
						'write',
						() =>
							scheduler.previewWriting(chapter, {
								preset,
								sceneId,
								sampleText,
								signal,
							}),
						'sample',
					)
				}),
			)
		},
	}
