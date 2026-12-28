import { randomBytes } from 'node:crypto'
import type { AgentToolResult } from '@earendil-works/pi-agent-core'
import { arr, int, obj, oneOf, opt, str } from '@earendil-works/pi-schema'
import { projectFiles } from '@novelive/format/model'
import { parseScript } from '@novelive/format/script'
import {
	defineCrewTool,
	recordExecutedAction,
	sanitizeCardText,
	type UiCard,
	type UiCardField,
} from '../../agent-runtime'
import {
	chapterDisplayLabel,
	createDisplayTextResolver,
	resolveInheritedAssetRegistry,
	scriptLabeler,
	workAssetLabel,
} from '../../domain/assets'
import {
	type CrewRole,
	type DomainProject,
	DomainProjectError,
	isFsError,
} from '../../domain/project'
import { sceneRefs } from '../../domain/publication'
import {
	DomainScriptError,
	type DownstreamConflict,
	type ReadChapterScriptsScene,
	readChapterScripts,
	saveSceneScript,
	scriptChange,
	validateSceneScript,
} from '../../domain/script'
import {
	advanceSelection,
	type ManualTurn,
	type TurnAuthority,
} from '../../domain/sessions'
import { takePage } from './page'
import {
	type EditableScene,
	type EditSceneOperation,
	editChapterLines,
	hasText,
	lineEditFields,
	lineIds,
} from './script-edit'

const assetRefs = (source: string) =>
	(source ? parseScript(source).scenes : []).flatMap((scene) =>
		sceneRefs(scene, '').map((use) => use.assetId),
	)

export interface ScriptToolsContext {
	manualTurn?: ManualTurn
	project: DomainProject
	workId: string
	volumeId: string
	sessionId: string
	role: CrewRole
}

export interface ScriptReadSceneSummary {
	sceneId: string
	title?: string
	sourceRange?: { from: string; to: string }
	lineCount: number
	source: string
	warningCount: number
}

export interface ScriptReadChapterDetails {
	ok: boolean
	chapterId: string
	title?: string
	revision?: number
	sceneCount?: number
	returnedCount?: number
	hasMore?: boolean
	nextOffset?: number
	scenes?: ScriptReadSceneSummary[]
	errorMessage?: string
}

export interface ChapterNeighborSnippet {
	chapterId: string
	title: string
	seq: number
	hasScript: boolean
	lines: string[]
}

export interface ScriptReadContextDetails {
	ok: boolean
	chapterId: string
	title?: string
	seq?: number
	revision?: number
	previousChapter?: ChapterNeighborSnippet
	nextChapter?: ChapterNeighborSnippet
	errorMessage?: string
}

export interface EditSceneDiagnosticItem {
	line: number
	col: number
	message: string
	hint: string
}

export interface EditSceneDetails {
	ok: boolean
	chapterId: string
	sceneId: string
	chapterTitle?: string
	sceneLabel?: string
	revision?: number
	warningMessages?: string[]
	downstreamConflict?: DownstreamConflict & { hasConflict: boolean }
	proposalId?: string
	summaryText?: string
	diagnostics?: EditSceneDiagnosticItem[]
	errorMessage?: string
}

const MAX_CONTEXT_LINES = 80
const DEFAULT_PREV_TAIL_LINES = 20
const DEFAULT_NEXT_HEAD_LINES = 15

const ROLE_LABELS: Record<CrewRole, string> = {
	producer: '制片人',
	archivist: '资料员',
	writer: '编剧',
	reviewer: '审校',
	director: '导演',
	painter: '画师',
	art_supervisor: '美术监督',
}

function clampInt(
	value: number | undefined,
	fallback: number,
	max: number,
): number {
	if (value === undefined || !Number.isFinite(value)) return fallback
	return Math.min(Math.max(1, Math.floor(value)), max)
}

function normalizeOffset(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) return 0
	return Math.max(0, Math.floor(value))
}

function formatDiagnosticChinese(d: {
	line: number
	col: number
	message: string
	hint: string
}): string {
	return `第 ${d.line} 行第 ${d.col} 列：${d.message}${d.hint ? `（建议：${d.hint}）` : ''}`
}

function translateScriptError(error: unknown, fallback: string): string {
	if (error instanceof DomainScriptError) {
		switch (error.code) {
			case 'chapter_not_found':
				return '找不到指定的章节，请确认章节编号是否正确。'
			case 'scene_not_found':
				return '找不到指定的场景脚本文件，请确认场景编号是否正确。'
			case 'revision_mismatch':
				return '章节剧本版本已发生变更，请先重新读取最新剧本后再提交修改。'
			case 'invalid_script': {
				const first = error.diagnostics?.find((d) => !d.code.startsWith('W_'))
				if (first) {
					return `剧本语法校验未通过：${formatDiagnosticChinese(first)}`
				}
				return '剧本语法校验未通过，请检查场景头部、台词格式与指令参数。'
			}
		}
	}
	if (isFsError(error, 'ENOENT')) {
		return '未找到对应的章节或场景脚本文件，请确认章节编号是否正确。'
	}
	if (error instanceof DomainProjectError) {
		if (error.code === 'not_found') {
			return '找不到指定的章节或作品记录，请核对编号后重试。'
		}
		if (error.code === 'invalid_document') {
			return '章节元数据格式不合法，无法读取或保存剧本。'
		}
		if (error.code === 'path_escape') {
			return '目标路径超出工程目录范围，操作已被拦截。'
		}
	}
	if (error instanceof Error) {
		const msg = error.message.trim()
		if (
			msg.length > 0 &&
			CJK_CHAR_RE.test(msg) &&
			!/\b(?:ENOENT|EACCES|EPERM|E_[A-Z0-9_]+|W_[A-Z0-9_]+)\b/.test(msg) &&
			!/^\s+at\s+\S+/m.test(msg) &&
			!msg.startsWith('{')
		) {
			return msg
		}
	}
	return fallback
}

const CJK_CHAR_RE = /[㐀-䶿一-鿿豈-﫿]/u

/** 按句修改失败时给卡片用的中文说明（content 仍向模型回传精确编号）。 */
function lineEditErrorCardMessage(message: string): string {
	if (message.includes('只能修改一次')) {
		return '同一句在单次请求中只能修改一次，请合并后重试。'
	}
	if (message.includes('格式无效')) {
		return '句子编号格式无效，请按剧本中标注的 4 位编号填写。'
	}
	return '场景里没有这个句子编号，可能刚才已经删掉或改过。'
}

function errorResult<TDetails extends { ok: false; errorMessage?: string }>(
	message: string,
	details: TDetails,
): AgentToolResult<TDetails> {
	return {
		isError: true,
		content: [{ type: 'text', text: message }],
		details,
	}
}

function errorCard(
	title: string,
	summary: string,
	fields?: UiCardField[],
): UiCard {
	return {
		kind: 'tool_result',
		status: 'error',
		title: sanitizeCardText(title),
		summary: sanitizeCardText(summary),
		...(fields && fields.length > 0
			? {
					fields: fields.map((f) => ({
						label: sanitizeCardText(f.label),
						value: sanitizeCardText(f.value),
					})),
				}
			: {}),
	}
}

// 通用改稿会自动寻找别场的句子、合并空场、替换舞台指令。选段不走这些分支。
function replaceSelectedLines(
	scope: Extract<TurnAuthority, { authority: 'selected_lines' }>,
	params: {
		chapterId: string
		sceneId: string
		mode: string
		script?: string
		edits?: EditSceneOperation[]
	},
	revision: number | undefined,
	scene: ReadChapterScriptsScene | undefined,
) {
	if (scope.revision !== revision)
		throw new Error('选段所在章节已经改动，请重新选句。')
	if (
		params.chapterId !== scope.chapterId ||
		params.sceneId !== scope.sceneId ||
		params.mode !== 'replace_lines' ||
		params.script !== undefined ||
		!params.edits?.length ||
		!scene ||
		scene.parsed.length !== 1
	)
		throw new Error('这次只能按句修改选段，不能改别处或整场替换。')
	const raw = scene.source.split(/(\r\n?|\n)/)
	const allowed = new Set(scope.lineIds)
	const lines = scene.parsed[0].lines
	for (const edit of params.edits) {
		const id = edit.lineId.trim().replace(/^#/, '').toLowerCase()
		const line = lines.find((l) => l.type === 'text' && l.id === id)
		if (
			!allowed.delete(id) ||
			line?.type !== 'text' ||
			edit.insertBefore ||
			edit.insertAfter ||
			edit.remove ||
			!edit.newLine?.trim() ||
			/[\r\n]/.test(edit.newLine)
		)
			throw new Error('只能替换选中的句子，每句写一行，不能插入或删除。')
		const text = edit.newLine
			.trim()
			.replace(/\s+#([0-9a-f]{4})$/, (suffix, mark) =>
				mark === id ? '' : suffix,
			)
		if (/\s+#[0-9a-f]{4}$/.test(text))
			throw new Error('不能更换选中句子的编号。')
		raw[(line.line - 1) * 2] = `${text} #${id}`
	}
	return raw.join('')
}

export function createScriptTools(ctx: ScriptToolsContext) {
	const resolveDisplayText = createDisplayTextResolver(ctx.project, ctx.workId)
	const scriptReadChapterParams = obj({
		chapterId: str({ minLength: 1 }),
		sceneId: opt(str({ minLength: 1 })),
		offset: opt(int({ minimum: 0 })),
		limit: opt(int({ minimum: 1 })),
	})

	const scriptReadChapterTool = defineCrewTool<
		typeof scriptReadChapterParams,
		ScriptReadChapterDetails
	>({
		name: 'script_read_chapter',
		label: '读取章节剧本',
		description:
			'读取章节的 NVS 剧本，默认返回全章；可用 sceneId 只读一场。超长章节按返回的下一页 offset 续读。',
		parameters: scriptReadChapterParams,
		executionMode: 'parallel',
		replay: 'safe',
		async execute(_toolCallId, params) {
			const offset = normalizeOffset(params.offset)

			try {
				const chapterRecord = ctx.project.store.getChapter(
					ctx.workId,
					params.chapterId,
				)
				const volumeId = chapterRecord?.volumeId ?? ctx.volumeId
				const loaded = await readChapterScripts(ctx.project, {
					volumeId,
					workId: ctx.workId,
					chapterId: params.chapterId,
				})
				const revision = loaded.chapterRecord?.revision ?? 1
				const allScenes: ScriptReadSceneSummary[] = loaded.scenes.map((s) => {
					const firstParsed = s.parsed[0]
					const warningCount = s.diagnostics.filter((d) =>
						d.code.startsWith('W_'),
					).length
					return {
						sceneId: s.sceneId,
						...(firstParsed?.title ? { title: firstParsed.title } : {}),
						...(firstParsed?.source
							? {
									sourceRange: {
										from: firstParsed.source.from,
										to: firstParsed.source.to,
									},
								}
							: {}),
						lineCount: s.source.split(/\r?\n/).filter((l) => l.length > 0)
							.length,
						source: s.source,
						warningCount,
					}
				})

				let selected: ScriptReadSceneSummary[]
				let hasMore = false
				let nextOffset: number | undefined

				if (params.sceneId !== undefined) {
					const found = allScenes.find((s) => s.sceneId === params.sceneId)
					if (!found) {
						const msg = `章节「${params.chapterId}」中不存在场景「${params.sceneId}」。`
						return errorResult(msg, {
							ok: false,
							chapterId: params.chapterId,
							errorMessage:
								'该章节中不存在指定的场景，请先读取剧本确认场景列表。',
						})
					}
					selected = [found]
				} else {
					selected = takePage(
						allScenes.slice(offset, params.limit && offset + params.limit),
						(s) => s.source.length,
					)
					hasMore = offset + selected.length < allScenes.length
					nextOffset = hasMore ? offset + selected.length : undefined
				}

				const header = `章节：${loaded.chapter.title}（${params.chapterId}）| 版本 v${revision} | 共 ${allScenes.length} 个场景，本次返回 ${selected.length} 个${hasMore ? `｜下一页 offset=${nextOffset}` : ''}`
				const body =
					selected.length === 0
						? '（本章节暂无场景脚本）'
						: selected
								.map(
									(s) =>
										`--- 场景 ${s.sceneId}${s.title ? `：${s.title}` : ''} ---\n${s.source.trimEnd()}`,
								)
								.join('\n\n')

				return {
					content: [{ type: 'text', text: `${header}\n\n${body}` }],
					details: {
						ok: true,
						chapterId: params.chapterId,
						title: loaded.chapter.title,
						revision,
						sceneCount: allScenes.length,
						returnedCount: selected.length,
						hasMore,
						...(nextOffset !== undefined ? { nextOffset } : {}),
						scenes: selected,
					},
				}
			} catch (error) {
				const msg = translateScriptError(error, '读取本章剧本失败。')
				return errorResult(msg, {
					ok: false,
					chapterId: params.chapterId,
					errorMessage: resolveDisplayText(msg),
				})
			}
		},
		present(args, result, context) {
			if (context.status === 'running' && !result) {
				return {
					kind: 'tool_result',
					status: 'running',
					title: '读取章节剧本',
					summary: sanitizeCardText(
						`正在读取${chapterDisplayLabel(ctx.project, ctx.workId, args.chapterId)}的场景脚本…`,
					),
				}
			}
			const details = result?.details
			if (context.status === 'error' || result?.isError || !details?.ok) {
				return errorCard(
					'读取章节剧本失败',
					details?.errorMessage ??
						`无法读取${chapterDisplayLabel(ctx.project, ctx.workId, args.chapterId)}的剧本。`,
				)
			}
			return {
				kind: 'tool_result',
				status: 'success',
				title: '读取章节剧本',
				summary: sanitizeCardText(
					`已读取「${details.title ?? '本章'}」（v${details.revision ?? 1}）共 ${details.returnedCount ?? 0} 个场景。`,
				),
				fields: [
					{
						label: '章节',
						value: sanitizeCardText(details.title ?? '本章'),
					},
					{ label: '剧本版本', value: `v${details.revision ?? 1}` },
					{
						label: '场景数量',
						value: `${details.returnedCount ?? 0} / ${details.sceneCount ?? 0} 场`,
					},
				],
				badges: details.hasMore ? ['仍有后续场景'] : ['读取完成'],
			}
		},
	})

	const scriptReadContextParams = obj({
		chapterId: str({ minLength: 1 }),
		prevTailLines: opt(int({ minimum: 1, maximum: MAX_CONTEXT_LINES })),
		nextHeadLines: opt(int({ minimum: 1, maximum: MAX_CONTEXT_LINES })),
	})

	const scriptReadContextTool = defineCrewTool<
		typeof scriptReadContextParams,
		ScriptReadContextDetails
	>({
		name: 'script_read_context',
		label: '读取相邻章节衔接上下文',
		description:
			'读取上一章结尾与下一章开头的剧本片段，用于核对跨章节连贯性与承接过渡，避免加载全书。',
		parameters: scriptReadContextParams,
		executionMode: 'parallel',
		replay: 'safe',
		async execute(_toolCallId, params) {
			const prevTailLines = clampInt(
				params.prevTailLines,
				DEFAULT_PREV_TAIL_LINES,
				MAX_CONTEXT_LINES,
			)
			const nextHeadLines = clampInt(
				params.nextHeadLines,
				DEFAULT_NEXT_HEAD_LINES,
				MAX_CONTEXT_LINES,
			)

			try {
				const ordered = ctx.project.store.listChapters(ctx.workId)
				const currentIndex = ordered.findIndex(
					(ch) => ch.chapterId === params.chapterId,
				)
				if (currentIndex === -1) {
					const msg = `找不到章节「${params.chapterId}」，请确认章节编号是否正确。`
					return errorResult(msg, {
						ok: false,
						chapterId: params.chapterId,
						errorMessage: '找不到指定章节，请确认后重试。',
					})
				}
				const current = ordered[currentIndex]

				let previousChapter: ChapterNeighborSnippet | undefined
				if (currentIndex > 0) {
					const prev = ordered[currentIndex - 1]
					try {
						const prevScripts = await readChapterScripts(ctx.project, {
							volumeId: prev.volumeId,
							workId: ctx.workId,
							chapterId: prev.chapterId,
						})
						const flatLines = prevScripts.scenes.flatMap((s) =>
							s.source
								.replace(/\r\n/g, '\n')
								.split('\n')
								.filter((line) => line.length > 0),
						)
						previousChapter = {
							chapterId: prev.chapterId,
							title: prev.title,
							seq: prev.seq,
							hasScript: flatLines.length > 0,
							lines: flatLines.slice(-prevTailLines),
						}
					} catch (error) {
						if (
							error instanceof DomainScriptError &&
							(error.code === 'chapter_not_found' ||
								error.code === 'scene_not_found')
						) {
							previousChapter = {
								chapterId: prev.chapterId,
								title: prev.title,
								seq: prev.seq,
								hasScript: false,
								lines: [],
							}
						} else {
							throw error
						}
					}
				}

				let nextChapter: ChapterNeighborSnippet | undefined
				if (currentIndex + 1 < ordered.length) {
					const next = ordered[currentIndex + 1]
					try {
						const nextScripts = await readChapterScripts(ctx.project, {
							volumeId: next.volumeId,
							workId: ctx.workId,
							chapterId: next.chapterId,
						})
						const flatLines = nextScripts.scenes.flatMap((s) =>
							s.source
								.replace(/\r\n/g, '\n')
								.split('\n')
								.filter((line) => line.length > 0),
						)
						nextChapter = {
							chapterId: next.chapterId,
							title: next.title,
							seq: next.seq,
							hasScript: flatLines.length > 0,
							lines: flatLines.slice(0, nextHeadLines),
						}
					} catch (error) {
						if (
							error instanceof DomainScriptError &&
							(error.code === 'chapter_not_found' ||
								error.code === 'scene_not_found')
						) {
							nextChapter = {
								chapterId: next.chapterId,
								title: next.title,
								seq: next.seq,
								hasScript: false,
								lines: [],
							}
						} else {
							throw error
						}
					}
				}

				const blocks: string[] = [
					`当前章节：${current.title}（${current.chapterId}，第 ${current.seq} 章，v${current.revision}）`,
				]
				if (previousChapter) {
					blocks.push(
						previousChapter.hasScript
							? `【上一章结尾】${previousChapter.title}（${previousChapter.chapterId}）最后 ${previousChapter.lines.length} 行：\n${previousChapter.lines.join('\n')}`
							: `【上一章】${previousChapter.title}（${previousChapter.chapterId}）：暂无已写入剧本`,
					)
				} else {
					blocks.push('【上一章】当前已是全书第一章')
				}
				if (nextChapter) {
					blocks.push(
						nextChapter.hasScript
							? `【下一章开头】${nextChapter.title}（${nextChapter.chapterId}）前 ${nextChapter.lines.length} 行：\n${nextChapter.lines.join('\n')}`
							: `【下一章】${nextChapter.title}（${nextChapter.chapterId}）：暂无已写入剧本`,
					)
				} else {
					blocks.push('【下一章】当前已是全书最后一章')
				}

				return {
					content: [{ type: 'text', text: blocks.join('\n\n') }],
					details: {
						ok: true,
						chapterId: current.chapterId,
						title: current.title,
						seq: current.seq,
						revision: current.revision,
						...(previousChapter ? { previousChapter } : {}),
						...(nextChapter ? { nextChapter } : {}),
					},
				}
			} catch (error) {
				const msg = translateScriptError(error, '读取本章前后章节上下文失败。')
				return errorResult(msg, {
					ok: false,
					chapterId: params.chapterId,
					errorMessage: resolveDisplayText(msg),
				})
			}
		},
		present(args, result, context) {
			if (context.status === 'running' && !result) {
				return {
					kind: 'tool_result',
					status: 'running',
					title: '读取前后章节上下文',
					summary: sanitizeCardText(
						`正在加载${chapterDisplayLabel(ctx.project, ctx.workId, args.chapterId)}前后章节的衔接片段…`,
					),
				}
			}
			const details = result?.details
			if (context.status === 'error' || result?.isError || !details?.ok) {
				return errorCard(
					'读取衔接上下文失败',
					details?.errorMessage ??
						`无法获取${chapterDisplayLabel(ctx.project, ctx.workId, args.chapterId)}的前后上下文。`,
				)
			}
			const prevDesc = details.previousChapter
				? details.previousChapter.hasScript
					? `${details.previousChapter.title}（末尾 ${details.previousChapter.lines.length} 行）`
					: `${details.previousChapter.title}（暂无剧本）`
				: '无（首章）'
			const nextDesc = details.nextChapter
				? details.nextChapter.hasScript
					? `${details.nextChapter.title}（开头 ${details.nextChapter.lines.length} 行）`
					: `${details.nextChapter.title}（暂无剧本）`
				: '无（末章）'
			return {
				kind: 'tool_result',
				status: 'success',
				title: '读取衔接上下文',
				summary: sanitizeCardText(
					`已获取「${details.title ?? '本章'}」的前后章节衔接上下文。`,
				),
				fields: [
					{ label: '上一章', value: sanitizeCardText(prevDesc) },
					{ label: '下一章', value: sanitizeCardText(nextDesc) },
				],
			}
		},
	})

	const editOperationSchema = obj({
		lineId: str({ minLength: 1 }),
		...lineEditFields,
	})

	const editSceneParams = obj({
		chapterId: str({ minLength: 1 }),
		sceneId: str({ minLength: 1 }),
		mode: oneOf(['replace_lines', 'replace_scene', 'remove_scene']),
		edits: opt(arr(editOperationSchema)),
		// 不叫 source：剧本里那一行也叫 source，模型会只填段落范围。
		script: opt(
			str({
				minLength: 1,
				description:
					'replace_scene 时必填：这一场的完整剧本，从 scene 行、source 行一直到最后一句。',
			}),
		),
		summary: opt(str()),
	})

	const editSceneTool = defineCrewTool<
		typeof editSceneParams,
		EditSceneDetails
	>({
		name: 'edit_scene',
		label: '编辑剧本场景',
		description:
			'改章节的 .nvs 剧本：replace_lines 按句改（保留 #xxxx 句号），replace_scene 整场换掉，remove_scene 整场删掉（如重复的场次，不用填内容）。要加一场，就在 replace_scene 里把新的一场（带 scene 和 source）写在相邻那场后面。自动校验语法并记录改动前后。',
		parameters: editSceneParams,
		executionMode: 'sequential',
		replay: 'never',
		async execute(_toolCallId, params, signal) {
			if (ctx.role !== 'writer' && ctx.role !== 'producer') {
				const msg = '剧本正文仅编剧和制片可以修改。'
				return errorResult(msg, {
					ok: false,
					chapterId: params.chapterId,
					sceneId: params.sceneId,
					errorMessage: msg,
				})
			}

			try {
				const chapterRecord = ctx.project.store.getChapter(
					ctx.workId,
					params.chapterId,
				)
				const volumeId = chapterRecord?.volumeId ?? ctx.volumeId
				const ref = {
					volumeId,
					workId: ctx.workId,
					chapterId: params.chapterId,
				}

				let nextSource: string
				const scope = ctx.manualTurn?.current
				const selection =
					scope?.authority === 'selected_lines' ? scope : undefined
				if (selection && params.chapterId !== selection.chapterId)
					throw new Error('这次只能修改选段所在的章节。')
				const current = await readChapterScripts(ctx.project, ref)
				let chapterScene = current.scenes.find(
					(s) => s.sceneId === params.sceneId,
				)
				// 删空的场并进了相邻的场时，写的是相邻那一场。
				let into: EditableScene | undefined
				if (!selection && params.mode === 'replace_scene' && params.script) {
					// 句子编号在一章里是唯一的：从别的场照抄来的句子不再写一遍。
					const taken = new Map(
						current.scenes
							.filter((s) => s.sceneId !== params.sceneId)
							.flatMap((s) => [...lineIds(s.source)]),
					)
					const script = params.script
						.split('\n')
						.flatMap((line) => {
							const [id] = [...lineIds(line).keys()]
							const other = id && taken.get(id)
							if (!other) return [line]
							const text = line.replace(/\s+#[0-9a-f]{4}\s*$/, '')
							return other.startsWith(text) ? [] : [text]
						})
						.join('\n')
					params = hasText(script)
						? { ...params, script }
						: { ...params, mode: 'remove_scene' }
				}
				if (!selection && params.mode === 'remove_scene')
					params = {
						...params,
						edits: [...lineIds(chapterScene?.source ?? '').keys()].map(
							(lineId) => ({ lineId, remove: true }),
						),
					}
				if (selection) {
					nextSource = replaceSelectedLines(
						selection,
						params,
						chapterRecord?.revision,
						chapterScene,
					)
				} else if (params.mode !== 'replace_scene') {
					if (!params.edits || params.edits.length === 0) {
						const msg =
							params.mode === 'remove_scene'
								? `本章没有场景「${params.sceneId}」，请先读取最新剧本。`
								: '按句修改模式必须提供至少一条修改指令。'
						return errorResult(msg, {
							ok: false,
							chapterId: params.chapterId,
							sceneId: params.sceneId,
							errorMessage: msg,
						})
					}
					const applied = editChapterLines(
						current.scenes.map(({ sceneId, source }) => ({ sceneId, source })),
						current.chapter.paragraphIds,
						params.sceneId,
						params.edits,
					)
					if (!applied.ok) {
						return errorResult(applied.message, {
							ok: false,
							chapterId: params.chapterId,
							sceneId: params.sceneId,
							errorMessage: lineEditErrorCardMessage(applied.message),
						})
					}
					nextSource = applied.scene.source
					if (applied.scene.removed) into = applied.scene
					const edited = applied.scene.removed?.[0] ?? applied.scene.sceneId
					params = { ...params, sceneId: edited }
					chapterScene = current.scenes.find((s) => s.sceneId === edited)
				} else {
					if (!params.script?.trim()) {
						const msg = '整场替换模式必须提供完整的剧本内容。'
						return errorResult(msg, {
							ok: false,
							chapterId: params.chapterId,
							sceneId: params.sceneId,
							errorMessage: msg,
						})
					}
					nextSource = params.script.endsWith('\n')
						? params.script
						: `${params.script}\n`
					// 标题或出处漏写、写错就沿用这一场原来的，不为它退稿。
					const ids = current.chapter.paragraphIds
					const kept = chapterScene?.parsed[0]?.source
					if (chapterScene && kept) {
						if (!/^scene\s/m.test(nextSource))
							nextSource = `scene ${chapterScene.parsed[0].title}\n${nextSource}`
						if (!/^source\s/m.test(nextSource))
							nextSource = nextSource.replace(
								/^scene\s.*$/m,
								(title) => `${title}\nsource ${kept.from}-${kept.to}\n`,
							)
					}
					const next = parseScript(nextSource).scenes[0]?.source
					if (
						next &&
						kept &&
						(!ids.includes(next.from) ||
							ids.indexOf(next.to) < ids.indexOf(next.from))
					)
						nextSource = nextSource.replace(
							/^source[ \t].*$/m,
							`source ${kept.from}-${kept.to}`,
						)
				}

				const workDoc = await ctx.project.readOptional(
					projectFiles.work(volumeId, ctx.workId),
				)
				const customMarks = workDoc?.settings.customMarks
					? Object.keys(workDoc.settings.customMarks)
					: undefined

				const validation = validateSceneScript(nextSource, { customMarks })
				if (!validation.ok) {
					const diagItems: EditSceneDiagnosticItem[] = validation.errors.map(
						(d) => ({
							line: d.line,
							col: d.col,
							message: d.message,
							hint: d.hint,
						}),
					)
					const readableErrors = diagItems
						.slice(0, 5)
						.map((d) => formatDiagnosticChinese(d))
						.join('；')
					const msg = `剧本语法校验未通过，未写入文件：${readableErrors}`
					return errorResult(msg, {
						ok: false,
						chapterId: params.chapterId,
						sceneId: params.sceneId,
						diagnostics: diagItems,
						errorMessage: msg,
					})
				}

				if (selection && chapterScene) {
					const before = chapterScene.parsed[0].lines
					const after = validation.scenes[0].lines
					if (
						validation.scenes.length !== 1 ||
						before.length !== after.length ||
						before.some((line, index) => {
							if (
								line.type !== 'text' ||
								!line.id ||
								!selection.lineIds.includes(line.id)
							)
								return false
							const updated = after[index]
							return (
								updated.type !== 'text' ||
								updated.id !== line.id ||
								updated.kind !== line.kind ||
								updated.speaker !== line.speaker ||
								updated.alias !== line.alias ||
								updated.voiceSource?.source !== line.voiceSource?.source ||
								updated.voiceSource?.fallback !== line.voiceSource?.fallback ||
								updated.click !== line.click ||
								!updated.content.some(
									(part) => part.type === 'text' && part.text.trim(),
								)
							)
						})
					)
						throw new Error(
							'只能修改选段正文，不能改变说话人、行类型或演出指令。',
						)
				}

				if (!into && nextSource === chapterScene?.source) {
					const msg = '这几句现稿本来就是这样，没有改动。'
					return errorResult(msg, {
						ok: false,
						chapterId: params.chapterId,
						sceneId: params.sceneId,
						errorMessage: msg,
					})
				}

				// 编剧先写、导演后补图；制片改的是成稿，引用没画的图会直接露馅。
				if (ctx.role === 'producer') {
					const before = new Set(
						current.scenes.flatMap((s) => assetRefs(s.source)),
					)
					const { registry } = await resolveInheritedAssetRegistry(
						ctx.project,
						{ level: 'work', volumeId, workId: ctx.workId },
					)
					const drawn = new Set(
						registry.entries.flatMap((e) =>
							e.status === 'pending' ? [] : e.id,
						),
					)
					const missing = [
						...new Set(
							assetRefs(nextSource).filter(
								(id) => !before.has(id) && !drawn.has(id),
							),
						),
					]
					if (missing.length > 0) {
						const names = missing
							.map((id) => workAssetLabel(ctx.project, ctx.workId, id))
							.join('、')
						return errorResult(
							`没有改动：${names}（${missing.join('、')}）还没有可用的图。只缺一两张就先 art_paint 画好并采用，再写进剧本；整章的表情、背景或造型都要调，就用 workflow_dispatch 的 restage_chapter 交给导演。`,
							{
								ok: false,
								chapterId: params.chapterId,
								sceneId: params.sceneId,
								errorMessage: `${names}还没有可用的图，这处没有改。`,
							},
						)
					}
				}

				// 一个场次只放一场：一次写了几场时，多出来的作为新场次接在后面。
				const written = nextSource
				const extra =
					params.mode === 'replace_scene'
						? nextSource.split(/^(?=scene\s)/m).filter((s) => s.trim())
						: []
				if (extra.length) nextSource = extra.shift() ?? nextSource
				let proposalId: string | undefined
				let change: ReturnType<typeof scriptChange> | undefined
				let sceneLabel = '对应场景'
				let conflictRoles = ''
				let summaryText = ''
				const saveResult = await saveSceneScript(ctx.project, {
					ref,
					sceneId: into?.sceneId ?? params.sceneId,
					source: nextSource,
					removed: into?.removed,
					actor: ctx.role,
					expectedRevision: chapterRecord?.revision,
					customMarks,
					assignLineIds: !selection,
					signal,
					onRecord(saved, sceneIndex) {
						if (scope !== ctx.manualTurn?.current)
							throw new Error('委托范围已经改变，请按新范围重新提交。')
						if (selection)
							advanceSelection(ctx.project, selection, saved.revision)
						if (sceneIndex >= 0) sceneLabel = `场景 ${sceneIndex + 1}`
						const hasConflict =
							saved.downstreamConflict.requiresProducerDecision
						conflictRoles = saved.downstreamConflict.activeSessions
							.map((s) => ROLE_LABELS[s.role] ?? s.role)
							.join('、')
						summaryText =
							params.summary !== undefined
								? resolveDisplayText(sanitizeCardText(params.summary))
								: `已保存${sceneLabel}的剧本修改（章节版本升至 v${saved.revision}）${hasConflict ? `；注意：下游「${conflictRoles}」正在运行中，请通知制片人协调衔接` : ''}。`

						const sceneTitle = /^scene[ \t]+(.+)$/m
							.exec(into ? (chapterScene?.source ?? '') : nextSource)?.[1]
							.trim()
						change = scriptChange(
							into
								? (chapterScene?.source ?? '')
								: (saved.previousSource ?? ''),
							into ? '' : written,
							scriptLabeler(ctx.project, ctx.workId),
						)
						proposalId = recordExecutedAction(ctx.project, {
							workId: ctx.workId,
							sessionId: ctx.sessionId,
							actionKind: `edit_scene:${params.mode}`,
							targetKind: 'chapter',
							targetId: params.chapterId,
							targetRevision: saved.revision,
							title: `改稿 · ${[
								chapterRecord?.title ??
									chapterDisplayLabel(
										ctx.project,
										ctx.workId,
										params.chapterId,
									),
								sceneTitle ?? sceneLabel,
							].join(' · ')}`,
							summary: summaryText,
							change,
						}).proposal.proposalId
					},
				})
				if (!proposalId) throw new Error('剧本改动未写入会话。')
				if (selection) selection.revision = saveResult.revision
				let after = into?.sceneId ?? params.sceneId
				let revision = saveResult.revision
				for (const source of extra) {
					const sceneId = randomBytes(4).toString('hex')
					const added = await saveSceneScript(ctx.project, {
						ref,
						sceneId,
						after,
						source,
						actor: ctx.role,
						customMarks,
						assignLineIds: true,
						signal,
					})
					after = sceneId
					revision = added.revision
				}
				const warningMessages = saveResult.warnings.map((w) =>
					formatDiagnosticChinese(w),
				)
				const hasConflict =
					saveResult.downstreamConflict.requiresProducerDecision

				const textParts = [
					summaryText,
					// 说改了什么以这里为准，不以自己的打算为准。
					...(into
						? ['这一场的句子删完了，场次已并进相邻的场，不用补写。']
						: []),
					`实际改动（向创作者说明时以此为准）：\n原：${change?.before || '（无）'}\n现：${change?.after || '（无）'}`,
				]
				if (warningMessages.length > 0) {
					textParts.push(`格式提醒：${warningMessages.join('；')}`)
				}
				if (hasConflict) {
					textParts.push(
						`下游冲突提示：当前有 ${saveResult.downstreamConflict.activeSessions.length} 个下游会话正在处理本章（${conflictRoles}），请及时通知制片人决策是否重新调度。`,
					)
				}

				return {
					content: [{ type: 'text', text: textParts.join('\n') }],
					details: {
						ok: true,
						chapterId: params.chapterId,
						sceneId: params.sceneId,
						...(chapterRecord?.title
							? { chapterTitle: chapterRecord.title }
							: {}),
						sceneLabel,
						revision,
						...(warningMessages.length > 0 ? { warningMessages } : {}),
						downstreamConflict: {
							...saveResult.downstreamConflict,
							hasConflict,
						},
						proposalId,
						summaryText,
					},
				}
			} catch (error) {
				const msg = translateScriptError(
					error,
					'保存场景剧本失败，请检查内容后重试。',
				)
				return errorResult(msg, {
					ok: false,
					chapterId: params.chapterId,
					sceneId: params.sceneId,
					errorMessage: resolveDisplayText(msg),
				})
			}
		},
		present(args, result, context) {
			if (context.status === 'running' && !result) {
				return {
					kind: 'proposal',
					status: 'running',
					title: '编辑剧本场景',
					summary: sanitizeCardText(
						`正在校验并保存${chapterDisplayLabel(ctx.project, ctx.workId, args.chapterId)}中场景的修改…`,
					),
				}
			}
			const details = result?.details
			if (context.status === 'error' || result?.isError || !details?.ok) {
				const diagFields: UiCardField[] | undefined = details?.diagnostics
					?.slice(0, 3)
					.map((d, idx) => ({
						label: `语法问题 ${idx + 1}`,
						value: sanitizeCardText(formatDiagnosticChinese(d)),
					}))
				return errorCard(
					'剧本场景修改失败',
					details?.errorMessage ??
						`无法保存${chapterDisplayLabel(ctx.project, ctx.workId, args.chapterId)}中场景的修改。`,
					diagFields,
				)
			}

			const hasConflict = Boolean(details.downstreamConflict?.hasConflict)
			const conflictRoles =
				details.downstreamConflict?.activeSessions
					.map((s) => ROLE_LABELS[s.role] ?? s.role)
					.join('、') ?? ''
			const fields: UiCardField[] = [
				{
					label: '章节',
					value: sanitizeCardText(details.chapterTitle ?? '本章'),
				},
				{
					label: '场景',
					value: sanitizeCardText(details.sceneLabel ?? '对应场景'),
				},
				{ label: '最新版本', value: `v${details.revision ?? 1}` },
			]
			if (hasConflict) {
				fields.push({
					label: '下游冲突提示',
					value: sanitizeCardText(
						`下游（${conflictRoles}）任务正在运行，建议通知制片人协调`,
					),
				})
			}
			if (details.warningMessages && details.warningMessages.length > 0) {
				fields.push({
					label: '长度提醒',
					value: sanitizeCardText(
						details.warningMessages.slice(0, 2).join('；'),
					),
				})
			}

			return {
				cardId: details.proposalId,
				kind: 'proposal',
				status: hasConflict ? 'warning' : 'success',
				title: '已保存剧本场景修改',
				summary: sanitizeCardText(
					details.summaryText ?? '剧本场景修改已保存。',
				),
				fields,
				...(hasConflict ? { badges: ['存在下游进行中任务'] } : {}),
			}
		},
	})

	return [scriptReadChapterTool, scriptReadContextTool, editSceneTool]
}
