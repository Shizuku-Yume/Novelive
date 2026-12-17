import {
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
	assetCardLabel,
	listAssetCandidates,
	resolveInheritedAssetRegistry,
} from '../../../domain/assets'
import {
	ASSET_KINDS,
	ASSET_STATUSES,
	type AssetRecord,
	type AssetStatus,
} from '../../../domain/project'
import { artError } from './errors'
import { workScope } from './helpers'
import {
	ASSET_KIND_LABELS,
	ASSET_STATUS_LABELS,
	SCOPE_LEVEL_LABELS,
} from './labels'
import type { ArtToolsContext, CrewStyleSummary } from './types'

const assetsReadSchema = obj({
	action: oneOf(['list', 'search', 'list_candidates', 'list_styles'] as const),
	assetId: opt(str({ minLength: 1 })),
	kind: opt(oneOf(ASSET_KINDS)),
	status: opt(oneOf(ASSET_STATUSES)),
	query: opt(str()),
	limit: opt(int({ minimum: 1, maximum: 100 })),
})

type AssetsReadArgs = Static<typeof assetsReadSchema>

interface AssetsReadDetails {
	action: AssetsReadArgs['action']
	assets: AssetRecord[]
	styles?: CrewStyleSummary[]
	candidates?: AssetCandidate[]
	registryMatches: Array<{
		id: string
		type: string
		status: string
		provenance: string
	}>
	errorMessage?: string
}

export function createAssetsReadTool(ctx: ArtToolsContext) {
	const assetsRead = defineCrewTool<typeof assetsReadSchema, AssetsReadDetails>(
		{
			name: 'assets_read',
			label: '查询美术资产',
			description:
				'查询当前作品及继承资产库中的立绘、背景、CG 清单与当前状态。用 list_styles 查看应用画风库，可按名称搜索。',
			parameters: assetsReadSchema,
			executionMode: 'parallel',
			replay: 'safe',
			async execute(_toolCallId, params: AssetsReadArgs) {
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
				if (params.action === 'list_candidates') {
					const candidates = params.assetId
						? listAssetCandidates(
								ctx.project,
								ctx.workId,
								params.assetId,
							).filter((candidate) => candidate.state === 'pending')
						: ctx.project.store
								.listAssets(ctx.workId, {
									...(params.kind ? { kind: params.kind } : {}),
								})
								.flatMap((asset) =>
									listAssetCandidates(
										ctx.project,
										ctx.workId,
										asset.assetId,
									).filter((candidate) => candidate.state === 'pending'),
								)
								.slice(0, limit)
					const text =
						candidates.length === 0
							? '没有待核对候选图。'
							: params.assetId
								? candidates
										.map((candidate) => `候选图 ${candidate.candidateId}`)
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
				const allAssets = ctx.project.store.listAssets(ctx.workId, {
					...(params.kind ? { kind: params.kind } : {}),
					...(params.status ? { status: params.status } : {}),
				})
				const needle = params.query?.trim().toLowerCase() ?? ''
				const filtered =
					params.action === 'search' && needle.length > 0
						? allAssets
								.filter((asset) => {
									const desc =
										typeof asset.metadata.description === 'string'
											? asset.metadata.description.toLowerCase()
											: ''
									return (
										asset.assetId.toLowerCase().includes(needle) ||
										desc.includes(needle)
									)
								})
								.slice(0, limit)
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
						if (params.action === 'search' && needle.length > 0) {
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
									return `${idx + 1}. ${asset.assetId}（${ASSET_KIND_LABELS[asset.kind]}｜${ASSET_STATUS_LABELS[asset.status]}${candidateSuffix}）`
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
				if (result.details.action === 'list_candidates') {
					return {
						kind: 'tool_result',
						status: 'success',
						title: '待核对候选图',
						summary: `共有 ${result.details.candidates?.length ?? 0} 张待核对候选图。`,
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
												.map((item) => assetCardLabel(item.assetId))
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
