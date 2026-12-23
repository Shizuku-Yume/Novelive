import { bool, obj, opt, str } from '@earendil-works/pi-schema'
import { defineCrewTool } from '../../../agent-runtime'
import {
	listAssetCandidates,
	rejectCandidateByUser,
	workAssetLabel,
} from '../../../domain/assets'
import { artError } from './errors'
import type { ArtToolsContext } from './types'
import { usageNote } from './usage-note'

const schema = obj({
	assetId: str({ minLength: 1 }),
	candidateId: opt(
		str({
			minLength: 1,
			description: '不填时指最新画好的那张。',
		}),
	),
	discard: opt(
		bool({ description: '创作者说不要这张时填 true：放弃它，继续用原来的。' }),
	),
})

export interface AssetsAdoptDetails {
	assetId: string
	versionId?: string
	staleAssetIds?: string[]
	discarded?: boolean
	errorMessage?: string
}

/** 创作者在对话里说“就用这张”，与点「采用这张」走同一条写入。 */
export function createAssetsAdoptTool(ctx: ArtToolsContext) {
	const label = (id: string) => workAssetLabel(ctx.project, ctx.workId, id)
	const list = (ids: readonly string[]) =>
		ids.map((id) => `${label(id)}（${id}）`).join('、')
	/** 同一造型的表情必须跟着换，否则游玩时一换表情衣服就变回去；别的图由创作者定。 */
	const staleNote = (ids: readonly string[]) => {
		const { faces = [], others = [] } = Object.groupBy(ids, (id) =>
			ctx.project.store.getAsset(ctx.workId, id)?.kind === 'expression'
				? 'faces'
				: 'others',
		)
		return [
			faces.length > 0 &&
				`这套造型的 ${faces.length} 张表情还是旧样子，游玩时一换表情就会变回去：${list(faces)}。现在就用 art_paint 逐张照新图重画并采用（不填 change），全部换完再回复。`,
			others.length > 2
				? `还有 ${others.length} 张是照旧图画的。创作者已经要求一起换的，直接用 workflow_dispatch 的 repaint 一起重画；没提到的，问一句要不要重画。`
				: others.length > 0 &&
					`还有 ${others.length} 张是照旧图画的：${list(others)}。创作者已经要求一起换的，直接逐张调用 art_paint 重画；没提到的，问一句要不要按新图重画。`,
		]
			.filter(Boolean)
			.map((line) => `\n${line}`)
			.join('')
	}
	return defineCrewTool<typeof schema, AssetsAdoptDetails>({
		name: 'assets_adopt',
		label: '采用候选图',
		description:
			'把一张候选图换成正在使用的图，或放弃它。创作者说「就用这张」「换成新的」或「这张不要」时直接调用；没有表态时不要替对方选。',
		parameters: schema,
		executionMode: 'sequential',
		replay: 'never',
		async execute(_toolCallId, { assetId, candidateId, discard }) {
			const candidates = listAssetCandidates(ctx.project, ctx.workId, assetId)
			const chosen = candidateId
				? candidates.find((c) => c.candidateId === candidateId)
				: (candidates.findLast((c) => c.state === 'pending') ??
					(discard
						? undefined
						: (candidates.findLast((c) => c.state === 'adopted') ??
							candidates.at(-1))))
			if (!chosen || !ctx.adoptCandidate)
				return artError<AssetsAdoptDetails>(
					chosen
						? '当前会话不能更换正在使用的图。'
						: `「${label(assetId)}」没有${discard ? '待选' : '可以采用'}的候选图。`,
					{ assetId },
				)
			if (discard && chosen.state !== 'adopted') {
				rejectCandidateByUser(ctx.project, {
					workId: ctx.workId,
					assetId,
					candidateId: chosen.candidateId,
				})
				return {
					content: [{ type: 'text', text: '已放弃这张，正在用的图没有变。' }],
					details: {
						assetId,
						versionId: chosen.candidateId,
						discarded: true,
					},
				}
			}
			if (chosen.state === 'adopted')
				return {
					content: [
						{
							type: 'text',
							text: discard
								? '这张正在用。要换回以前的图，先用 assets_read 的 list_candidates 找到那张，再采用它。'
								: '这张已经在用了。',
						},
					],
					details: { assetId, versionId: chosen.candidateId },
				}
			const { staleDependentAssetIds } = await ctx.adoptCandidate(
				assetId,
				chosen.candidateId,
			)
			const { usedIn, unused } = usageNote(ctx, assetId)
			return {
				content: [
					{
						type: 'text',
						text: `已采用「${label(assetId)}」的新图${usedIn.length ? '，游玩和预览都已换上。' : `。${unused || '还没有场次用到它。'}`}${staleNote(
							staleDependentAssetIds,
						)}`,
					},
				],
				details: {
					assetId,
					versionId: chosen.candidateId,
					staleAssetIds: staleDependentAssetIds,
				},
			}
		},
		present(args, result, { status }) {
			return {
				kind: 'tool_result',
				status: status === 'error' || result?.isError ? 'error' : status,
				title: '采用候选图',
				summary:
					result?.details?.errorMessage ??
					(args.discard
						? `「${label(args.assetId)}」的新图已放弃。`
						: `「${label(args.assetId)}」已换上。`),
			}
		},
	})
}
