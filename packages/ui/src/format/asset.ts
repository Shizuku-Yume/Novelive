import { msg, scoped } from '../i18n'

const t = scoped('format')

/**
 * 资产键（`ada/uniform/neutral`、`school-rooftop/day`、`cg-…`）的
 * 展示标签。查找顺序：设定集里的名字与造型／表情／变体描述，
 * 然后常用 slug 词的中文对照，最后是按位置／种类的通用中文占位词
 * （表情、造型、场景、角色、插画）；任何情况下都不把英文 slug
 * 或 `a/b/c` 原键渲染上屏。分隔符统一用 ` · `。
 */

export interface AssetLabelInfo {
	/** characterId → 角色名 */
	characters?: Readonly<Record<string, string>>
	/** `characterId/costumeId` → 造型描述 */
	costumes?: Readonly<Record<string, string>>
	/** `characterId/expressionId` → 表情描述 */
	expressions?: Readonly<Record<string, string>>
	/** locationId → 场景名 */
	locations?: Readonly<Record<string, string>>
	/** `locationId/variantId` → 变体描述 */
	variants?: Readonly<Record<string, string>>
	/** cg 资产键 → 插画描述 */
	cgs?: Readonly<Record<string, string>>
}

/** 设定集条目形状（`bible.get` 输出的人物与场景）的最小所需面。 */
export interface AssetLabelBible {
	characters?: readonly {
		id: string
		name?: string
		costumes?: readonly { id: string; description?: string }[]
		expressions?: readonly { id: string; description?: string }[]
	}[]
	locations?: readonly {
		id: string
		name?: string
		variants?: readonly { id: string; description?: string }[]
	}[]
}

/** 从 `bible.get` 的人物／场景数据构建查找表。 */
export function assetLabelInfoFromBible(
	bible: AssetLabelBible,
): AssetLabelInfo {
	const characters: Record<string, string> = {}
	const costumes: Record<string, string> = {}
	const expressions: Record<string, string> = {}
	const locations: Record<string, string> = {}
	const variants: Record<string, string> = {}
	for (const character of bible.characters ?? []) {
		if (character.name) characters[character.id] = character.name
		for (const costume of character.costumes ?? [])
			if (costume.description)
				costumes[`${character.id}/${costume.id}`] = costume.description
		for (const expression of character.expressions ?? [])
			if (expression.description)
				expressions[`${character.id}/${expression.id}`] = expression.description
	}
	for (const location of bible.locations ?? []) {
		if (location.name) locations[location.id] = location.name
		for (const variant of location.variants ?? [])
			if (variant.description)
				variants[`${location.id}/${variant.id}`] = variant.description
	}
	return { characters, costumes, expressions, locations, variants }
}

/** slug 的人性化兜底：连字符／下划线变空格，首字母大写。
 *  仅作底层工具保留（测试与调试输出）；界面标签不走它。 */
export function humanizeSlug(slug: string): string {
	const words = slug.replace(/[-_]+/g, ' ').trim()
	if (!words) return ''
	return words.charAt(0).toUpperCase() + words.slice(1)
}

// 常见 slug 词的中文对照：表情、时段、服装等高频词命中后直接用中文；
// 查不到词的段不算解析，交给位置通用的中文占位词。
const slugWordLabels: Record<string, string> = {
	calm: msg('平静'),
	neutral: msg('常态'),
	happy: msg('开心'),
	smile: msg('微笑'),
	sad: msg('难过'),
	worried: msg('担忧'),
	angry: msg('生气'),
	surprised: msg('惊讶'),
	shy: msg('害羞'),
	serious: msg('严肃'),
	thinking: msg('思考'),
	tired: msg('疲惫'),
	fear: msg('害怕'),
	cry: msg('哭泣'),
	blush: msg('脸红'),
	dusk: msg('黄昏'),
	day: msg('白天'),
	night: msg('夜晚'),
	dawn: msg('清晨'),
	evening: msg('傍晚'),
	morning: msg('早晨'),
	rain: msg('雨天'),
	snow: msg('雪天'),
	interior: msg('室内'),
	exterior: msg('室外'),
	base: msg('基础'),
	default: msg('默认'),
	casual: msg('日常'),
	formal: msg('正装'),
	dress: msg('礼服'),
	uniform: msg('制服'),
	tracksuit: msg('运动服'),
	coat: msg('外套'),
	armor: msg('铠甲'),
	robe: msg('长袍'),
	cloak: msg('斗篷'),
}

/**
 * 一段 slug 的中文文案：整段先查词表；查不到再按连字符／下划线
 * 逐词查，全部命中时用 `·` 连成一个标签（如 `dusk-rain` → `黄昏·雨天`）。
 * 只要有一个词不认识就算未解析，返回 undefined 由调用方给通用词——
 * 半中半英的拼接比通用占位词更难懂。
 */
export function assetSlugLabel(id: string): string | undefined {
	const direct = slugWordLabels[id]
	if (direct) return t(direct)
	const words = id.split(/[-_]+/).filter(Boolean)
	if (words.length > 1 && words.every((word) => slugWordLabels[word]))
		return words.map((word) => t(slugWordLabels[word])).join('·')
	return undefined
}

/**
 * 资产键 → 展示标签。两段键可能是人物造型（`ada/uniform`）或
 * 场景变体（`room/day`），三段键是人物表情；每段先查设定集
 * 名字／描述，再查 slug 中文词表，都未命中时按位置给通用的
 * 中文占位词：三段键的尾段是表情 → 「表情」，中段看首段是不是
 * 已解析的角色 → 「造型」否则「场景」，首段按键形 → 三段「角色」、
 * 两段「场景」、单段看起来像场景时「场景」否则「造型」。
 * CG 键有描述用描述，否则 slug 词表兜底，最后退回「插画」。
 */
export function formatAssetLabel(
	assetKey: string,
	info?: AssetLabelInfo,
): string {
	if (!assetKey) return ''
	if (assetKey.startsWith('cg-'))
		return (
			info?.cgs?.[assetKey] ?? assetSlugLabel(assetKey.slice(3)) ?? t('插画')
		)
	const parts = assetKey.split('/').filter(Boolean)
	if (parts.length === 0) return ''
	const [first, second, third] = parts
	const headIsCharacter = info?.characters?.[first] !== undefined
	// 单段键的通用词：info 里有场景表且首段不是已登记角色时按场景看，
	// 否则按人物造型看（两段键默认场景变体，三段键默认人物表情）。
	const looksLikeLocation =
		info?.locations !== undefined &&
		Object.keys(info.locations).length > 0 &&
		!headIsCharacter
	const head =
		info?.characters?.[first] ??
		info?.locations?.[first] ??
		assetSlugLabel(first) ??
		(parts.length === 3
			? t('角色')
			: parts.length === 2 || looksLikeLocation
				? t('场景')
				: t('造型'))
	const labels = [head]
	if (second)
		labels.push(
			info?.costumes?.[`${first}/${second}`] ??
				info?.variants?.[`${first}/${second}`] ??
				assetSlugLabel(second) ??
				(headIsCharacter ? t('造型') : t('场景')),
		)
	if (third)
		labels.push(
			info?.expressions?.[`${first}/${third}`] ??
				assetSlugLabel(third) ??
				t('表情'),
		)
	return labels.filter(Boolean).join(' · ')
}
