import type { AgentToolResult } from '@earendil-works/pi-agent-core'
import { arr, bool, int, obj, oneOf, opt, str } from '@earendil-works/pi-schema'
import { projectFiles } from '@novelive/format/model'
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
} from '../../domain/assets'
import {
	type CrewRole,
	type DomainProject,
	DomainProjectError,
	isFsError,
} from '../../domain/project'
import {
	DomainScriptError,
	type DownstreamConflict,
	readChapterScripts,
	readSceneScript,
	saveSceneScript,
	scriptChange,
	validateSceneScript,
} from '../../domain/script'

export interface ScriptToolsContext {
	project: DomainProject
	workId: string
	volumeId: string
	sessionId: string
	role: CrewRole
}

export interface EditSceneOperation {
	lineId: string
	newLine?: string
	insertAfter?: string[]
	remove?: boolean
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

const MAX_SCENE_LIMIT = 10
const DEFAULT_SCENE_LIMIT = 5
const MAX_CONTEXT_LINES = 80
const DEFAULT_PREV_TAIL_LINES = 20
const DEFAULT_NEXT_HEAD_LINES = 15
const LINE_ID_SUFFIX_RE = /\s+#([0-9a-f]{4})$/
const NORMALIZED_LINE_ID_RE = /^[0-9a-f]{4}$/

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
	return '未在场景中找到对应的句子编号，请先读取最新剧本确认。'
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

function applyTargetedLineEdits(
	existingSource: string,
	edits: readonly EditSceneOperation[],
	sceneId: string,
): { ok: true; source: string } | { ok: false; message: string } {
	const rawLines = existingSource.replace(/\r\n/g, '\n').split('\n')
	if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
		rawLines.pop()
	}

	const indexByLineId = new Map<string, number>()
	for (let i = 0; i < rawLines.length; i += 1) {
		const match = LINE_ID_SUFFIX_RE.exec(rawLines[i])
		if (match?.[1]) {
			indexByLineId.set(match[1], i)
		}
	}

	const opsByIndex = new Map<number, EditSceneOperation>()
	for (const op of edits) {
		const normalizedId = op.lineId.trim().replace(/^#/, '').toLowerCase()
		if (!NORMALIZED_LINE_ID_RE.test(normalizedId)) {
			return {
				ok: false,
				message: `句子编号「${op.lineId}」格式无效，应为 4 位十六进制编号（例如 a1b2）。`,
			}
		}
		const lineIndex = indexByLineId.get(normalizedId)
		if (lineIndex === undefined) {
			return {
				ok: false,
				message: `在场景「${sceneId}」中找不到句子编号「#${normalizedId}」，请先读取最新剧本确认编号。`,
			}
		}
		if (opsByIndex.has(lineIndex)) {
			return {
				ok: false,
				message: `同一句「#${normalizedId}」在单次请求中只能修改一次，请合并操作后重试。`,
			}
		}
		opsByIndex.set(lineIndex, { ...op, lineId: normalizedId })
	}

	const nextLines: string[] = []
	for (let i = 0; i < rawLines.length; i += 1) {
		const op = opsByIndex.get(i)
		if (!op) {
			nextLines.push(rawLines[i])
			continue
		}

		if (op.remove) {
			// Skip original line when removing
		} else if (op.newLine !== undefined) {
			const trimmed = op.newLine.replace(/\r?\n/g, ' ').trimEnd()
			const existingSuffix = LINE_ID_SUFFIX_RE.exec(trimmed)
			if (existingSuffix) {
				const base = trimmed.slice(0, existingSuffix.index).trimEnd()
				nextLines.push(`${base} #${op.lineId}`)
			} else {
				nextLines.push(`${trimmed} #${op.lineId}`)
			}
		} else {
			nextLines.push(rawLines[i])
		}

		if (op.insertAfter && op.insertAfter.length > 0) {
			for (const inserted of op.insertAfter) {
				nextLines.push(inserted.replace(/\r?\n/g, ' ').trimEnd())
			}
		}
	}

	return {
		ok: true,
		source: `${nextLines.join('\n')}\n`,
	}
}

export function createScriptTools(ctx: ScriptToolsContext) {
	const resolveDisplayText = createDisplayTextResolver(ctx.project, ctx.workId)
	const scriptReadChapterParams = obj({
		chapterId: str({ minLength: 1 }),
		sceneId: opt(str({ minLength: 1 })),
		offset: opt(int({ minimum: 0 })),
		limit: opt(int({ minimum: 1, maximum: MAX_SCENE_LIMIT })),
	})

	const scriptReadChapterTool = defineCrewTool<
		typeof scriptReadChapterParams,
		ScriptReadChapterDetails
	>({
		name: 'script_read_chapter',
		label: '读取章节剧本',
		description:
			'读取指定章节的 NVS 场景脚本（支持按场景编号筛选或分页读取，单次最多返回 10 个场景）。',
		parameters: scriptReadChapterParams,
		executionMode: 'parallel',
		replay: 'safe',
		async execute(_toolCallId, params) {
			const limit = clampInt(params.limit, DEFAULT_SCENE_LIMIT, MAX_SCENE_LIMIT)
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
					selected = allScenes.slice(offset, offset + limit)
					hasMore = offset + selected.length < allScenes.length
					nextOffset = hasMore ? offset + selected.length : undefined
				}

				const header = `章节：${loaded.chapter.title}（${params.chapterId}）| 版本 v${revision} | 共 ${allScenes.length} 个场景，本次返回 ${selected.length} 个`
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
		newLine: opt(str()),
		insertAfter: opt(arr(str())),
		remove: opt(bool()),
	})

	const editSceneParams = obj({
		chapterId: str({ minLength: 1 }),
		sceneId: str({ minLength: 1 }),
		expectedRevision: opt(int({ minimum: 0 })),
		mode: oneOf(['replace_lines', 'replace_scene']),
		edits: opt(arr(editOperationSchema)),
		source: opt(str({ minLength: 1 })),
		summary: opt(str()),
	})

	const editSceneTool = defineCrewTool<
		typeof editSceneParams,
		EditSceneDetails
	>({
		name: 'edit_scene',
		label: '编辑剧本场景',
		description:
			'精确按句（保留 #xxxx 稳定句号）或整场替换修改章节的 .nvs 剧本（严格仅编剧 writer 可用，自动校验语法、递增版本号、检测下游冲突并记录改动前后）。',
		parameters: editSceneParams,
		executionMode: 'sequential',
		replay: 'never',
		async execute(_toolCallId, params, signal) {
			if (ctx.role !== 'writer') {
				const msg =
					'剧本正文仅允许编剧（writer）修改，当前角色无权编辑场景脚本。'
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

				if (
					params.expectedRevision !== undefined &&
					chapterRecord !== undefined &&
					chapterRecord.revision !== params.expectedRevision
				) {
					const msg = `章节版本已变更（期望 v${params.expectedRevision}，当前 v${chapterRecord.revision}），请先重新读取最新剧本后再提交修改。`
					return errorResult(msg, {
						ok: false,
						chapterId: params.chapterId,
						sceneId: params.sceneId,
						errorMessage: msg,
					})
				}

				let nextSource: string
				if (params.mode === 'replace_lines') {
					if (!params.edits || params.edits.length === 0) {
						const msg = '按句修改模式必须提供至少一条修改指令。'
						return errorResult(msg, {
							ok: false,
							chapterId: params.chapterId,
							sceneId: params.sceneId,
							errorMessage: msg,
						})
					}
					const existing = await readSceneScript(
						ctx.project,
						ref,
						params.sceneId,
					)
					const applied = applyTargetedLineEdits(
						existing.source,
						params.edits,
						params.sceneId,
					)
					if (!applied.ok) {
						return errorResult(applied.message, {
							ok: false,
							chapterId: params.chapterId,
							sceneId: params.sceneId,
							errorMessage: lineEditErrorCardMessage(applied.message),
						})
					}
					nextSource = applied.source
				} else {
					if (!params.source || params.source.trim().length === 0) {
						const msg = '整场替换模式必须提供完整的剧本内容。'
						return errorResult(msg, {
							ok: false,
							chapterId: params.chapterId,
							sceneId: params.sceneId,
							errorMessage: msg,
						})
					}
					nextSource = params.source.endsWith('\n')
						? params.source
						: `${params.source}\n`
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

				let proposalId: string | undefined
				let sceneLabel = '对应场景'
				let conflictRoles = ''
				let summaryText = ''
				const saveResult = await saveSceneScript(ctx.project, {
					ref,
					sceneId: params.sceneId,
					source: nextSource,
					actor: ctx.role,
					expectedRevision: params.expectedRevision,
					customMarks,
					assignLineIds: true,
					signal,
					onRecord(saved, sceneIndex) {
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

						proposalId = recordExecutedAction(ctx.project, {
							workId: ctx.workId,
							sessionId: ctx.sessionId,
							actionKind: `edit_scene:${params.mode}`,
							targetKind: 'chapter',
							targetId: params.chapterId,
							targetRevision: saved.revision,
							title: '编辑剧本场景',
							summary: summaryText,
							change: scriptChange(saved.previousSource ?? '', nextSource),
						}).proposal.proposalId
					},
				})
				if (!proposalId) throw new Error('剧本改动未写入会话。')
				const warningMessages = saveResult.warnings.map((w) =>
					formatDiagnosticChinese(w),
				)
				const hasConflict =
					saveResult.downstreamConflict.requiresProducerDecision

				const textParts = [summaryText]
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
						revision: saveResult.revision,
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
