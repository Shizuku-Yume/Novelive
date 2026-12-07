import type { Character } from '@novelive/format/model'

/** 每次出图/样本/试画最多携带的画风参考图张数（spec：每次最多 4 张）。 */
export const styleReferenceSelectionLimit = 4

export type FigureTags = Pick<
	NonNullable<Character['figure']>,
	'gender' | 'age'
>

export type FigureFacet = NonNullable<FigureTags['gender' | 'age']>

export type StyleFigureFacets = {
	gender?: FigureTags['gender']
	age?: FigureTags['age'] | (string & {})
}

function facetRank(
	expected: FigureFacet | (string & {}) | undefined,
	tagged: FigureFacet | (string & {}) | undefined,
): number {
	if (!expected) return 0
	if (tagged === undefined) return 1
	return tagged === expected ? 2 : 0
}

/**
 * 统一的立绘画风参考排序函数（生产线 `selectStyleReferences` 与画风库
 * `pickStyleReferences` 共用；所有者 2026-12-07 裁决：同性别/同年龄段参考
 * 不足 4 张时，用未标与异性/年龄段不符的参考补满，不排除任何可用参考）：
 *
 * - 每个已给出的维度（性别、年龄段）按「匹配（2）> 未标（1）> 冲突（0）」
 *   评档；未给出的维度不参与区分。
 * - 按 `[性别档位, 年龄段档位]` 字典序降序排列（性别权重高于年龄段），
 *   同档位保持库内原始顺序。
 * - 当池内没有任何参考匹配到任何一个已给出维度时，保持库内原始顺序。
 * - 结果截断至多 `limit` 张（默认 {@link styleReferenceSelectionLimit} = 4）。
 */
export function rankSpriteStyleReferences<
	T extends { tags?: StyleFigureFacets },
>(
	references: readonly T[],
	figure?: StyleFigureFacets,
	limit = styleReferenceSelectionLimit,
): T[] {
	if (!figure || (!figure.gender && !figure.age)) {
		return references.slice(0, limit)
	}
	const scored = references.map((reference, index) => ({
		reference,
		index,
		ranks: [
			facetRank(figure.gender, reference.tags?.gender),
			facetRank(figure.age, reference.tags?.age),
		] as const,
	}))
	if (!scored.some(({ ranks }) => ranks.some((rank) => rank === 2))) {
		return references.slice(0, limit)
	}
	return scored
		.sort(
			(a, b) =>
				b.ranks[0] - a.ranks[0] || b.ranks[1] - a.ranks[1] || a.index - b.index,
		)
		.slice(0, limit)
		.map(({ reference }) => reference)
}
