import { headingNumber, lookName } from '@novelive/format/model'

/**
 * 创作者可见的美术资产/章节等内部标识的展示名解析。
 * 卡片标题、摘要、字段与时间线文案一律使用这里的中文标签，
 * 绝不把资产键（`traveler/coat/calm`）、`ch0001` 或 UUID 原样渲染给创作者。
 */

// 常见 slug 词的中文对照：资产键逐段翻译时使用；查不到词的段交给
// 位置通用的中文占位词，避免把 `main_visual` 这类机器键原样搬上卡片。
const CARD_SLUG_WORD_LABELS: Record<string, string> = {
	calm: '平静',
	neutral: '常态',
	happy: '开心',
	smile: '微笑',
	sad: '难过',
	worried: '担忧',
	angry: '生气',
	surprised: '惊讶',
	shy: '害羞',
	serious: '严肃',
	thinking: '思考',
	tired: '疲惫',
	fear: '害怕',
	cry: '哭泣',
	blush: '脸红',
	smiling: '微笑',
	crying: '哭泣',
	resolve: '决意',
	determined: '坚定',
	decisive: '果断',
	confident: '自信',
	hopeful: '期待',
	strained: '吃力',
	pain: '痛苦',
	pained: '痛苦',
	panic: '慌张',
	uneasy: '不安',
	anxious: '焦虑',
	concerned: '关切',
	amused: '莞尔',
	pleased: '满意',
	observant: '打量',
	appraising: '审视',
	shocked: '震惊',
	stunned: '愣住',
	annoyed: '不耐',
	impatient: '不耐烦',
	indignant: '愤慨',
	frightened: '害怕',
	scared: '害怕',
	wary: '警惕',
	alert: '警觉',
	confused: '困惑',
	puzzled: '疑惑',
	curious: '好奇',
	realizing: '恍然',
	reflective: '沉思',
	cold: '冷淡',
	pleading: '恳求',
	tender: '温柔',
	gentle: '温和',
	embarrassed: '窘迫',
	exhausted: '疲惫',
	laughing: '大笑',
	smirk: '坏笑',
	furious: '暴怒',
	disgusted: '厌恶',
	dusk: '黄昏',
	day: '白天',
	night: '夜晚',
	dawn: '清晨',
	evening: '傍晚',
	morning: '早晨',
	rain: '雨天',
	snow: '雪天',
	interior: '室内',
	exterior: '室外',
	base: '基础',
	default: '默认',
	casual: '日常',
	formal: '正装',
	dress: '礼服',
	uniform: '制服',
	tracksuit: '运动服',
	coat: '外套',
	armor: '铠甲',
	robe: '长袍',
	cloak: '斗篷',
}

export function cardSlugLabel(id: string): string | undefined {
	const direct = CARD_SLUG_WORD_LABELS[id]
	if (direct) {
		return direct
	}
	const words = id.split(/[-_]+/).filter(Boolean)
	if (words.length > 1 && words.every((word) => CARD_SLUG_WORD_LABELS[word])) {
		return words.map((word) => CARD_SLUG_WORD_LABELS[word]).join('·')
	}
	return undefined
}

/** 设定集里查到的中文名/描述，用于把资产键翻译成卡片展示标签。 */
export interface AssetCardLabelNames {
	characters?: Readonly<Record<string, string>>
	costumes?: Readonly<Record<string, string>>
	expressions?: Readonly<Record<string, string>>
	locations?: Readonly<Record<string, string>>
	variants?: Readonly<Record<string, string>>
}

const NUMBERED_TITLE_RE = new RegExp(
	`^(?:第\\s*${headingNumber}\\s*[章节節回卷话話]|${headingNumber}[\\s、.．]|序章|楔子|终章|終章|尾声|尾聲|后记|後記|番外|chapter\\s)`,
	'iu',
)

/** 章节展示名。标题自带编号时只用标题：封面、简介也占序号，再加一层会对不上书。 */
export function chapterHeading(chapter: {
	seq: number
	title: string
}): string {
	return NUMBERED_TITLE_RE.test(chapter.title.trim())
		? `「${chapter.title.trim()}」`
		: `第 ${chapter.seq} 章「${chapter.title}」`
}

/**
 * 资产键（`main_visual`、`ada/uniform/neutral`、`school-rooftop/day`、
 * `cg-…`）→ 卡片展示标签。优先设定集名字与造型／表情／变体描述，
 * 然后 slug 词表，最后按位置的通用中文占位词；任何情况下都不把
 * 英文 slug 或 `a/b/c` 原键渲染进卡片标题／摘要／字段。
 */
export function assetCardLabel(
	assetId: string,
	names?: AssetCardLabelNames,
): string {
	const trimmed = assetId.trim()
	if (!trimmed) {
		return '美术资产'
	}
	if (
		trimmed === 'main_visual' ||
		trimmed === 'main-visual' ||
		trimmed === 'style'
	) {
		return '主视觉'
	}
	if (trimmed.startsWith('cg-')) {
		return cardSlugLabel(trimmed.slice(3)) ?? '插画'
	}
	const parts = trimmed.split('/').filter(Boolean)
	if (parts.length === 0) {
		return '美术资产'
	}
	const [first, second, third] = parts
	const headIsCharacter = names?.characters?.[first] !== undefined
	const looksLikeLocation =
		names?.locations !== undefined &&
		Object.keys(names.locations).length > 0 &&
		!headIsCharacter
	const head =
		names?.characters?.[first] ??
		names?.locations?.[first] ??
		cardSlugLabel(first) ??
		(parts.length === 3
			? '角色'
			: parts.length === 2 || looksLikeLocation
				? '场景'
				: '造型')
	const labels = [head]
	if (second) {
		labels.push(
			names?.costumes?.[`${first}/${second}`] ??
				names?.variants?.[`${first}/${second}`] ??
				cardSlugLabel(second) ??
				(headIsCharacter ? '造型' : '场景'),
		)
	}
	if (third) {
		labels.push(
			names?.expressions?.[`${first}/${third}`] ??
				cardSlugLabel(third) ??
				'表情',
		)
	}
	return labels.filter(Boolean).join(' · ')
}

/** 从继承设定集构建资产标签查找表（人物/场景名与造型/表情/变体描述）。 */
export function assetCardLabelNamesFromBible(bible: {
	character: readonly {
		id: string
		name?: string
		costumes?: readonly { id: string; name?: string; description?: string }[]
		expressions?: readonly { id: string; name?: string; description?: string }[]
	}[]
	location: readonly {
		id: string
		name?: string
		variants?: readonly { id: string; name?: string; description?: string }[]
	}[]
}): AssetCardLabelNames {
	const characters: Record<string, string> = {}
	const costumes: Record<string, string> = {}
	const expressions: Record<string, string> = {}
	const locations: Record<string, string> = {}
	const variants: Record<string, string> = {}
	for (const character of bible.character) {
		if (character.name) {
			characters[character.id] = character.name
		}
		for (const costume of character.costumes ?? []) {
			costumes[`${character.id}/${costume.id}`] = lookName(costume)
		}
		for (const expression of character.expressions ?? []) {
			expressions[`${character.id}/${expression.id}`] = lookName(expression)
		}
	}
	for (const location of bible.location) {
		if (location.name) {
			locations[location.id] = location.name
		}
		for (const variant of location.variants ?? []) {
			variants[`${location.id}/${variant.id}`] = lookName(variant)
		}
	}
	return { characters, costumes, expressions, locations, variants }
}
