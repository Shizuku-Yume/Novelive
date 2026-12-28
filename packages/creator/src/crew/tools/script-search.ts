import { arr, bool, int, obj, opt, str } from '@earendil-works/pi-schema'
import { defineCrewTool, sanitizeCardText } from '../../agent-runtime'
import { chapterDisplayLabel, scriptLabeler } from '../../domain/assets'
import type { ChapterRecord } from '../../domain/project'
import {
	readableLine,
	readChapterScripts,
	spokenLine,
} from '../../domain/script'
import { decodeSearchCursor } from '../../domain/source'
import type { ScriptToolsContext } from './script'
import { boundedChapters } from './source'

const MAX_HITS = 80

const schema = obj({
	query: str({
		minLength: 1,
		description: '要找的字句、角色编号或素材编号。',
	}),
	regex: opt(
		bool({
			description:
				'把 query 当正则。可以匹配台词本身（^\\d+$ 找只有数字的旁白），也可以匹配整行（^emilia: 找她的台词）。',
		}),
	),
	spokenOnly: opt(
		bool({ description: '只查台词和旁白，不看 @ 演出指令和场名。' }),
	),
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
	limit: opt(int({ minimum: 1, maximum: MAX_HITS })),
	cursor: opt(str({ minLength: 1 })),
})

export interface ScriptSearchDetails {
	query: string
	total: number
	nextCursor?: string
	hits: {
		chapterId: string
		sceneId: string
		lineId?: string
		text: string
		/** 给创作者看的写法：编号换成人名。 */
		shown: string
	}[]
	errorMessage?: string
}

export function createScriptSearchTool(ctx: ScriptToolsContext) {
	return defineCrewTool<typeof schema, ScriptSearchDetails>({
		name: 'script_search',
		label: '检索剧本',
		description:
			'查全书剧本的台词或素材用处；查前文设 throughChapterId。按章、场、句定位，可用 script_read_chapter 读整场。沿用条件传 cursor 续查。总数和分人、分章合计覆盖所有页；数台词用正则 ^[\\w-]+[^:]*: 。',
		parameters: schema,
		executionMode: 'parallel',
		replay: 'safe',
		async execute(
			_id,
			{
				query,
				regex,
				chapterIds,
				spokenOnly,
				throughChapterId,
				limit = MAX_HITS,
				cursor,
			},
		) {
			const fail = (errorMessage: string) => ({
				content: [{ type: 'text' as const, text: errorMessage }],
				details: { query, total: 0, hits: [], errorMessage },
				isError: true,
			})
			if (!query.trim()) return fail('请输入要检索的剧本文字或正则表达式。')
			let pattern: RegExp | undefined
			try {
				pattern = regex ? new RegExp(query, 'iu') : undefined
			} catch {
				return fail('正则写法无效，请修改 query 或关闭 regex。')
			}
			let offset: number
			let scope: ChapterRecord[] | undefined
			try {
				offset = decodeSearchCursor(cursor)
				if (throughChapterId !== undefined)
					scope = boundedChapters(ctx, throughChapterId, chapterIds)
			} catch (error) {
				if (!(error instanceof Error)) throw error
				return fail(error.message)
			}
			const needle = query.toLocaleLowerCase()
			const found = (text: string) =>
				pattern ? pattern.test(text) : text.toLocaleLowerCase().includes(needle)
			const hits: ScriptSearchDetails['hits'] = []
			// 合计由程序数：模型对着几十行数，经常数错。
			const speakers = new Map<string, number>()
			const seenAs = new Map<string, string>()
			const chapters = new Map<string, number>()
			const tally = (counts: Map<string, number>, key: string) =>
				counts.set(key, (counts.get(key) ?? 0) + 1)
			// 指定只检索某几章时，名字仍按完整的截止范围判断，不用素材库里的最终命名。
			const visible =
				scope && throughChapterId
					? new Set(
							(chapterIds ? boundedChapters(ctx, throughChapterId) : scope).map(
								(c) => c.chapterId,
							),
						)
					: undefined
			const label = scriptLabeler(ctx.project, ctx.workId, visible)
			let total = 0
			const scan = async (chapter: ChapterRecord) => {
				const { scenes } = await readChapterScripts(ctx.project, {
					volumeId: chapter.volumeId,
					workId: ctx.workId,
					chapterId: chapter.chapterId,
				})
				for (const { sceneId, source } of scenes) {
					for (const line of source.split(/\r?\n/)) {
						if (!line.trim() || /^source\s/.test(line)) continue
						const [, text = line, lineId] =
							/^(.*?)(?:\s+#([\da-f]{4}))?\s*$/.exec(line) ?? []
						const staging = /^@|^scene\s/.test(text)
						if (staging && spokenOnly) continue
						const body = staging
							? text
							: text.slice(text.indexOf(':') + 1).trim()
						if (!found(body) && !found(text)) continue
						total += 1
						tally(chapters, chapter.chapterId)
						const spoken = spokenLine(text.trim())
						if (spoken?.[1]) {
							const [, speaker, , alias] = spoken
							if (alias && !speakers.has(speaker))
								seenAs.set(speaker, alias.trim())
							tally(speakers, speaker)
						}
						if (total > offset && hits.length < limit)
							hits.push({
								chapterId: chapter.chapterId,
								sceneId,
								lineId,
								text,
								shown:
									readableLine(text, label) || text.replace(/^scene\s+/, ''),
							})
					}
				}
			}
			const candidates = scope ?? ctx.project.store.listChapters(ctx.workId)
			const only =
				!scope && chapterIds?.length ? new Set(chapterIds) : undefined
			for (const chapter of candidates)
				if (!only || only.has(chapter.chapterId)) await scan(chapter)
			let elsewhere = false
			if (only && !total) {
				for (const chapter of candidates)
					if (!only.has(chapter.chapterId)) await scan(chapter)
				elsewhere = total > 0
			}
			const end = offset + hits.length
			const nextCursor = end < total ? end.toString(36) : undefined
			const sums = [
				speakers.size > 0 &&
					`按说话人（含独白）：${[...speakers]
						.sort((a, b) => b[1] - a[1])
						.map(
							([id, count]) =>
								`${seenAs.get(id) ?? label(id)}（${id}）${count}`,
						)
						.join('、')}`,
				chapters.size > 1 &&
					`按章：${[...chapters]
						.map(
							([id, count]) =>
								`${chapterDisplayLabel(ctx.project, ctx.workId, id)} ${count}`,
						)
						.join('、')}`,
			].filter(Boolean)
			const rows: string[] = []
			let at = ''
			for (const hit of hits) {
				const here = `${chapterDisplayLabel(ctx.project, ctx.workId, hit.chapterId)}（${hit.chapterId}）场景 ${hit.sceneId}`
				if (here !== at) rows.push(`--- ${here}`)
				at = here
				rows.push(`${hit.text}${hit.lineId ? ` #${hit.lineId}` : ''}`)
			}
			return {
				content: [
					{
						type: 'text',
						text: [
							total
								? `${elsewhere ? '指定的章里没有，在其他章找到了。' : ''}找到 ${total} 处${total > hits.length ? `，本页 ${hits.length} 处` : ''}${nextCursor ? `（下一页 cursor=${nextCursor}）` : ''}：`
								: scope
									? '指定范围的剧本里没有找到，未扩大检索。'
									: '剧本里没有找到。',
							...sums,
							...rows,
						].join('\n'),
					},
				],
				details: { query, total, hits, ...(nextCursor ? { nextCursor } : {}) },
			}
		},
		present(args, result, { status }) {
			const details = result?.details
			return {
				kind: 'tool_result',
				status: status === 'error' ? 'error' : 'success',
				title: '检索剧本',
				summary: sanitizeCardText(
					details?.errorMessage ??
						`「${details?.query ?? args.query}」找到 ${details?.total ?? 0} 处。`,
				),
			}
		},
	})
}
