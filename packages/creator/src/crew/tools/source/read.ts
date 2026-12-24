import { int, obj, opt, str } from '@earendil-works/pi-schema'
import {
	defineCrewTool,
	sanitizeCardText,
	type UiCardField,
} from '../../../agent-runtime'
import {
	chapterDisplayLabel,
	paragraphDisplayLabel,
} from '../../../domain/assets'
import { readOutline } from '../../../domain/outline'
import { hasSource, paragraphCitation } from '../../../domain/source'
import { takePage } from '../page'
import {
	clampInt,
	errorCard,
	errorResult,
	loadChapterParagraphsFromDisk,
	normalizeOffset,
	readChapterNotesLines,
	resolveWorkTargetLanguage,
	translateSourceError,
} from './helpers'
import type {
	SourceReadDetails,
	SourceReadNotesDetails,
	SourceToolsContext,
} from './types'

const MAX_NOTES_LIMIT = 50
const DEFAULT_NOTES_LIMIT = 20

const sourceReadParams = obj({
	chapterId: opt(str({ minLength: 1 })),
	fromParagraph: opt(str({ minLength: 1 })),
	toParagraph: opt(str({ minLength: 1 })),
	offset: opt(int({ minimum: 0 })),
	limit: opt(int({ minimum: 1 })),
})

const sourceReadNotesParams = obj({
	chapterId: str({ minLength: 1 }),
	offset: opt(int({ minimum: 0 })),
	limit: opt(int({ minimum: 1, maximum: MAX_NOTES_LIMIT })),
})

export function createSourceReadTool(ctx: SourceToolsContext) {
	const sourceReadTool = defineCrewTool<
		typeof sourceReadParams,
		SourceReadDetails & { actualRange?: string; atChapterEnd?: boolean }
	>({
		name: 'source_read',
		label: '读取章节原文或章节清单',
		description:
			'不传 chapterId 时返回当前卷章清单（卷名、卷章标识、完整标题和参与状态）；传 chapterId 时读取正文，普通章节一次返回全文；超长章节才分页，按返回的下一页 offset 续读。',
		parameters: sourceReadParams,
		executionMode: 'parallel',
		replay: 'safe',
		async execute(_toolCallId, params) {
			const offset = normalizeOffset(params.offset)

			try {
				const chapters = ctx.project.store.listChapters(ctx.workId)
				const chapterRecord = chapters.find(
					(chapter) => chapter.chapterId === params.chapterId,
				)
				const volumeId = chapterRecord?.volumeId ?? ctx.volumeId
				const availableChapterIds: string[] = []
				const volumeChapterIds: string[] = []
				for (const chapter of chapters) {
					availableChapterIds.push(chapter.chapterId)
					if (chapter.volumeId === volumeId)
						volumeChapterIds.push(chapter.chapterId)
				}
				if (!params.chapterId) {
					const outline = await readOutline(ctx.project, {
						workId: ctx.workId,
						limit: chapters.length,
					})
					const volumeTitles = new Map(
						outline.volumes.map((v) => [v.volumeId, v.title]),
					)
					const listing = Array.from(
						Map.groupBy(outline.chapters, (c) => c.volumeId),
						([id, rows]) =>
							[
								`分卷：${volumeTitles.get(id)}（${id}）`,
								...rows.map(
									({ volumeId, chapterId, title, participatesInAdaptation }) =>
										`${JSON.stringify({ volumeId, chapterId, title })}${participatesInAdaptation ? '' : '（不参与改编）'}`,
								),
							].join('\n'),
					)
					const lastVolumeChapterId = volumeChapterIds.at(-1)
					const lastWorkChapterId = availableChapterIds.at(-1)
					const language = await resolveWorkTargetLanguage(
						ctx.project,
						ctx.volumeId,
						ctx.workId,
					)
					const text = [
						language &&
							`目标语言：${language}。章名、作品名的语言或字形和它不同时要改。`,
						`本卷章节清单：${volumeChapterIds.join('、') || '无'}`,
						`全书章节清单：\n${listing.join('\n') || '无'}`,
						lastVolumeChapterId
							? `已到末章（本卷清单）：${lastVolumeChapterId}，正文尚未读取`
							: undefined,
						lastWorkChapterId
							? `已到末章（全书清单）：${lastWorkChapterId}，正文尚未读取`
							: undefined,
					]
						.filter(Boolean)
						.join('\n')
					return {
						content: [{ type: 'text', text }],
						details: {
							ok: true,
							availableChapterIds,
							volumeChapterIds,
						},
					}
				}
				if (!chapterRecord) {
					const msg = availableChapterIds.length
						? `章节「${params.chapterId}」不存在。全书现有章节：${availableChapterIds.join('、')}。请从清单中选择章节后重试。`
						: '作品尚无可读取的章节。请先核对原文目录。'
					return errorResult<SourceReadDetails>(msg, {
						ok: false,
						chapterId: params.chapterId,
						errorMessage: availableChapterIds.length
							? '找不到指定章节，请核对章节清单后重试。'
							: msg,
						availableChapterIds,
						volumeChapterIds,
					})
				}
				const title = chapterRecord.title
				const targetLanguage = await resolveWorkTargetLanguage(
					ctx.project,
					volumeId,
					ctx.workId,
				)
				const noteLines = await readChapterNotesLines(
					ctx.project,
					params.chapterId,
				)

				const ids = ctx.sourceIndex?.hasChapter(ctx.workId, params.chapterId)
					? ctx.sourceIndex.chapterParagraphIds(ctx.workId, params.chapterId)
					: undefined
				const all = ids
					? (ids.length
							? (ctx.sourceIndex?.read(
									ctx.workId,
									params.chapterId,
									ids[0],
									ids[ids.length - 1],
								) ?? [])
							: []
						).map((row) => ({ id: row.paragraphId, text: row.text }))
					: (
							await loadChapterParagraphsFromDisk(
								ctx.project,
								volumeId,
								ctx.workId,
								params.chapterId,
							)
						).paragraphs
				const chapterLength = all.length
				const reject = (text: string, errorMessage: string) =>
					errorResult<SourceReadDetails>(text, {
						ok: false,
						chapterId: params.chapterId,
						errorMessage,
					})
				let startIdx = 0
				let endIdx = chapterLength - 1
				if (params.fromParagraph !== undefined) {
					startIdx = all.findIndex((p) => p.id === params.fromParagraph)
					if (startIdx === -1)
						return reject(
							`章节「${params.chapterId}」中不存在起始段落「${params.fromParagraph}」。`,
							`章节「${title}」中不存在起始段落「${paragraphDisplayLabel(params.fromParagraph)}」。`,
						)
				}
				if (params.toParagraph !== undefined) {
					endIdx = all.findIndex((p) => p.id === params.toParagraph)
					if (endIdx === -1)
						return reject(
							`章节「${params.chapterId}」中不存在结束段落「${params.toParagraph}」。`,
							`章节「${title}」中不存在结束段落「${paragraphDisplayLabel(params.toParagraph)}」。`,
						)
				}
				if (chapterLength > 0 && endIdx < startIdx)
					return reject(
						`段落范围顺序有误：起始段「${params.fromParagraph}」位于结束段「${params.toParagraph}」之后。`,
						'段落范围起止顺序有误，请检查后重试。',
					)
				const ranged = all.slice(startIdx, endIdx + 1)
				const totalParagraphs = ranged.length
				const selected = takePage(
					ranged.slice(offset, params.limit && offset + params.limit),
					(p) => p.text.length,
				)
				const hasMore = offset + selected.length < totalParagraphs
				const nextOffset = hasMore ? offset + selected.length : undefined

				const isLastChapterInVolume =
					params.chapterId === volumeChapterIds.at(-1)
				const isLastChapterInWork =
					params.chapterId === availableChapterIds.at(-1)
				const first = startIdx + offset + 1
				const last = first + selected.length - 1
				const actualRange = selected.length
					? `第 ${first}–${last} 段 / 全章 ${chapterLength} 段`
					: `未返回段落 / 全章 ${chapterLength} 段`
				const atChapterEnd = selected.length > 0 && last === chapterLength
				const header = [
					`章节：${title}（${volumeId} / ${params.chapterId}）`,
					targetLanguage ? `目标语言：${targetLanguage}` : undefined,
					`实际读取：${actualRange}${selected.length ? `（${selected[0].id}–${selected.at(-1)?.id}）` : ''}`,
					hasMore
						? `下一页 offset=${nextOffset}（沿用当前范围）`
						: atChapterEnd
							? '已读至章末'
							: '当前范围无后续段落',
					isLastChapterInVolume ? '已到末章（本卷）' : undefined,
					isLastChapterInWork ? '已到末章（全书）' : undefined,
					ctx.role === 'archivist' &&
					isLastChapterInVolume &&
					atChapterEnd &&
					params.fromParagraph === undefined &&
					params.toParagraph === undefined
						? '本卷末章正文已到末尾；如清单中的章节均已读完，下一步保存分卷大纲，不要读取清单外章节。'
						: undefined,
					noteLines.length > 0
						? `另有 ${noteLines.length} 条独立批注未混入正文（如需查看请调用 source_read_notes）`
						: undefined,
				]
					.filter(Boolean)
					.join(' | ')
				const body =
					selected.length > 0
						? selected.map((item) => `[${item.id}] ${item.text}`).join('\n\n')
						: '（当前范围内无正文段落）'

				return {
					content: [{ type: 'text', text: `${header}\n\n${body}` }],
					details: {
						ok: true,
						chapterId: params.chapterId,
						title,
						...(targetLanguage ? { targetLanguage } : {}),
						totalParagraphs,
						actualRange,
						atChapterEnd,
						returnedCount: selected.length,
						hasMore,
						...(nextOffset !== undefined ? { nextOffset } : {}),
						paragraphs: hasSource(ctx.project.database, ctx.workId)
							? selected.map((p) => ({
									...p,
									citation: paragraphCitation(
										ctx.project.database,
										ctx.workId,
										chapterRecord.chapterId,
										p.id,
									),
								}))
							: selected,
						noteCount: noteLines.length,
						availableChapterIds,
						volumeChapterIds,
						isLastChapterInVolume,
						isLastChapterInWork,
					},
				}
			} catch (error) {
				const msg = translateSourceError(
					error,
					'读取本章原文失败，请确认章节是否存在。',
				)
				return errorResult(msg, {
					ok: false,
					chapterId: params.chapterId,
					errorMessage: msg,
				})
			}
		},
		present(args, result, context) {
			if (context.status === 'running' && !result) {
				return {
					kind: 'tool_result',
					status: 'running',
					title: args.chapterId ? '读取章节原文' : '读取章节清单',
					summary: args.chapterId ? '正在读取原文段落…' : '正在读取作品目录…',
				}
			}
			const details = result?.details
			if (context.status === 'error' || result?.isError || !details?.ok) {
				return errorCard(
					'读取章节原文失败',
					details?.errorMessage ?? '无法读取本章的正文内容。',
				)
			}
			if (!args.chapterId) {
				return {
					kind: 'tool_result',
					status: 'success',
					title: '读取章节清单',
					summary: `本卷共 ${details.volumeChapterIds?.length ?? 0} 章，全书共 ${details.availableChapterIds?.length ?? 0} 章。`,
				}
			}
			const fields: UiCardField[] = [
				{
					label: '章节',
					value: chapterDisplayLabel(ctx.project, ctx.workId, args.chapterId),
				},
				{
					label: '实际读取',
					value: details.actualRange ?? '',
				},
			]
			if (details.targetLanguage) {
				fields.push({
					label: '目标语言',
					value: sanitizeCardText(details.targetLanguage),
				})
			}
			if ((details.noteCount ?? 0) > 0) {
				fields.push({
					label: '独立批注',
					value: `${details.noteCount} 条（未混入正文）`,
				})
			}
			return {
				kind: 'tool_result',
				status: 'success',
				title: '读取章节原文',
				summary: sanitizeCardText(
					`已读取${chapterDisplayLabel(ctx.project, ctx.workId, args.chapterId)}共 ${details.returnedCount ?? 0} 段原文。`,
				),
				fields,
				badges: [
					details.hasMore
						? '仍有后续段落'
						: details.atChapterEnd
							? '已读至章末'
							: '当前范围无后续段落',
				],
			}
		},
	})
	return sourceReadTool
}

export function createSourceReadNotesTool(ctx: SourceToolsContext) {
	const sourceReadNotesTool = defineCrewTool<
		typeof sourceReadNotesParams,
		SourceReadNotesDetails
	>({
		name: 'source_read_notes',
		label: '读取章节批注',
		description:
			'分页读取与章节正文分离存放的译注/校注文件（.notes.txt），仅作参考，不进入脚本与正文。',
		parameters: sourceReadNotesParams,
		executionMode: 'parallel',
		replay: 'safe',
		async execute(_toolCallId, params) {
			const limit = clampInt(params.limit, DEFAULT_NOTES_LIMIT, MAX_NOTES_LIMIT)
			const offset = normalizeOffset(params.offset)

			try {
				const chapterRecord = ctx.project.store.getChapter(
					ctx.workId,
					params.chapterId,
				)
				const title = chapterRecord?.title ?? '未登记章节'
				const allNotes = await readChapterNotesLines(
					ctx.project,
					params.chapterId,
				)
				const page = allNotes.slice(offset, offset + limit)
				const hasMore = offset + page.length < allNotes.length
				const nextOffset = hasMore ? offset + page.length : undefined

				const text =
					allNotes.length === 0
						? `章节「${title}」（${params.chapterId}）暂无独立批注（.notes.txt 为独立参考资料，不进入剧本正文）。`
						: [
								`章节：${title}（${params.chapterId}）独立批注（共 ${allNotes.length} 条，仅作参考，不进入剧本正文）`,
								...page.map((line, i) => `${offset + i + 1}. ${line}`),
							].join('\n')

				return {
					content: [{ type: 'text', text }],
					details: {
						ok: true,
						chapterId: params.chapterId,
						title,
						separateReferenceOnly: true,
						totalNotes: allNotes.length,
						returnedCount: page.length,
						hasMore,
						...(nextOffset !== undefined ? { nextOffset } : {}),
						notes: page,
					},
				}
			} catch (error) {
				const msg = translateSourceError(error, '读取本章批注失败。')
				return errorResult<SourceReadNotesDetails>(msg, {
					ok: false,
					chapterId: params.chapterId,
					separateReferenceOnly: true,
					errorMessage: msg,
				})
			}
		},
		present(args, result, context) {
			if (context.status === 'running' && !result) {
				return {
					kind: 'tool_result',
					status: 'running',
					title: '读取章节批注',
					summary: sanitizeCardText('正在读取本章的独立批注…'),
				}
			}
			const details = result?.details
			if (context.status === 'error' || result?.isError || !details?.ok) {
				return errorCard(
					'读取章节批注失败',
					details?.errorMessage ?? '无法读取本章的批注内容。',
				)
			}
			return {
				kind: 'tool_result',
				status: 'success',
				title: '读取章节批注',
				summary: sanitizeCardText(
					`「${details.title ?? '对应章节'}」共 ${details.totalNotes ?? 0} 条独立批注，本次返回 ${details.returnedCount ?? 0} 条（仅作参考，不进入正文）。`,
				),
				fields: [
					{
						label: '章节',
						value: chapterDisplayLabel(ctx.project, ctx.workId, args.chapterId),
					},
					{
						label: '批注数量',
						value: `${details.returnedCount ?? 0} / ${details.totalNotes ?? 0} 条`,
					},
				],
				badges: ['独立参考资料'],
			}
		},
	})
	return sourceReadNotesTool
}
