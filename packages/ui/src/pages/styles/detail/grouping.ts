import type { StyleReferenceDto } from '@novelive/creator/contract'

/**
 * 参考图/样本的分组与排序规则，集中在纯函数里便于核对：
 * - 参考图按 assetType 分组（立绘/场景/CG），黑白图仍归原组但带黑白标记；
 * - 样本按用途分 男/女/场景/CG 四组，组内按发色深浅排（槽位键 sprite-<gender>-<dark|light|vivid>）。
 */

export type SampleGroupKey = 'male' | 'female' | 'scene' | 'cg'

export const assetTypeOrder = ['sprite', 'scene', 'cg'] as const
export const sampleGroupOrder: readonly SampleGroupKey[] = [
	'male',
	'female',
	'scene',
	'cg',
]

/** 样本槽位键经 open schema 透传到界面但不在 DTO 类型上（契约 §2 的
    styleReferenceDto 未列 slot）；用可选交叉类型取，不做强制断言。 */
export type ReferenceWithSlot = StyleReferenceDto & { slot?: string }

/** 发色深浅排序：深 → 浅 → 鲜艳 → 无槽位信息（排最后，保持库内顺序）。 */
function hairRank(reference: ReferenceWithSlot): number {
	const slot = reference.slot
	if (!slot) return 3
	if (slot.endsWith('-dark')) return 0
	if (slot.endsWith('-light')) return 1
	if (slot.endsWith('-vivid')) return 2
	return 3
}

/** 样本条目所属的展示组：立绘按性别分男女，场景/CG 各自一组。 */
export function sampleGroupOf(reference: StyleReferenceDto): SampleGroupKey {
	if (reference.assetType === 'scene') return 'scene'
	if (reference.assetType === 'cg') return 'cg'
	return reference.tags?.gender === 'male' ? 'male' : 'female'
}

/** 样本组内排序：按槽位键推导的发色深浅；无槽位（或非立绘）保持原顺序在后。 */
export function sortSamplesWithinGroup(
	references: readonly StyleReferenceDto[],
): StyleReferenceDto[] {
	return [...references].sort((a, b) => hairRank(a) - hairRank(b))
}

export function groupSamples(
	references: readonly StyleReferenceDto[],
): Map<SampleGroupKey, StyleReferenceDto[]> {
	const groups = new Map<SampleGroupKey, StyleReferenceDto[]>()
	for (const key of sampleGroupOrder) groups.set(key, [])
	for (const reference of references)
		groups.get(sampleGroupOf(reference))?.push(reference)
	for (const [key, list] of groups)
		groups.set(key, sortSamplesWithinGroup(list))
	return groups
}

export function groupReferencesByAssetType(
	references: readonly StyleReferenceDto[],
): Map<(typeof assetTypeOrder)[number], StyleReferenceDto[]> {
	const groups = new Map<(typeof assetTypeOrder)[number], StyleReferenceDto[]>()
	for (const key of assetTypeOrder) groups.set(key, [])
	for (const reference of references)
		groups.get(reference.assetType)?.push(reference)
	return groups
}
