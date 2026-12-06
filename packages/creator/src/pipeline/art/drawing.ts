import type { Character, Style } from '@novelive/format/model'
import type { ArtBible } from './plan'
import type { Drawing } from './prompt'

export const baseKeep = ['脸型', '发型', '瞳色', '服装', '姿势', '取景', '画风']

export type StyleReferenceSelectionKind =
	| 'character'
	| 'expression'
	| 'location'
	| 'variant'
	| 'cg'
	| 'main-visual'

/** Hard cap of style reference images per drawing (spec: 每次最多 4 张). */
export const styleReferenceSelectionLimit = 4

type StyleAssetType = 'sprite' | 'scene' | 'cg'

const assetTypeFor: Partial<
	Record<StyleReferenceSelectionKind, StyleAssetType>
> = {
	character: 'sprite',
	expression: 'sprite',
	location: 'scene',
	variant: 'scene',
	cg: 'cg',
}

type FigureFacet = 'male' | 'female' | 'child' | 'teen' | 'adult' | 'elder'

/**
 * Pick the style references one drawing carries (docs/visuals.md §2.5).
 *
 * Filtering by asset type: characters draw from `sprite` references,
 * locations and their variants from `scene`, CGs from `cg`; a reference
 * without an `assetType` is usable for every type. The main visual
 * establishes the style itself and keeps the whole library.
 *
 * Sprite ranking (only `character`/`expression` with a `figure`): for each
 * present facet a reference is tagged matching, untagged or conflicting — a
 * conflicting tag ranks *below* untagged, since it is evidence the reference
 * depicts a different kind of person, while silence carries no information.
 * The per-facet ranks sort lexicographically with gender weighing most, then
 * age; ties keep the library order. The ranking only applies when at least
 * one reference matches a present facet — with no matching group the type's
 * references go in library order.
 *
 * Either way the selection truncates to at most
 * {@link styleReferenceSelectionLimit} entries, in style-first order so the
 * compiled prompt's `Image N` numbering stays consistent.
 */
export function selectStyleReferences(
	style: Style,
	kind: StyleReferenceSelectionKind,
	figure?: Pick<NonNullable<Character['figure']>, 'gender' | 'age'>,
): Drawing['references'] {
	const assetType = assetTypeFor[kind]
	const typed = (style.references ?? []).filter(
		(reference) =>
			!assetType || !reference.assetType || reference.assetType === assetType,
	)
	let picked = typed
	if (assetType === 'sprite' && figure && (figure.gender || figure.age)) {
		const facetRank = (
			expected: FigureFacet | undefined,
			tagged: FigureFacet | undefined,
		) => {
			if (!expected) return 0
			if (tagged === undefined) return 1
			return tagged === expected ? 2 : 0
		}
		const scored = typed.map((reference) => ({
			reference,
			ranks: [
				facetRank(figure.gender, reference.tags?.gender),
				facetRank(figure.age, reference.tags?.age),
			],
		}))
		if (scored.some(({ ranks }) => ranks.some((rank) => rank === 2)))
			picked = scored
				.map((entry, index) => ({ ...entry, index }))
				.sort(
					(a, b) =>
						b.ranks[0] - a.ranks[0] ||
						b.ranks[1] - a.ranks[1] ||
						a.index - b.index,
				)
				.map(({ reference }) => reference)
	}
	return picked
		.slice(0, styleReferenceSelectionLimit)
		.map(({ path, description }) => ({
			path,
			role: 'style',
			label: description,
		}))
}

/**
 * 出图拼装的画风描述文本（docs/visuals.md 2.4 的画风描述段——固定顺序
 * 里 supplement 紧跟 description，同处一段）：`description` 原文在前，
 * 本作补充（visual-direction 任务 08 的结构化字段，画风库来源作品的
 * 本作级额外要求）接在其后。没有补充时就是 description 原文——
 * 提示词与字段落地前完全一致。
 */
export function styleDescriptionText(style: Style) {
	const supplement = style.supplement?.trim()
	return supplement ? `${style.description}\n${supplement}` : style.description
}

export function characterBriefFallback(
	character: Drawing['characters'][number] | undefined,
	costumeDescription: string | undefined,
) {
	if (
		!character ||
		!('description' in character) ||
		typeof character.description !== 'string'
	)
		return
	const { appearance } = character
	if (
		![
			costumeDescription,
			appearance?.description,
			...(appearance?.anchorFeatures ?? []),
			appearance?.keyColors?.hair,
			appearance?.keyColors?.eyes,
			appearance?.keyColors?.clothing,
		].some((value) => value?.trim())
	)
		return character.description
}

export function characterDesignReference(
	character: ArtBible['characters'][number],
): Drawing['references'][number] | undefined {
	const reference = character.references?.[0]
	if (reference)
		return {
			role: 'identity',
			path: reference.path,
			label: `${character.id} character design reference`,
		}
}
