import { hash } from 'node:crypto'
import type { ImageContent, TextContent } from '@earendil-works/pi-ai'
import { int, obj, oneOf, opt, str } from '@earendil-works/pi-schema'
import { formatVersion } from '@novelive/format/model'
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
import {
	applyArchivistScreening,
	illustrationFiles,
} from '../../../domain/gates'
import { prepareLlmImage } from '../../../models'
import {
	clampInt,
	errorCard,
	errorResult,
	normalizeOffset,
	readOptionalText,
	translateSourceError,
} from './helpers'
import type {
	IllustrationCategory,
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

const pageSize = 4

type ImageReceipt = {
	item: IllustrationListItem
	cachePath: string
	visualDigest: string
	previewDigest: string
	imageIndex: number
}

const sourceScreenIllustrationsParams = obj({
	action: oneOf(['list', 'assign', 'reject']),
	offset: opt(int({ minimum: 0 })),
	limit: opt(int({ minimum: 1, maximum: pageSize })),
	illustrationId: opt(str({ minLength: 1 })),
	decision: opt(oneOf(['keep', 'reject'])),
	category: opt(oneOf(['character', 'location', 'cg', 'style', 'other'])),
	targetEntityId: opt(str({ minLength: 1 })),
	chapterId: opt(str({ minLength: 1 })),
	note: opt(str()),
})

export function createSourceScreenIllustrationsTool(ctx: SourceToolsContext) {
	const { project, workId, volumeId } = ctx
	const path = screeningFilePath(volumeId, workId)
	const pages = new Map<string, ImageReceipt[]>()
	const visible = new Map<string, ImageReceipt>()
	let vision = false

	const sourceScreenIllustrationsTool = defineCrewTool<
		typeof sourceScreenIllustrationsParams,
		SourceScreenIllustrationsDetails
	>({
		name: 'source_screen_illustrations',
		label: '筛选原作插图',
		description:
			'list 按当前章节列出原图（offset 从 0 开始，每页最多 4 张；传 illustrationId 可单独复看）。看完一页，下一轮同时发出本页多条 assign（保留归类）或 reject（淘汰）调用，每条指定一个已看编号，不必逐张重读清单。不凭顺序、标题或旧描述猜图；无视觉、缺图或无法判断就留待人工核对。',
		parameters: sourceScreenIllustrationsParams,
		executionMode: 'sequential',
		replay: 'never',
		onModelInput(supportsImages, results) {
			vision = supportsImages
			visible.clear()
			if (!vision) return
			// 同批 list + assign 还未把图片送入下一次请求。仅认本工具实际发出、
			// 仍在当前视觉请求中的图，不能拿另一个会话或只剩文字的旧清单作依据。
			for (const { toolCallId, content } of results) {
				const page = pages.get(toolCallId)
				if (!page) continue
				for (const receipt of page) {
					const label = content[receipt.imageIndex - 1]
					const block = content[receipt.imageIndex]
					if (
						label?.type === 'text' &&
						label.text.includes(`illustrationId=${receipt.item.id}，`) &&
						block?.type === 'image' &&
						hash('sha256', block.data) === receipt.previewDigest
					)
						visible.set(receipt.item.id, receipt)
				}
			}
		},
		async execute(toolCallId, params, signal) {
			const fail = (message: string) =>
				errorResult<SourceScreenIllustrationsDetails>(message, {
					ok: false,
					action: params.action,
					errorMessage: message,
				})
			try {
				signal?.throwIfAborted()
				const id = params.illustrationId
				if (params.action === 'list') {
					const files = illustrationFiles(project, workId)
					const file = id ? files.get(id) : undefined
					if (id && !file) return fail('本作品没有该原图，请重新读取插图清单。')
					const offset = file ? 0 : normalizeOffset(params.offset)
					const limit = clampInt(params.limit, pageSize, pageSize)
					const page = file
						? [file]
						: [...files.values()].slice(offset, offset + limit)
					const end = offset + page.length
					const nextOffset = !file && end < files.size ? end : undefined
					const items: IllustrationListItem[] = []
					const receipts: ImageReceipt[] = []
					const content: (TextContent | ImageContent)[] = [
						{
							type: 'text',
							text: [
								`共 ${files.size} 张原作插图，本页 ${page.length} 张。`,
								vision
									? '下列图号按本页实际附图顺序编号，逐一对照稳定编号。下一轮可同时提交本页多个图号的独立判断，不必重读。未见图或画面证据不足，留待创作者核对，不得猜测。'
									: '当前模型不支持视觉，未发送图片。请停止筛选，留待创作者核对，禁止推测内容。',
								nextOffset !== undefined ? `下一页 offset=${nextOffset}。` : '',
							].join(''),
						},
					]
					for (const {
						source,
						cachePath,
						chapterTitle,
						paragraphId,
						inOutline,
						visualDigest,
					} of page) {
						const { illustrationId, volumeId, chapterId, keep, screenedBy } =
							source
						const item: IllustrationListItem = {
							id: illustrationId,
							volumeId,
							chapterId,
							chapterTitle,
							paragraphId,
							decision: screenedBy ? (keep ? 'keep' : 'reject') : 'pending',
							screenedBy,
						}
						items.push(item)
						let image: ImageContent | undefined
						if (vision) {
							signal?.throwIfAborted()
							try {
								const original = await project.readFile(cachePath)
								const digest = hash('sha256', original)
								if (visualDigest && visualDigest !== digest) {
									item.screenedBy = undefined
									item.decision = 'pending'
								}
								const prepared = await prepareLlmImage(original, {
									maxEdge: 1024,
									maxBytes: 256 * 1024,
								})
								image = {
									type: 'image',
									mimeType: prepared.mimeType,
									data: prepared.bytes.toString('base64'),
								}
								item.imageNumber = receipts.length + 1
								receipts.push({
									item,
									cachePath,
									visualDigest: digest,
									previewDigest: hash('sha256', image.data),
									imageIndex: content.length + 1,
								})
							} catch (error) {
								item.problem = translateSourceError(
									error,
									'原图无法读取，请核对文件。',
								)
							}
						}
						const position = chapterId
							? `${volumeId} / ${chapterId}「${chapterTitle}」 / ${paragraphId}${inOutline ? '' : '（未参与改编）'}`
							: '无原段位置'
						const status =
							item.screenedBy === 'user'
								? '创作者已核对，不得覆盖'
								: item.screenedBy === 'archivist'
									? '已看图筛选'
									: '待核对'
						content.push({
							type: 'text',
							text: `${item.imageNumber ? `附图 ${item.imageNumber}` : '无附图'}：illustrationId=${illustrationId}，${position}，${status}。${item.problem ?? ''}`,
						})
						if (image) content.push(image)
					}
					signal?.throwIfAborted()
					pages.set(toolCallId, receipts)
					return {
						content,
						details: {
							ok: true,
							action: 'list',
							illustrations: items,
							total: files.size,
							nextOffset,
							vision,
						},
					}
				}
				if (!id) return fail('筛选原图时必须提供插图编号。')
				if (!vision) return fail('当前模型不支持视觉，不能替创作者筛选原图。')
				const receipt = visible.get(id)
				if (!receipt)
					return fail(
						'尚未看到这张原图，请先按编号查看，待下一轮看图后再决定。',
					)
				if (receipt.item.screenedBy === 'user')
					return fail('创作者已核对该图，资料员不能覆盖其选择。')
				if (params.chapterId && params.chapterId !== receipt.item.chapterId)
					return fail('指定的章节与原图实际位置不符，请重新查看该图。')
				if (params.action === 'reject' && params.decision === 'keep')
					return fail('淘汰与保留不能同时提交。')
				const decision =
					params.decision ?? (params.action === 'reject' ? 'reject' : 'keep')
				const targetEntityId = params.targetEntityId
				const targetEntityName = targetEntityId
					? await resolveInheritedBible(project, {
							level: 'work',
							volumeId,
							workId,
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
				const entry: IllustrationScreeningEntry = {
					illustrationId: id,
					cachePath: receipt.cachePath,
					visualDigest: receipt.visualDigest,
					decision,
					category: params.category,
					targetEntityId,
					chapterId: receipt.item.chapterId,
					note: params.note,
					updatedAt: Date.now(),
				}
				const actionLabel = decision === 'keep' ? '保留并归类' : '淘汰'
				const summaryText = `已将 1 张原作插图标记为${actionLabel}${targetEntityName ? `（关联对象：${targetEntityName}）` : ''}。`
				const result = await project.locks.withLock(path, async () => {
					const raw = await readOptionalText(project, path)
					const store: ScreeningStoreDocument =
						raw === undefined ? { formatVersion, entries: {} } : JSON.parse(raw)
					if (
						!store.entries ||
						typeof store.entries !== 'object' ||
						Array.isArray(store.entries)
					)
						throw new Error('原图筛选记录损坏，未覆盖原文件。')
					const original = await project.readFile(receipt.cachePath)
					if (hash('sha256', original) !== receipt.visualDigest)
						throw new Error('原图已变更，请重新查看后再筛选。')
					store.entries[id] = entry
					return project.withFileRollback(signal, async (files) => {
						await files.writeFile(path, `${JSON.stringify(store, null, 2)}\n`)
						return project.store.runInTransaction(() => {
							const filesById = illustrationFiles(project, workId)
							const current = filesById.get(id)
							if (
								!current ||
								current.cachePath !== receipt.cachePath ||
								current.source.chapterId !== receipt.item.chapterId ||
								current.source.volumeId !== receipt.item.volumeId ||
								current.paragraphId !== receipt.item.paragraphId ||
								current.source.screenedBy === 'user'
							)
								throw new Error('原图归属或人工取舍已变化，请重新核对。')
							applyArchivistScreening(
								project,
								workId,
								{ [id]: entry },
								filesById,
							)
							const workRevision = project.store.bumpWorkRevision(workId)
							const { proposal } = recordExecutedAction(project, {
								workId,
								sessionId: ctx.sessionId,
								actionKind: `source_screen_illustrations:${params.action}`,
								targetKind: 'work',
								targetId: workId,
								targetRevision: workRevision,
								title: '筛选原作插图',
								summary: summaryText,
								change: {
									kind: 'text',
									before: current.source.screenedBy
										? current.source.keep
											? '保留并归类'
											: '淘汰'
										: '待筛选',
									after: actionLabel,
								},
							})
							return { proposalId: proposal.proposalId, workRevision }
						})
					})
				})
				return {
					content: [{ type: 'text', text: summaryText }],
					details: {
						ok: true,
						action: params.action,
						updatedEntry: entry,
						targetEntityName,
						...result,
					},
				}
			} catch (error) {
				return fail(
					translateSourceError(error, '处理原作插图筛选请求失败，请重试。'),
				)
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
				const failed = list.filter((i) => i.problem)
				const shown = list.filter((i) => i.imageNumber).length
				return {
					kind: 'tool_result',
					status: failed.length || !details.vision ? 'warning' : 'success',
					title: '原作插图清单',
					summary: `共 ${details.total ?? list.length} 张原作插图，本页 ${list.length} 张。${details.vision ? `附图 ${shown} 张。` : '当前模型不支持视觉，留待人工核对。'}`,
					fields: failed.map((item) => ({
						label: sanitizeCardText(item.chapterTitle ?? '原图'),
						value: sanitizeCardText(item.problem ?? ''),
					})),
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
										ILLUSTRATION_CATEGORY_LABELS[updated.category],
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
