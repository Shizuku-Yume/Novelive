import { int, obj, str } from '@earendil-works/pi-schema'
import { validLocalEdit } from '../../../domain/assets'
import type { AssetRecord } from '../../../domain/project'
import type { PlannedAssetInputItem } from './types'

export const localEditSchema = obj(
	{
		contentId: str({
			minLength: 1,
			description: '照抄 assets_read look 返回的正式背景 contentId。',
		}),
		x: int({ minimum: 0, maximum: 999 }),
		y: int({ minimum: 0, maximum: 999 }),
		width: int({ minimum: 1, maximum: 1000 }),
		height: int({ minimum: 1, maximum: 1000 }),
		change: str({ minLength: 1 }),
	},
	{
		description:
			'仅 variant：先用 assets_read look 看过同地点的已定稿 base，能准确定位才填。左上角 x、y 和宽高均为整图的千分数，框内留足边距；change 写明道具如何变化。只重画框内，另用新编号。',
	},
)

/** 选区只属于这一版背景。别把换图前框定的位置用在新构图上。 */
export function validateLocalEdits(
	plans: readonly PlannedAssetInputItem[],
	records: readonly AssetRecord[],
	visible: ReadonlyMap<string, string> | undefined,
	errors: string[],
) {
	for (const asset of plans) {
		if (!asset.localEdit) continue
		const base = records.find((record) => record.assetId === asset.base)
		if (
			asset.kind !== 'variant' ||
			!base?.currentContent ||
			base.status !== 'drawn' ||
			(base.kind !== 'location' && base.kind !== 'variant') ||
			base.assetId.split('/')[0] !== asset.id.split('/')[0] ||
			records.some((record) => record.assetId === asset.id) ||
			plans.some((other) => other !== asset && other.id === asset.id) ||
			!validLocalEdit(asset.localEdit)
		) {
			errors.push(
				`「${asset.id}」局部变化须用同地点已定稿背景作 base，另起 variant 编号，写明变化并框定不越界的局部范围。`,
			)
		} else if (
			visible?.get(base.assetId) !== base.currentContent.contentId ||
			asset.localEdit.contentId !== base.currentContent.contentId
		) {
			errors.push(
				`请先用 assets_read look 查看「${base.assetId}」的当前正式图，再按图框定范围并填写对应的 contentId。`,
			)
		}
	}
}
