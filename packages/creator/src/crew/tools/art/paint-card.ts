import {
	type CrewTool,
	sanitizeCardText,
	toolFailure,
	type UiCard,
} from '../../../agent-runtime'
import {
	assetCandidateDisplayLabel,
	workAssetLabel,
} from '../../../domain/assets'
import type { artPaintSchema } from './paint-schema'
import type { ArtPaintDetails, ArtToolsContext } from './types'

export function paintPresenter(
	ctx: ArtToolsContext,
	label: string,
): CrewTool<typeof artPaintSchema, ArtPaintDetails>['present'] {
	return (args, result, context) => {
		const details = result?.details
		const assetId = details?.assetId ?? ctx.paintAssetId ?? args.assetId
		if (context.status === 'error' || result?.isError) {
			const card: UiCard = {
				kind: 'asset_preview',
				status: details?.desensitizationRequired ? 'warning' : 'error',
				title: details?.desensitizationRequired
					? '内容审核没有通过'
					: details?.requestUncertain
						? '未收到绘图结果'
						: details?.localDeliveryPending
							? '绘图结果待处理'
							: '资产绘制未通过',
				summary: sanitizeCardText(
					details?.errorMessage ?? '出图或技术校验未能完成。',
				),
				assetIds: [assetId],
				...(details?.versionId ? { candidateIds: [details.versionId] } : {}),
				fields: [
					{
						label: '资产',
						value: workAssetLabel(ctx.project, ctx.workId, assetId),
					},
					...(details?.unsupported
						? [{ label: '模型能力', value: '当前模型不支持透明底通道' }]
						: []),
				],
			}
			if (details?.imageFailure) {
				card.error = {
					...toolFailure(label, card, args, result),
					...details.imageFailure,
				}
			}
			return card
		}

		if (!details) {
			return {
				kind: 'asset_preview',
				status: 'running',
				title: '正在绘制美术资产',
				summary: `正在组装参考图并绘制「${workAssetLabel(ctx.project, ctx.workId, assetId)}」…`,
				assetIds: [assetId],
			}
		}

		const ids =
			details.candidateIds ?? (details.versionId ? [details.versionId] : [])
		const count = ids.length > 1 ? `${ids.length} 张` : '一张'
		const name =
			details.assetLabel ??
			workAssetLabel(ctx.project, ctx.workId, details.assetId)
		return {
			kind: 'asset_preview',
			status: 'success',
			title: `画好${count}候选`,
			summary: `资产「${name}」新画了${count}。${details.usedIn?.length ? `采用后会一起换掉${details.usedIn.join('、')}里的这张图。` : ''}`,
			assetIds: [details.assetId],
			candidateIds: ids,
			fields: [
				{ label: '资产', value: name },
				{
					label: '画布尺寸',
					value:
						details.width && details.height
							? `${details.width} × ${details.height}`
							: '默认尺寸',
				},
				{ label: '技术校验', value: '通过' },
				{
					label: '候选版本',
					value: assetCandidateDisplayLabel(
						ctx.project,
						ctx.workId,
						details.assetId,
						details.versionId,
					),
				},
				...(details.droppedReferences?.length
					? [
							{
								label: '省略的参考图',
								value: details.droppedReferences.join('、'),
							},
						]
					: []),
			],
		}
	}
}
