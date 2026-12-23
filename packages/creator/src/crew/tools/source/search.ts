import { arr, int, obj, opt, str } from '@earendil-works/pi-schema'
import { projectFiles } from '@novelive/format/model'
import { defineCrewTool, sanitizeCardText } from '../../../agent-runtime'
import { hasSource, paragraphCitation } from '../../../domain/source'
import {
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

function decodeSearchCursor(cursor: string | undefined): number {
	if (!cursor) return 0
	if (!/^[0-9a-z]+$/.test(cursor)) {
		throw new Error('检索游标格式无效，请从第一页重新检索。')
	}
	const offset = Number.parseInt(cursor, 36)
	if (!Number.isSafeInteger(offset) || offset < 0) {
		throw new Error('检索游标格式无效，请从第一页重新检索。')
	}
	return offset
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

const sourceSearchParams = obj({
	query: str({ minLength: 1 }),
	chapterIds: opt(arr(str({ minLength: 1 }))),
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
			'按关键词检索原作正文段落（支持分章过滤与游标分页，单次最多返回 30 条命中）。',
		parameters: sourceSearchParams,
		executionMode: 'parallel',
		replay: 'safe',
		async execute(_toolCallId, params) {
			const limit = clampInt(
				params.limit,
				DEFAULT_SEARCH_LIMIT,
				MAX_SEARCH_LIMIT,
			)
			const chapterFilter =
				params.chapterIds && params.chapterIds.length > 0
					? params.chapterIds
					: undefined

			try {
				let hits: SourceSearchHitItem[] = []
				let nextCursor: string | undefined
				// 记错章节很常见：限定的章里没有，就到全书找，并说明不在那几章。
				let elsewhere = false

				if (ctx.sourceIndex) {
					let page = ctx.sourceIndex.search(ctx.workId, params.query, {
						chapterIds: chapterFilter,
						limit,
						cursor: params.cursor,
					})
					if (chapterFilter && !params.cursor && !page.hits.length) {
						page = ctx.sourceIndex.search(ctx.workId, params.query, { limit })
						elsewhere = page.hits.length > 0
					}
					hits = page.hits
					nextCursor = page.cursor
				} else {
					const offset = decodeSearchCursor(params.cursor)
					const terms = params.query.trim().split(/\s+/).filter(Boolean)
					const folded = terms.map((t) => t.toLocaleLowerCase())
					const chapters = ctx.project.store
						.listChapters(ctx.workId)
						.filter(
							(ch) => !chapterFilter || chapterFilter.includes(ch.chapterId),
						)
					const allMatches: SourceSearchHitItem[] = []
					for (const chapter of chapters) {
						const body = await readOptionalText(
							ctx.project,
							projectFiles.chapterText(chapter.chapterId),
						)
						if (!body) continue
						const chapterDoc = await ctx.project.readOptional(
							projectFiles.chapter({
								volumeId: chapter.volumeId,
								workId: ctx.workId,
								chapterId: chapter.chapterId,
							}),
						)
						const texts = splitChapterBody(body)
						const hasIds =
							chapterDoc !== undefined &&
							chapterDoc.paragraphIds.length === texts.length
						for (let i = 0; i < texts.length; i += 1) {
							const text = texts[i]
							const lower = text.toLocaleLowerCase()
							if (folded.every((term) => lower.includes(term))) {
								const paragraphId = hasIds
									? (chapterDoc.paragraphIds[i] ?? makeParagraphId(i))
									: makeParagraphId(i)
								allMatches.push({
									chapterId: chapter.chapterId,
									paragraphId,
									text,
									snippet: buildSnippet(text, terms),
									rank: 0,
								})
							}
						}
					}
					hits = allMatches.slice(offset, offset + limit)
					const end = offset + hits.length
					if (end < allMatches.length) {
						nextCursor = end.toString(36)
					}
				}

				const text =
					hits.length === 0
						? `未检索到包含「${params.query}」的原作段落。${sample(ctx)}`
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
						hits: hasSource(ctx.project.database, ctx.workId)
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
