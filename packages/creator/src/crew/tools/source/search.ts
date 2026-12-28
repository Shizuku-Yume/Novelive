import { arr, int, obj, opt, str } from '@earendil-works/pi-schema'
import { projectFiles } from '@novelive/format/model'
import { defineCrewTool, sanitizeCardText } from '../../../agent-runtime'
import {
	decodeSearchCursor,
	hasSource,
	locatedParagraphs,
	paragraphCitation,
} from '../../../domain/source'
import {
	boundedChapters,
	clampInt,
	errorCard,
	errorResult,
	makeParagraphId,
	readOptionalText,
	splitChapterBody,
	translateSourceError,
} from './helpers'
import type {
	SourceSearchDetails,
	SourceSearchHitItem,
	SourceToolsContext,
} from './types'

const MAX_SEARCH_LIMIT = 30
const DEFAULT_SEARCH_LIMIT = 20

function buildSnippet(text: string, terms: readonly string[]): string {
	const needle = terms[0]
	const index = needle
		? text.toLocaleLowerCase().indexOf(needle.toLocaleLowerCase())
		: -1
	if (index === -1) return text.length <= 96 ? text : `${text.slice(0, 96)}…`
	const start = Math.max(0, index - 32)
	const end = Math.min(text.length, index + needle.length + 32)
	return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`
}

/** 没找到多半是繁简或语言和原文不一样：给一句原文，让模型照着换写法。 */
function sample({ project, workId }: SourceToolsContext) {
	if (!hasSource(project.database, workId)) return ''
	const row = project.database
		.prepare(
			'SELECT text FROM source_paragraph WHERE work_id=? AND length(text)>=20 LIMIT 1',
		)
		.get(workId)
	return row
		? `原文的写法如「${String(row.text).slice(0, 40)}」；繁简或语言不同时，换成原文的写法再搜。`
		: ''
}

async function* diskParagraphs(
	{ project, workId }: SourceToolsContext,
	{ chapterId, volumeId }: { chapterId: string; volumeId: string },
) {
	const body = await readOptionalText(
		project,
		projectFiles.chapterText(chapterId),
	)
	if (!body) return
	const chapter = await project.readOptional(
		projectFiles.chapter({ volumeId, workId, chapterId }),
	)
	const texts = splitChapterBody(body)
	const ids =
		chapter?.paragraphIds.length === texts.length
			? chapter.paragraphIds
			: undefined
	for (const [i, text] of texts.entries())
		yield { id: ids?.[i] ?? makeParagraphId(i), text }
}

const sourceSearchParams = obj({
	query: str({ minLength: 1 }),
	chapterIds: opt(
		arr(str({ minLength: 1 }), {
			description: '指定章节；不设截止章时，找不到会再查全书。',
		}),
	),
	throughChapterId: opt(
		str({
			minLength: 1,
			description:
				'只查截至本章（含）参与改编的章节，与 chapterIds 取交集，最近章优先。',
		}),
	),
	limit: opt(int({ minimum: 1, maximum: MAX_SEARCH_LIMIT })),
	cursor: opt(str({ minLength: 1 })),
})

export function createSourceSearchTool(ctx: SourceToolsContext) {
	const sourceSearchTool = defineCrewTool<
		typeof sourceSearchParams,
		SourceSearchDetails
	>({
		name: 'source_search',
		label: '检索原作段落',
		description:
			'查原作正文，空格分开的词须在同一段。默认查全书；查前文设 throughChapterId。每页最多 30 段，沿用条件传 cursor 续查。用 source_read 按章号和段号取原文。',
		parameters: sourceSearchParams,
		executionMode: 'parallel',
		replay: 'safe',
		async execute(_toolCallId, params) {
			const limit = clampInt(
				params.limit,
				DEFAULT_SEARCH_LIMIT,
				MAX_SEARCH_LIMIT,
			)
			try {
				if (!params.query.trim()) throw new Error('请输入要检索的原文关键词。')
				const scope =
					params.throughChapterId === undefined
						? undefined
						: boundedChapters(ctx, params.throughChapterId, params.chapterIds)
				const chapterFilter =
					scope?.map((c) => c.chapterId) ??
					(params.chapterIds?.length ? params.chapterIds : undefined)
				const anchored = hasSource(ctx.project.database, ctx.workId)
				let hits: SourceSearchHitItem[] = []
				let nextCursor: string | undefined
				// 记错章节很常见：限定的章里没有，就到全书找，并说明不在那几章。
				let elsewhere = false

				if (ctx.sourceIndex) {
					let page = ctx.sourceIndex.search(ctx.workId, params.query, {
						chapterIds: chapterFilter,
						orderByChapterIds: !!scope,
						limit,
						cursor: params.cursor,
					})
					if (!scope && chapterFilter && !params.cursor && !page.hits.length) {
						page = ctx.sourceIndex.search(ctx.workId, params.query, { limit })
						elsewhere = page.hits.length > 0
					}
					hits = page.hits
					nextCursor = page.cursor
				} else {
					const offset = decodeSearchCursor(params.cursor)
					const terms = params.query.trim().split(/\s+/).filter(Boolean)
					const folded = terms.map((t) => t.toLocaleLowerCase())
					const chapters =
						scope ??
						ctx.project.store
							.listChapters(ctx.workId)
							.filter(
								(ch) => !chapterFilter || chapterFilter.includes(ch.chapterId),
							)
					let matched = 0
					readPage: for (const chapter of chapters) {
						const paragraphs =
							scope && anchored
								? locatedParagraphs(
										ctx.project.database,
										ctx.workId,
										chapter.chapterId,
									)
								: diskParagraphs(ctx, chapter)
						for await (const { id: paragraphId, text } of paragraphs) {
							const lower = text.toLocaleLowerCase()
							if (folded.every((term) => lower.includes(term))) {
								if (matched++ < offset) continue
								if (hits.length === limit) {
									nextCursor = (offset + limit).toString(36)
									break readPage
								}
								hits.push({
									chapterId: chapter.chapterId,
									paragraphId,
									text,
									snippet: buildSnippet(text, terms),
									rank: 0,
								})
							}
						}
					}
				}

				const text =
					hits.length === 0
						? `未检索到包含「${params.query}」的原作段落。${scope ? '仅查指定范围，未扩大检索。' : sample(ctx)}`
						: [
								`${elsewhere ? '指定的章里没有，在其他章找到了。' : ''}检索「${params.query}」命中 ${hits.length} 条${nextCursor ? `（下一页 cursor=${nextCursor}）` : ''}：`,
								...hits.map(
									(hit, idx) =>
										`${idx + 1}. [${hit.chapterId}/${hit.paragraphId}] ${hit.snippet}`,
								),
							].join('\n')

				return {
					content: [{ type: 'text', text }],
					details: {
						ok: true,
						query: params.query,
						hits: anchored
							? hits.map((hit) => ({
									...hit,
									title: ctx.project.store.getChapter(ctx.workId, hit.chapterId)
										?.title,
									citation: paragraphCitation(
										ctx.project.database,
										ctx.workId,
										hit.chapterId,
										hit.paragraphId,
									),
								}))
							: hits,
						...(nextCursor ? { nextCursor } : {}),
						totalReturned: hits.length,
					},
				}
			} catch (error) {
				const msg = translateSourceError(
					error,
					'检索原作段落失败，请检查关键词或分页游标。',
				)
				return errorResult(msg, {
					ok: false,
					query: params.query,
					errorMessage: msg,
				})
			}
		},
		present(args, result, context) {
			if (context.status === 'running' && !result) {
				return {
					kind: 'tool_result',
					status: 'running',
					title: '检索原作段落',
					summary: sanitizeCardText(`正在检索包含「${args.query}」的原文段落…`),
				}
			}
			const details = result?.details
			if (context.status === 'error' || result?.isError || !details?.ok) {
				return errorCard(
					'检索原作段落失败',
					details?.errorMessage ?? '无法检索原作段落，请检查检索条件。',
				)
			}
			return {
				kind: 'tool_result',
				status: 'success',
				title: '检索原作段落',
				summary: sanitizeCardText(
					`关键词「${args.query}」本次命中 ${details.totalReturned ?? 0} 条段落。`,
				),
				fields: [
					{ label: '关键词', value: sanitizeCardText(args.query) },
					{ label: '命中数量', value: `${details.totalReturned ?? 0} 条` },
				],
				badges: details.nextCursor ? ['存在下一页'] : ['检索完毕'],
			}
		},
	})
	return sourceSearchTool
}
