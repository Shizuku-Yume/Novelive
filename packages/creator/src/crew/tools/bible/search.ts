import { arr, int, obj, oneOf, opt, str } from '@earendil-works/pi-schema'
import { defineCrewTool, sanitizeCardText } from '../../../agent-runtime'
import {
	type GlossaryEntry,
	resolveInheritedBible,
} from '../../../domain/bible'
import {
	COLLECTION_LABELS,
	DEFAULT_BIBLE_SEARCH_LIMIT,
	MAX_BIBLE_SEARCH_LIMIT,
	SCOPE_LABELS,
	STANDARD_COLLECTIONS,
} from './constants'
import { errorCard, errorResult, translateBibleError } from './errors'
import {
	clampLimit,
	getCollectionArray,
	normalizeGlossaryView,
} from './helpers'
import {
	collectSearchText,
	entryDisplayLabel,
	entryLabelResolvers,
	entrySummaryText,
} from './labels'
import type {
	BibleSearchDetails,
	BibleSearchHit,
	BibleToolsContext,
} from './types'

const bibleSearchParams = obj({
	query: str({ minLength: 1 }),
	collections: opt(
		arr(
			oneOf([
				'character',
				'location',
				'relation',
				'timeline',
				'foreshadowing',
				'style',
				'glossary',
			]),
		),
	),
	limit: opt(int({ minimum: 1, maximum: MAX_BIBLE_SEARCH_LIMIT })),
})

export function createBibleSearchTool(ctx: BibleToolsContext) {
	return defineCrewTool<typeof bibleSearchParams, BibleSearchDetails>({
		name: 'bible_search',
		label: '检索设定集与术语表',
		description:
			'跨设定集合与术语表检索角色、地点、关系、时间线、伏笔、画风及双语术语（单次最多返回 30 条）。',
		parameters: bibleSearchParams,
		executionMode: 'parallel',
		replay: 'safe',
		async execute(_toolCallId, params) {
			const limit = clampLimit(
				params.limit,
				DEFAULT_BIBLE_SEARCH_LIMIT,
				MAX_BIBLE_SEARCH_LIMIT,
			)
			try {
				const resolved = await resolveInheritedBible(ctx.project, {
					level: 'work',
					volumeId: ctx.volumeId,
					workId: ctx.workId,
				})
				const targetCollections =
					params.collections && params.collections.length > 0
						? params.collections
						: STANDARD_COLLECTIONS
				const terms = params.query
					.trim()
					.split(/\s+/)
					.filter(Boolean)
					.map((t) => t.toLocaleLowerCase())

				const matched: { score: number; hit: BibleSearchHit }[] = []
				for (const col of targetCollections) {
					const entries = getCollectionArray(resolved, col)
					for (const item of entries) {
						const haystack = collectSearchText(col, item)
						const score = terms.filter((t) => haystack.includes(t)).length
						if (terms.length > 0 && !score) continue
						matched.push({
							score,
							hit: {
								collection: col,
								id: item.id,
								provenance: resolved.provenance[col][item.id] ?? 'work',
								label: entryDisplayLabel(
									col,
									item,
									entryLabelResolvers(ctx, resolved),
								),
								summary: entrySummaryText(col, item),
								entry:
									col === 'glossary'
										? normalizeGlossaryView(item as GlossaryEntry)
										: item,
							},
						})
					}
				}

				// 一次查几个词时，命中越多的排越前，不要求全部命中。
				const allHits = matched
					.sort((a, b) => b.score - a.score)
					.map((m) => m.hit)
				const hits = allHits.slice(0, limit)
				const text =
					hits.length === 0
						? `在设定集与术语表中未找到与「${params.query}」匹配的条目。`
						: [
								`检索「${params.query}」共匹配 ${allHits.length} 条，本次返回 ${hits.length} 条：`,
								...hits.map(
									(hit, idx) =>
										`${idx + 1}. [${COLLECTION_LABELS[hit.collection]} | ${SCOPE_LABELS[hit.provenance]}] ${hit.label} (${hit.id})${hit.summary ? `：${hit.summary}` : ''}`,
								),
							].join('\n')

				return {
					content: [{ type: 'text', text }],
					details: {
						ok: true,
						query: params.query,
						totalMatches: allHits.length,
						hits,
					},
				}
			} catch (error) {
				const msg = translateBibleError(error, '检索设定集失败，请重试。')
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
					title: '检索设定集',
					summary: sanitizeCardText(`正在检索与「${args.query}」相关的设定…`),
				}
			}
			const details = result?.details
			if (context.status === 'error' || result?.isError || !details?.ok) {
				return errorCard(
					'检索设定集失败',
					details?.errorMessage ?? '无法完成设定集检索。',
				)
			}
			return {
				kind: 'tool_result',
				status: 'success',
				title: '检索设定集与术语表',
				summary: sanitizeCardText(
					`关键词「${args.query}」共匹配 ${details.totalMatches ?? 0} 条设定。`,
				),
				fields: [
					{ label: '检索词', value: sanitizeCardText(args.query) },
					{
						label: '命中条目',
						value: `${details.hits?.length ?? 0} / ${details.totalMatches ?? 0} 条`,
					},
				],
			}
		},
	})
}
