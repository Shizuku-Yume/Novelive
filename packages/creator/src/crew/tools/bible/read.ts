import { int, obj, oneOf, opt, str } from '@earendil-works/pi-schema'
import {
	projectFiles,
	type VolumeDigest,
	type VolumeSkeleton,
} from '@novelive/format/model'
import { defineCrewTool, sanitizeCardText } from '../../../agent-runtime'
import { volumeDisplayLabel } from '../../../domain/assets'
import {
	type BibleCollectionName,
	type BibleEntryByCollection,
	type GlossaryEntry,
	resolveInheritedBible,
} from '../../../domain/bible'
import {
	COLLECTION_LABELS,
	DEFAULT_BIBLE_READ_LIMIT,
	MAX_BIBLE_READ_LIMIT,
	SCOPE_LABELS,
	STANDARD_COLLECTIONS,
} from './constants'
import { errorCard, errorResult, translateBibleError } from './errors'
import {
	clampLimit,
	findEntry,
	getCollectionArray,
	normalizeGlossaryView,
	normalizeOffset,
} from './helpers'
import {
	entryDisplayLabel,
	entryLabelResolvers,
	entrySummaryText,
} from './labels'
import type {
	BibleEntryWithProvenance,
	BibleReadDetails,
	BibleToolsContext,
} from './types'
import { chapterWindow, visibleEntries } from './visibility'

const bibleReadParams = obj({
	collection: oneOf([
		'character',
		'location',
		'relation',
		'timeline',
		'foreshadowing',
		'style',
		'glossary',
		'outline',
		'all',
	]),
	id: opt(str({ minLength: 1 })),
	revealedUpToChapterSeq: opt(int({ minimum: 0 })),
	throughChapterId: opt(str({ minLength: 1 })),
	limit: opt(int({ minimum: 1, maximum: MAX_BIBLE_READ_LIMIT })),
	offset: opt(int({ minimum: 0 })),
})

export function createBibleReadTool(ctx: BibleToolsContext) {
	return defineCrewTool<typeof bibleReadParams, BibleReadDetails>({
		name: 'bible_read',
		label: '读取设定集与大纲',
		description:
			'按类别查看设定；填 id 或姓名取详情和依据。throughChapterId 限到该章（含），看当时已知、变化或分章进展；未标时间的设定需回原文核实。',
		parameters: bibleReadParams,
		executionMode: 'parallel',
		replay: 'safe',
		async execute(_toolCallId, params) {
			const limit = clampLimit(
				params.limit,
				DEFAULT_BIBLE_READ_LIMIT,
				MAX_BIBLE_READ_LIMIT,
			)
			const offset = normalizeOffset(params.offset)

			try {
				const chapters = chapterWindow(
					ctx,
					params.throughChapterId,
					params.revealedUpToChapterSeq,
				)
				if (params.collection === 'outline') {
					const [skeleton, digest] = await Promise.all([
						ctx.project.readOptional(projectFiles.skeleton(ctx.volumeId)),
						chapters
							? undefined
							: ctx.project.readOptional(projectFiles.digest(ctx.volumeId)),
					])
					if (chapters) {
						const progress =
							skeleton?.chapters
								.filter((c) => chapters.has(c.chapterId))
								.slice(offset, offset + limit) ?? []
						return {
							content: [
								{
									type: 'text',
									text:
										progress
											.map((c) => `${c.chapterId}: ${c.progress}`)
											.join('\n') || '范围内暂无分章进展。',
								},
							],
							details: {
								ok: true,
								collection: 'outline',
								returnedCount: progress.length,
								outline: {
									volumeId: ctx.volumeId,
									...(skeleton
										? {
												skeleton: {
													...skeleton,
													overview: '',
													chapters: progress,
												},
											}
										: {}),
								},
							},
						}
					}
					const lines: string[] = [`分卷大纲（卷 ${ctx.volumeId}）：`]
					if (skeleton) {
						lines.push(`总览：${skeleton.overview}`)
						if (skeleton.chapters.length > 0) {
							lines.push(
								`分章进展：${skeleton.chapters
									.slice(offset, offset + limit)
									.map((c) => `${c.chapterId}: ${c.progress}`)
									.join('；')}`,
							)
						}
					} else {
						lines.push('（暂无分卷骨架文件 skeleton.json）')
					}
					lines.push(
						digest?.summary.trim()
							? `分卷摘要：${digest.summary}`
							: '分卷摘要尚未保存（entry.summary）。',
					)
					return {
						content: [{ type: 'text', text: lines.join('\n') }],
						details: {
							ok: true,
							collection: 'outline',
							outline: {
								volumeId: ctx.volumeId,
								...(skeleton ? { skeleton } : {}),
								...(digest ? { digest } : {}),
							},
						},
					}
				}

				const resolved = await resolveInheritedBible(ctx.project, {
					level: 'work',
					volumeId: ctx.volumeId,
					workId: ctx.workId,
				})
				const visible = visibleEntries(resolved, chapters)

				const collectionsToRead: readonly BibleCollectionName[] =
					params.collection === 'all'
						? STANDARD_COLLECTIONS
						: [params.collection]

				const collected: BibleEntryWithProvenance[] = []
				for (const col of collectionsToRead) {
					const entries = getCollectionArray(resolved, col)
					const found =
						params.id === undefined ? undefined : findEntry(entries, params.id)
					for (const item of params.id === undefined
						? entries
						: found
							? [found]
							: []) {
						const filtered = visible(item)
						if (!filtered) continue
						const normalized =
							col === 'glossary'
								? normalizeGlossaryView(filtered as GlossaryEntry)
								: filtered
						collected.push({
							collection: col,
							provenance: resolved.provenance[col][item.id] ?? 'work',
							entry: normalized,
						})
					}
				}

				const page =
					params.id !== undefined
						? collected
						: collected.slice(offset, offset + limit)
				const hasMore =
					params.id === undefined && offset + page.length < collected.length
				const nextOffset = hasMore ? offset + page.length : undefined

				let outlineData:
					| {
							volumeId: string
							skeleton?: VolumeSkeleton
							digest?: VolumeDigest
					  }
					| undefined
				if (
					!chapters &&
					params.collection === 'all' &&
					params.id === undefined
				) {
					const [skeleton, digest] = await Promise.all([
						ctx.project.readOptional(projectFiles.skeleton(ctx.volumeId)),
						ctx.project.readOptional(projectFiles.digest(ctx.volumeId)),
					])
					if (skeleton || digest) {
						outlineData = {
							volumeId: ctx.volumeId,
							...(skeleton ? { skeleton } : {}),
							...(digest ? { digest } : {}),
						}
					}
				}

				const summaryHeader =
					params.id !== undefined
						? page.length > 0
							? `在「${COLLECTION_LABELS[params.collection]}」中找到条目「${params.id}」：`
							: `在「${COLLECTION_LABELS[params.collection]}」中没有「${params.id}」。`
						: `设定集「${COLLECTION_LABELS[params.collection]}」共 ${collected.length} 条，本次返回 ${page.length} 条${hasMore && nextOffset !== undefined ? `（下一页 offset=${nextOffset}）` : ''}：`

				const labels = entryLabelResolvers(ctx, resolved)
				const itemLines = page.map((item) => {
					const typedEntry =
						item.entry as BibleEntryByCollection[BibleCollectionName]
					const scopeLabel = SCOPE_LABELS[item.provenance]
					if (params.id !== undefined)
						return `[${COLLECTION_LABELS[item.collection]} | ${scopeLabel}] ${JSON.stringify(typedEntry)}`
					const label = entryDisplayLabel(item.collection, typedEntry, labels)
					const summary = entrySummaryText(item.collection, typedEntry)
					return `- [${COLLECTION_LABELS[item.collection]} | ${scopeLabel}] ${label} (${typedEntry.id})${summary ? `：${summary}` : ''}`
				})

				return {
					content: [
						{
							type: 'text',
							text: [summaryHeader, ...itemLines].join('\n'),
						},
					],
					details: {
						ok: true,
						collection: params.collection,
						entries: page,
						total: collected.length,
						returnedCount: page.length,
						hasMore,
						...(nextOffset !== undefined ? { nextOffset } : {}),
						...(outlineData ? { outline: outlineData } : {}),
					},
				}
			} catch (error) {
				const msg = translateBibleError(error, '读取设定集失败，请稍后重试。')
				return errorResult(msg, {
					ok: false,
					collection: params.collection,
					errorMessage: msg,
				})
			}
		},
		present(args, result, context) {
			if (context.status === 'running' && !result) {
				return {
					kind: 'tool_result',
					status: 'running',
					title: '读取设定集',
					summary: sanitizeCardText(
						`正在读取「${COLLECTION_LABELS[args.collection]}」…`,
					),
				}
			}
			const details = result?.details
			if (context.status === 'error' || result?.isError || !details?.ok) {
				return errorCard(
					'读取设定集失败',
					details?.errorMessage ?? '无法读取设定集内容。',
				)
			}
			if (details.collection === 'outline') {
				const hasSkeleton = Boolean(details.outline?.skeleton)
				const hasDigest = Boolean(details.outline?.digest)
				return {
					kind: 'tool_result',
					status: 'success',
					title: '读取分卷大纲',
					summary: sanitizeCardText(
						hasSkeleton || hasDigest
							? `已读取${volumeDisplayLabel(ctx.volumeId)}的大纲信息。`
							: `${volumeDisplayLabel(ctx.volumeId)}暂未建立大纲文件。`,
					),
					fields: [
						{ label: '分卷', value: volumeDisplayLabel(ctx.volumeId) },
						{
							label: '包含内容',
							value:
								[
									hasSkeleton ? '骨架大纲' : undefined,
									hasDigest ? '分卷摘要' : undefined,
								]
									.filter(Boolean)
									.join('、') || '暂无',
						},
					],
				}
			}
			return {
				kind: 'tool_result',
				status: 'success',
				title: `读取${COLLECTION_LABELS[details.collection]}`,
				summary: sanitizeCardText(
					`共 ${details.total ?? 0} 条设定，本次返回 ${details.returnedCount ?? 0} 条。`,
				),
				fields: [
					{
						label: '设定范围',
						value: COLLECTION_LABELS[details.collection],
					},
					{
						label: '返回条目',
						value: `${details.returnedCount ?? 0} / ${details.total ?? 0} 条`,
					},
				],
				badges: details.hasMore ? ['仍有更多条目'] : ['读取完成'],
			}
		},
	})
}
