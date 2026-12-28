import { hash } from 'node:crypto'
import {
	arr,
	int,
	obj,
	oneOf,
	opt,
	type Static,
	str,
} from '@earendil-works/pi-schema'
import type { ProjectScope } from '@novelive/format/model'
import { defineCrewTool, sanitizeCardText } from '../../../agent-runtime'
import {
	type AssetCandidate,
	candidateNumbers,
	contentRefForBytes,
	getAssetCandidate,
	listAssetCandidates,
	resolveInheritedAssetRegistry,
	workAssetLabel,
} from '../../../domain/assets'
import {
	type OriginalPicture,
	originalCatalog,
	originalSheet,
	SHEET_SIZE,
} from '../../../domain/illustrations'
import {
	ASSET_KINDS,
	ASSET_STATUSES,
	type AssetRecord,
	type AssetStatus,
} from '../../../domain/project'
import { prepareLlmImage } from '../../../models'
import { artError } from './errors'
import { readOptionalProjectBytes, workScope } from './helpers'
import {
	ASSET_KIND_LABELS,
	ASSET_STATUS_LABELS,
	SCOPE_LEVEL_LABELS,
} from './labels'
import type { ArtToolsContext, CrewStyleSummary } from './types'

const MAX_LOOK = 4

const assetsReadSchema = obj({
	action: oneOf([
		'list',
		'search',
		'look',
		'originals',
		'list_candidates',
		'list_styles',
	] as const),
	ids: opt(
		arr(str({ minLength: 1 }), {
			maxItems: MAX_LOOK,
			description: `look 用：要看的素材编号、候选图编号或原书插图编号（如「原图3」），最多 ${MAX_LOOK} 张。`,
		}),
	),
	assetId: opt(str({ minLength: 1 })),
	kind: opt(oneOf(ASSET_KINDS)),
	status: opt(oneOf(ASSET_STATUSES)),
	query: opt(str({ description: '按编号、名称或描述里的字查找。' })),
	limit: opt(int({ minimum: 1, maximum: 100 })),
	offset: opt(int({ minimum: 0, description: 'originals 翻页用。' })),
})

type AssetsReadArgs = Static<typeof assetsReadSchema>

interface AssetsReadDetails {
	action: AssetsReadArgs['action']
	assets: AssetRecord[]
	styles?: CrewStyleSummary[]
	candidates?: AssetCandidate[]
	originals?: OriginalPicture[]
	registryMatches: Array<{
		id: string
		type: string
		status: string
		provenance: string
	}>
	errorMessage?: string
}

/** 换下来的图没有验收意见：它是以前用过的那张，随时能换回。 */
function candidateNote({ state, inspectionSummary }: AssetCandidate) {
	return state === 'adopted'
		? '正在用'
		: state === 'pending'
			? '待选'
			: !inspectionSummary
				? '以前用过'
				: inspectionSummary.startsWith('用户放弃')
					? '已放弃'
					: `监修退回：${inspectionSummary}`
}

export function createAssetsReadTool(ctx: ArtToolsContext) {
	let vision = false
	const receipts = new Map<
		string,
		{ assetId: string; contentId: string; index: number; digest: string }[]
	>()
	const look = async (
		toolCallId: string,
		{ ids, assetId, action }: AssetsReadArgs,
	) => {
		const base = { action, assets: [], registryMatches: [] }
		if (!vision)
			return artError<AssetsReadDetails>(
				'当前模型不能看图。请如实告诉创作者，可以在成员设置里换一个能看图的模型。',
				base,
			)
		const { registry } = await resolveInheritedAssetRegistry(
			ctx.project,
			workScope(ctx),
		)
		const seen: {
			label: string
			bytes: Buffer
			asset?: AssetRecord
			candidate?: AssetCandidate
			original?: OriginalPicture
		}[] = []
		const catalog = originalCatalog(ctx.project, ctx.workId)
		const missing: string[] = []
		const broken: string[] = []
		for (const id of ids ?? (assetId ? [assetId] : [])) {
			const original = catalog.find((row) => row.id === id)
			const asset = ctx.project.store.getAsset(ctx.workId, id)
			const candidate = asset ? undefined : getAssetCandidate(ctx.project, id)
			const path =
				original?.path ??
				candidate?.filePath ??
				asset?.currentContent?.path ??
				registry.entries.find((e) => e.id === id && e.status !== 'pending')
					?.path
			const bytes = path && (await readOptionalProjectBytes(ctx.project, path))
			if (!bytes) {
				;(path ? broken : missing).push(id)
				continue
			}
			if (original) {
				seen.push({
					label: `${id}（原书插图${original.chapterTitle ? `，${original.chapterTitle}` : ''}）`,
					bytes,
					original,
				})
				continue
			}
			seen.push({
				label: workAssetLabel(
					ctx.project,
					ctx.workId,
					candidate?.assetId ?? id,
				),
				bytes,
				...(asset ? { asset } : {}),
				...(candidate ? { candidate } : {}),
			})
		}
		const damage = broken.length
			? `图片文件丢失或损坏，重画一张换上就好：${broken.join('、')}`
			: ''
		if (!seen.length)
			return artError<AssetsReadDetails>(
				damage || '这些编号还没有画好的图，先用 list 或 search 查编号。',
				base,
			)
		const images = await Promise.all(
			seen.map(async ({ bytes }) => {
				const image = await prepareLlmImage(bytes, {
					maxEdge: 1024,
					flattenAlpha: true,
					background: '#8c9098',
				})
				return {
					type: 'image' as const,
					mimeType: image.mimeType,
					data: image.bytes.toString('base64'),
				}
			}),
		)
		if (ctx.viewedBackgrounds) {
			receipts.set(
				toolCallId,
				seen.flatMap((item, i) => {
					const { asset, bytes } = item
					if (
						!asset?.currentContent ||
						asset.status !== 'drawn' ||
						(asset.kind !== 'location' && asset.kind !== 'variant')
					)
						return []
					const { contentId } = contentRefForBytes(asset.filePath, bytes)
					if (contentId !== asset.currentContent.contentId) return []
					item.label += `（base=${asset.assetId}，contentId=${contentId}）`
					return [
						{
							assetId: asset.assetId,
							contentId,
							index: i + 1,
							digest: hash('sha256', images[i].data),
						},
					]
				}),
			)
		}
		return {
			content: [
				{
					type: 'text' as const,
					text: `${seen.map(({ label }, i) => `图 ${i + 1}：${label}`).join('\n')}${missing.length ? `\n没有图：${missing.join('、')}` : ''}${damage && `\n${damage}`}\n（立绘的灰底是垫上去的，实际透明。只说看得见的。）`,
				},
				...images,
			],
			details: {
				...base,
				assets: seen.flatMap(({ asset }) => asset ?? []),
				candidates: seen.flatMap(({ candidate }) => candidate ?? []),
				originals: seen.flatMap(({ original }) => original ?? []),
			},
		}
	}
	/** 原书插图：一页拼成一张总览，编号标在每张图左上角。 */
	const originals = async ({ offset = 0 }: AssetsReadArgs) => {
		const all = originalCatalog(ctx.project, ctx.workId)
		const page = all.slice(offset, offset + SHEET_SIZE)
		const next = offset + page.length
		const lines = page.map(({ id, chapterTitle, source }) =>
			[
				id,
				chapterTitle,
				source.note,
				source.screenedBy && !source.keep && '已标为不参考',
			]
				.filter(Boolean)
				.join('｜'),
		)
		const text = !all.length
			? '这本书没有插图。'
			: [
					`原书共有 ${all.length} 张插图，本页 ${page.length} 张。${vision ? '附图是总览，编号标在每张左上角；看细节用 look，照着画就把编号填进 art_paint 的 originals。' : '当前模型不能看图，只能按说明选。'}`,
					...lines,
					next < all.length ? `下一页 offset=${next}。` : '',
				]
					.filter(Boolean)
					.join('\n')
		return {
			content: [
				{ type: 'text' as const, text },
				...(vision && page.length
					? [
							{
								type: 'image' as const,
								mimeType: 'image/jpeg',
								data: (await originalSheet(ctx.project, page)).toString(
									'base64',
								),
							},
						]
					: []),
			],
			details: {
				action: 'originals' as const,
				assets: [],
				registryMatches: [],
				originals: page,
			},
		}
	}
	const assetsRead = defineCrewTool<typeof assetsReadSchema, AssetsReadDetails>(
		{
			name: 'assets_read',
			label: '查询美术资产',
			description:
				'查询当前作品及继承资产库中的立绘、背景、CG 清单与当前状态。look 直接看图：判断像不像、是否一致、哪里画错时用它，不要凭描述猜。originals 看原书自带的插图（总览加编号），创作者提到原书、插图、封面里的样子时先看它。list_candidates 填 assetId 时列出这张图画过的所有版本（含以前用过的），创作者要换回旧图时从中找，再用 assets_adopt 采用。用 list_styles 查看应用画风库，可按名称搜索。',
			parameters: assetsReadSchema,
			executionMode: 'parallel',
			replay: 'safe',
			onModelInput(supportsImages, results) {
				vision = supportsImages
				const visible = ctx.viewedBackgrounds
				visible?.clear()
				if (!vision || !visible) return
				for (const { toolCallId, content } of results) {
					for (const { assetId, contentId, index, digest } of receipts.get(
						toolCallId,
					) ?? []) {
						const label = content[0],
							image = content[index]
						if (
							label?.type === 'text' &&
							label.text.includes(`base=${assetId}，contentId=${contentId}`) &&
							image?.type === 'image' &&
							hash('sha256', image.data) === digest
						)
							visible.set(assetId, contentId)
					}
				}
			},
			async execute(toolCallId, params: AssetsReadArgs) {
				if (params.action === 'look') return look(toolCallId, params)
				if (params.action === 'originals' || params.kind === 'illustration')
					return originals(params)
				const limit = params.limit ?? 30
				if (params.action === 'list_styles') {
					const base = {
						action: params.action,
						assets: [],
						registryMatches: [],
					}
					if (!ctx.listStyles)
						return artError<AssetsReadDetails>('当前无法访问画风库。', base)
					const styles = await ctx.listStyles(params.query?.trim() ?? '', limit)
					const text = styles
						.map(
							(s) =>
								s.name +
								' · ' +
								s.status +
								' · ' +
								s.confirmed +
								' 张已确认样本',
						)
						.join('\n')
					return {
						content: [{ type: 'text', text: text || '没有匹配的画风。' }],
						details: { ...base, styles },
					}
				}
				const needle = params.query?.trim().toLowerCase() ?? ''
				// 同一地点的其他时段登记为 variant，查背景时要一起列出。
				const ofKind = ({ kind, assetId }: AssetRecord) =>
					!params.kind ||
					kind === params.kind ||
					(params.kind === 'location' &&
						kind === 'variant' &&
						assetId.split('/').length === 2)
				const matches = ({
					assetId,
					metadata: { name, description },
				}: AssetRecord) =>
					[assetId, name, description].some(
						(text) =>
							typeof text === 'string' && text.toLowerCase().includes(needle),
					)
				if (params.action === 'list_candidates') {
					const candidates = params.assetId
						? listAssetCandidates(ctx.project, ctx.workId, params.assetId)
								.toReversed()
								.slice(0, limit)
						: ctx.project.store
								.listAssets(ctx.workId)
								.filter((asset) => ofKind(asset) && matches(asset))
								.flatMap((asset) =>
									listAssetCandidates(
										ctx.project,
										ctx.workId,
										asset.assetId,
									).filter((candidate) => candidate.state === 'pending'),
								)
								.slice(0, limit)
					const numbers = params.assetId
						? candidateNumbers(ctx.project, ctx.workId, params.assetId)
						: new Map<string, number>()
					const text =
						candidates.length === 0
							? params.assetId
								? '没有别的候选图。'
								: '没有待核对候选图。'
							: params.assetId
								? candidates
										.map(
											(candidate) =>
												`候选图 ${candidate.candidateId}（候选 ${numbers.get(candidate.candidateId)}，${candidateNote(candidate)}）`,
										)
										.join('\n')
								: candidates
										.map(
											(candidate) =>
												`${candidate.assetId}：候选图 ${candidate.candidateId}`,
										)
										.join('\n')
					return {
						content: [{ type: 'text', text }],
						details: {
							action: 'list_candidates',
							assets: [],
							candidates,
							registryMatches: [],
						},
					}
				}
				const allAssets = ctx.project.store
					.listAssets(ctx.workId, {
						...(params.status ? { status: params.status } : {}),
					})
					.filter(
						(asset) =>
							ofKind(asset) &&
							(!params.assetId ||
								asset.assetId === params.assetId ||
								asset.baseAssetId === params.assetId),
					)
				const filtered =
					needle.length > 0
						? allAssets.filter(matches).slice(0, limit)
						: allAssets.slice(0, limit)

				const inherited = await resolveInheritedAssetRegistry(
					ctx.project,
					workScope(ctx),
				)
				const registryMatches = inherited.registry.entries
					.filter((entry) => {
						if (params.kind && entry.type !== params.kind) {
							return false
						}
						if (params.status && entry.status !== params.status) {
							return false
						}
						if (needle.length > 0) {
							return (
								entry.id.toLowerCase().includes(needle) ||
								entry.aliases.some((alias) =>
									alias.toLowerCase().includes(needle),
								)
							)
						}
						return true
					})
					.slice(0, limit)
					.map((entry) => ({
						id: entry.id,
						type: entry.type,
						status: entry.status,
						provenance: inherited.provenance[entry.id] ?? 'work',
					}))

				const text =
					filtered.length === 0 && registryMatches.length === 0
						? '当前筛选条件下暂无美术资产记录。'
						: filtered
								.map((asset, idx) => {
									const pendingCount = listAssetCandidates(
										ctx.project,
										ctx.workId,
										asset.assetId,
									).filter((c) => c.state === 'pending').length
									const candidateSuffix =
										pendingCount > 0 ? `｜待审候选 ${pendingCount} 张` : ''
									const { name } = asset.metadata
									return `${idx + 1}. ${asset.assetId}（${name ? `${name}｜` : ''}${ASSET_KIND_LABELS[asset.kind]}｜${ASSET_STATUS_LABELS[asset.status]}${candidateSuffix}）`
								})
								.join('\n') ||
							registryMatches
								.map(
									(entry, idx) =>
										`${idx + 1}. ${entry.id}（继承来源：${SCOPE_LEVEL_LABELS[entry.provenance as ProjectScope['level']] ?? '本作品'}｜状态：${ASSET_STATUS_LABELS[entry.status as AssetStatus] ?? entry.status}）`,
								)
								.join('\n')

				return {
					content: [{ type: 'text', text }],
					details: {
						action: params.action,
						assets: filtered,
						registryMatches,
					},
				}
			},
			present(_args, result, context) {
				if (context.status === 'error' || result?.isError) {
					return {
						kind: 'tool_result',
						status: 'error',
						title: '查询美术资产失败',
						summary: sanitizeCardText(
							result?.details?.errorMessage ?? '读取资产清单时发生异常。',
						),
					}
				}
				if (!result?.details) {
					return {
						kind: 'tool_result',
						status: 'running',
						title:
							_args.action === 'list_styles'
								? '正在查询画风库'
								: '正在查询美术资产',
						summary:
							_args.action === 'list_styles'
								? '正在读取画风目录…'
								: '正在检索资产登记表…',
					}
				}
				if (result.details.action === 'list_styles') {
					const styles = result.details.styles ?? []
					return {
						kind: 'tool_result',
						status: 'success',
						title: '画风库',
						summary: `找到 ${styles.length} 种画风。`,
						fields: styles.map((s) => ({ label: s.name, value: s.status })),
					}
				}
				if (result.details.action === 'look')
					return {
						kind: 'tool_result',
						status: 'success',
						title: '看图',
						summary: `看了 ${result.details.assets.length + (result.details.candidates?.length ?? 0) + (result.details.originals?.length ?? 0)} 张图。`,
					}
				if (result.details.action === 'originals')
					return {
						kind: 'tool_result',
						status: 'success',
						title: '原书插图',
						summary: `看了 ${result.details.originals?.length ?? 0} 张原书插图。`,
					}
				if (result.details.action === 'list_candidates') {
					return {
						kind: 'tool_result',
						status: 'success',
						title: '画过的候选图',
						summary: `共有 ${result.details.candidates?.length ?? 0} 张候选图。`,
					}
				}
				const { assets, registryMatches } = result.details
				return {
					kind: 'tool_result',
					status: 'success',
					title: '美术资产清单',
					summary: `命中 ${assets.length} 条本地资产记录，继承库匹配 ${registryMatches.length} 条。`,
					fields: [
						{ label: '本地资产数', value: `${assets.length} 项` },
						{ label: '继承登记数', value: `${registryMatches.length} 项` },
						...(assets.length > 0
							? [
									{
										label: '资产示例',
										value: sanitizeCardText(
											assets
												.slice(0, 4)
												.map((item) =>
													workAssetLabel(ctx.project, ctx.workId, item.assetId),
												)
												.join('、'),
										),
									},
								]
							: []),
					],
				}
			},
		},
	)
	return assetsRead
}
