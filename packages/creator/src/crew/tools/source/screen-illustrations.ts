import { obj, oneOf, opt, str } from '@earendil-works/pi-schema'
import { formatVersion, projectFiles } from '@novelive/format/model'
import {
	defineCrewTool,
	recordExecutedAction,
	sanitizeCardText,
} from '../../../agent-runtime'
import {
	assetCardLabel,
	assetCardLabelNamesFromBible,
} from '../../../domain/assets'
import { resolveInheritedBible } from '../../../domain/bible'
import { type DomainProject, isFsError } from '../../../domain/project'
import {
	errorCard,
	errorResult,
	readOptionalText,
	translateSourceError,
} from './helpers'
import type {
	IllustrationCategory,
	IllustrationDecision,
	IllustrationListItem,
	IllustrationScreeningEntry,
	SourceScreenIllustrationsDetails,
	SourceToolsContext,
} from './types'

const ILLUSTRATION_CATEGORY_LABELS: Record<IllustrationCategory, string> = {
	character: '角色参考',
	location: '地点参考',
	cg: 'CG 插画',
	style: '画风参考',
	other: '其他参考',
}

function screeningFilePath(volumeId: string, workId: string): string {
	return `volumes/${volumeId}/works/${workId}/illustrations-screening.json`
}

interface ScreeningStoreDocument {
	formatVersion: number
	entries: Record<string, IllustrationScreeningEntry>
}

async function readScreeningStore(
	project: DomainProject,
	volumeId: string,
	workId: string,
): Promise<ScreeningStoreDocument> {
	const raw = await readOptionalText(
		project,
		screeningFilePath(volumeId, workId),
	)
	if (!raw) {
		return { formatVersion, entries: {} }
	}
	try {
		const parsed = JSON.parse(raw) as Partial<ScreeningStoreDocument>
		if (
			parsed &&
			typeof parsed === 'object' &&
			parsed.entries &&
			typeof parsed.entries === 'object' &&
			!Array.isArray(parsed.entries)
		) {
			return {
				formatVersion:
					typeof parsed.formatVersion === 'number'
						? parsed.formatVersion
						: formatVersion,
				entries: parsed.entries as Record<string, IllustrationScreeningEntry>,
			}
		}
	} catch {
		// Fall through to clean default if malformed
	}
	return { formatVersion, entries: {} }
}

interface ReportIllustrationMeta {
	id: string
	cachePath?: string
	volume?: number
	chapter?: number
	paragraph?: number
}

async function collectReportIllustrations(
	project: DomainProject,
): Promise<ReportIllustrationMeta[]> {
	const result: ReportIllustrationMeta[] = []
	const seen = new Set<string>()
	const report = await project.readOptional(projectFiles.importReport)
	if (report && typeof report === 'object') {
		const rawList = (report as Record<string, unknown>).illustrations
		if (Array.isArray(rawList)) {
			for (const item of rawList) {
				if (!item || typeof item !== 'object') continue
				const rec = item as Record<string, unknown>
				if (typeof rec.id !== 'string' || rec.id.length === 0) continue
				seen.add(rec.id)
				result.push({
					id: rec.id,
					...(typeof rec.cachePath === 'string'
						? { cachePath: rec.cachePath }
						: {}),
					...(typeof rec.volume === 'number' ? { volume: rec.volume } : {}),
					...(typeof rec.chapter === 'number' ? { chapter: rec.chapter } : {}),
					...(typeof rec.paragraph === 'number'
						? { paragraph: rec.paragraph }
						: {}),
				})
			}
		}
	}

	try {
		const names = await project.listDirectory('source/imports/illustrations')
		for (const name of names.sort()) {
			if (!/\.(?:png|jpe?g|webp)$/i.test(name)) continue
			const id = name.replace(/\.[^.]+$/, '')
			if (seen.has(id)) continue
			seen.add(id)
			result.push({
				id,
				cachePath: `source/imports/illustrations/${name}`,
			})
		}
	} catch (error) {
		if (!isFsError(error, 'ENOENT')) throw error
	}

	return result
}

const sourceScreenIllustrationsParams = obj({
	action: oneOf(['list', 'assign', 'reject']),
	illustrationId: opt(str({ minLength: 1 })),
	decision: opt(oneOf(['keep', 'reject'])),
	category: opt(oneOf(['character', 'location', 'cg', 'style', 'other'])),
	targetEntityId: opt(str({ minLength: 1 })),
	chapterId: opt(str({ minLength: 1 })),
	note: opt(str()),
})

export function createSourceScreenIllustrationsTool(ctx: SourceToolsContext) {
	const sourceScreenIllustrationsTool = defineCrewTool<
		typeof sourceScreenIllustrationsParams,
		SourceScreenIllustrationsDetails
	>({
		name: 'source_screen_illustrations',
		label: '筛选原作插图',
		description:
			'查看导入的原作插图清单，或决定保留/淘汰并关联到角色、场景、CG 或画风参考（写操作会记录改动前后）。',
		parameters: sourceScreenIllustrationsParams,
		executionMode: 'sequential',
		replay: 'never',
		async execute(_toolCallId, params, signal) {
			try {
				const reportIllustrations = await collectReportIllustrations(
					ctx.project,
				)
				const storeDoc = await readScreeningStore(
					ctx.project,
					ctx.volumeId,
					ctx.workId,
				)

				if (params.action === 'list') {
					const items: IllustrationListItem[] = reportIllustrations.map(
						(meta) => {
							const saved = storeDoc.entries[meta.id]
							return {
								id: meta.id,
								cachePath: saved?.cachePath ?? meta.cachePath,
								...(meta.volume !== undefined ? { volume: meta.volume } : {}),
								...(meta.chapter !== undefined
									? { chapter: meta.chapter }
									: {}),
								...(meta.paragraph !== undefined
									? { paragraph: meta.paragraph }
									: {}),
								decision: saved?.decision ?? 'pending',
								...(saved?.category ? { category: saved.category } : {}),
								...(saved?.targetEntityId
									? { targetEntityId: saved.targetEntityId }
									: {}),
								...(saved?.chapterId ? { chapterId: saved.chapterId } : {}),
								...(saved?.note ? { note: saved.note } : {}),
							}
						},
					)
					for (const [id, saved] of Object.entries(storeDoc.entries)) {
						if (items.some((item) => item.id === id)) continue
						items.push({
							id,
							...(saved.cachePath ? { cachePath: saved.cachePath } : {}),
							decision: saved.decision,
							...(saved.category ? { category: saved.category } : {}),
							...(saved.targetEntityId
								? { targetEntityId: saved.targetEntityId }
								: {}),
							...(saved.chapterId ? { chapterId: saved.chapterId } : {}),
							...(saved.note ? { note: saved.note } : {}),
						})
					}

					const text =
						items.length === 0
							? '当前作品暂无已导入的原作插图。'
							: [
									`共找到 ${items.length} 张原作插图：`,
									...items.map((item) => {
										const statusLabel =
											item.decision === 'keep'
												? '已保留'
												: item.decision === 'reject'
													? '已淘汰'
													: '待筛选'
										const extra = [
											item.category
												? `分类=${ILLUSTRATION_CATEGORY_LABELS[item.category] ?? item.category}`
												: undefined,
											item.targetEntityId
												? `关联=${item.targetEntityId}`
												: undefined,
											item.chapterId ? `章节=${item.chapterId}` : undefined,
										]
											.filter(Boolean)
											.join('，')
										return `- ${item.id}（${statusLabel}${extra ? `，${extra}` : ''}）`
									}),
								].join('\n')

					return {
						content: [{ type: 'text', text }],
						details: {
							ok: true,
							action: 'list',
							illustrations: items,
						},
					}
				}

				if (!params.illustrationId) {
					const msg = '筛选或指派插图时必须提供插图编号。'
					return errorResult(msg, {
						ok: false,
						action: params.action,
						errorMessage: msg,
					})
				}

				const knownMeta = reportIllustrations.find(
					(item) => item.id === params.illustrationId,
				)
				if (
					reportIllustrations.length > 0 &&
					!knownMeta &&
					!storeDoc.entries[params.illustrationId]
				) {
					const msg = '找不到指定的原作插图，请先使用列表操作核对编号。'
					return errorResult(msg, {
						ok: false,
						action: params.action,
						errorMessage: msg,
					})
				}

				const decision: IllustrationDecision =
					params.decision ?? (params.action === 'reject' ? 'reject' : 'keep')
				const previousStore: ScreeningStoreDocument = {
					formatVersion: storeDoc.formatVersion,
					entries: { ...storeDoc.entries },
				}
				const nextEntry: IllustrationScreeningEntry = {
					illustrationId: params.illustrationId,
					...(knownMeta?.cachePath ? { cachePath: knownMeta.cachePath } : {}),
					decision,
					...(params.category ? { category: params.category } : {}),
					...(params.targetEntityId
						? { targetEntityId: params.targetEntityId }
						: {}),
					...(params.chapterId ? { chapterId: params.chapterId } : {}),
					...(params.note ? { note: params.note } : {}),
					updatedAt: Date.now(),
				}
				const nextStore: ScreeningStoreDocument = {
					formatVersion,
					entries: {
						...storeDoc.entries,
						[params.illustrationId]: nextEntry,
					},
				}

				const targetEntityId = params.targetEntityId
				const targetEntityName = targetEntityId
					? await resolveInheritedBible(ctx.project, {
							level: 'work',
							volumeId: ctx.volumeId,
							workId: ctx.workId,
						}).then(
							(bible) =>
								bible.character.find((e) => e.id === targetEntityId)?.name ??
								bible.location.find((e) => e.id === targetEntityId)?.name ??
								assetCardLabel(
									targetEntityId,
									assetCardLabelNamesFromBible(bible),
								),
						)
					: undefined

				signal?.throwIfAborted()
				// 先写筛选文件（可中止的异步写），再一次性完成同步数据库变更；
				// 若中止发生在文件写入之后，先还原文件内容再抛出，避免半成品状态。
				let storeWritten = false
				try {
					await ctx.project.writeFile(
						screeningFilePath(ctx.volumeId, ctx.workId),
						`${JSON.stringify(nextStore, null, 2)}\n`,
						signal,
					)
					storeWritten = true
					signal?.throwIfAborted()
				} catch (error) {
					if (storeWritten) {
						await ctx.project
							.writeFile(
								screeningFilePath(ctx.volumeId, ctx.workId),
								`${JSON.stringify(previousStore, null, 2)}\n`,
							)
							.catch(() => {})
					}
					throw error
				}

				const workRevision = ctx.project.store.bumpWorkRevision(ctx.workId)
				const actionLabel = decision === 'keep' ? '保留并归类' : '淘汰'
				const summaryText = `已将 1 张原作插图标记为${actionLabel}${targetEntityName ? `（关联对象：${targetEntityName}）` : ''}。`
				const { proposal } = recordExecutedAction(ctx.project, {
					workId: ctx.workId,
					sessionId: ctx.sessionId,
					actionKind: `source_screen_illustrations:${params.action}`,
					targetKind: 'work',
					targetId: ctx.workId,
					targetRevision: workRevision,
					title: '筛选原作插图',
					summary: summaryText,
					change: {
						kind: 'text',
						before:
							storeDoc.entries[params.illustrationId]?.decision === 'keep'
								? '保留并归类'
								: storeDoc.entries[params.illustrationId]?.decision === 'reject'
									? '淘汰'
									: '待筛选',
						after: actionLabel,
					},
				})

				return {
					content: [{ type: 'text', text: summaryText }],
					details: {
						ok: true,
						action: params.action,
						updatedEntry: nextEntry,
						...(targetEntityName ? { targetEntityName } : {}),
						proposalId: proposal.proposalId,
						workRevision,
					},
				}
			} catch (error) {
				const msg = translateSourceError(
					error,
					'处理原作插图筛选请求失败，请重试。',
				)
				return errorResult(msg, {
					ok: false,
					action: params.action,
					errorMessage: msg,
				})
			}
		},
		present(_args, result, context) {
			if (context.status === 'running' && !result) {
				return {
					kind: 'tool_result',
					status: 'running',
					title: '筛选原作插图',
					summary: '正在读取或更新原作插图筛选状态…',
				}
			}
			const details = result?.details
			if (context.status === 'error' || result?.isError || !details?.ok) {
				return errorCard(
					'插图筛选失败',
					details?.errorMessage ?? '无法处理原作插图筛选操作。',
				)
			}
			if (details.action === 'list') {
				const list = details.illustrations ?? []
				const kept = list.filter((i) => i.decision === 'keep').length
				const rejected = list.filter((i) => i.decision === 'reject').length
				const pending = list.filter((i) => i.decision === 'pending').length
				return {
					kind: 'tool_result',
					status: 'success',
					title: '原作插图清单',
					summary: `共 ${list.length} 张原作插图（保留 ${kept} / 淘汰 ${rejected} / 待筛选 ${pending}）。`,
					fields: [
						{ label: '总数', value: `${list.length} 张` },
						{
							label: '状态分布',
							value: `保留 ${kept} / 淘汰 ${rejected} / 待定 ${pending}`,
						},
					],
				}
			}
			const updated = details.updatedEntry
			return {
				cardId: details.proposalId,
				kind: 'proposal',
				status: 'success',
				title: '已更新插图筛选结果',
				summary: sanitizeCardText(
					`该原作插图已标记为${updated?.decision === 'reject' ? '淘汰' : '保留'}。`,
				),
				fields: [
					{
						label: '筛选结论',
						value: updated?.decision === 'reject' ? '淘汰' : '保留',
					},
					...(updated?.category
						? [
								{
									label: '用途分类',
									value: sanitizeCardText(
										ILLUSTRATION_CATEGORY_LABELS[updated.category] ??
											'其他参考',
									),
								},
							]
						: []),
					...(details.targetEntityName
						? [
								{
									label: '关联设定',
									value: sanitizeCardText(details.targetEntityName),
								},
							]
						: []),
				],
			}
		},
	})
	return sourceScreenIllustrationsTool
}
