import { msg, scoped } from '../../i18n'
import { chapterText } from './bibleHelpers'

const t = scoped('bible')

export const fieldLabels: Record<string, string> = {
	name: msg('名字'),
	originalName: msg('原文名字'),
	aliases: msg('别名'),
	major: msg('主要角色'),
	addresses: msg('称呼'),
	speakerId: msg('说话人'),
	identity: msg('身份'),
	personality: msg('性格'),
	speech: msg('说话方式'),
	appearance: msg('外貌'),
	description: msg('描述'),
	anchorFeatures: msg('锚点特征'),
	keyColors: msg('关键颜色'),
	hair: msg('发色'),
	eyes: msg('瞳色'),
	clothing: msg('服装'),
	figure: msg('人物标签'),
	gender: msg('性别'),
	age: msg('年龄段'),
	costumes: msg('造型'),
	fromChapter: msg('起始章'),
	expressions: msg('表情'),
	references: msg('参考图'),
	reuse: msg('复用方式'),
	knows: msg('已知事实'),
	fact: msg('事实'),
	changes: msg('剧情变化'),
	chapterId: msg('章节'),
	field: msg('字段'),
	value: msg('内容'),
	firstSeenChapter: msg('首次出场'),
	revealedChapter: msg('揭示章节'),
	from: msg('角色'),
	to: msg('关联角色'),
	variants: msg('变体'),
	event: msg('事件'),
	storyTime: msg('故事时间'),
	plantedChapter: msg('埋设章节'),
	resolvedChapter: msg('回收章节'),
	narration: msg('旁白语气'),
	original: msg('原文写法'),
	written: msg('作品写法'),
	pronunciation: msg('注音'),
	category: msg('类别'),
	note: msg('备注'),
}

/**
 * 未知键的人性化兜底：拆 camelCase / snake / kebab 为词并首字母大写，
 * 绝不把原始英文键名当界面文案。
 */
function humanizeKey(key: string): string {
	const words = key
		.replace(/[-_]+/g, ' ')
		.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
		.toLowerCase()
		.trim()
	if (!words) return key
	return words.charAt(0).toUpperCase() + words.slice(1)
}

export function labelFor(key: string): string {
	return fieldLabels[key] ? t(fieldLabels[key]) : humanizeKey(key)
}

/** 结构化/冲突渲染共用的上下文：章节序号表 + 角色名查找 */
export type ValueCtx = {
	key?: string
	chapterOrder?: ReadonlyMap<string, number>
	characters?: readonly { id: string; name: string }[]
}

/** 内部实现细节永不渲染的键：任意深度一律舍弃（内部 id 与素材路径对创作者无意义） */
export const hiddenValueKeys: ReadonlySet<string> = new Set(['id', 'path'])

/** 枚举值的人性化映射：后端枚举绝不原样上屏；未知枚举按原样透出（无法通用地翻译） */
const enumValueMap: Record<string, Record<string, string>> = {
	reuse: { reusable: msg('可复用'), 'one-off': msg('一次性') },
	status: { confirmed: msg('已确认'), candidate: msg('候选') },
	gender: { male: msg('男性'), female: msg('女性') },
	age: {
		child: msg('儿童'),
		teen: msg('少年'),
		adult: msg('成年'),
		elder: msg('老年'),
	},
}

/** 引用角色条目的键：值必须解析为角色名，绝不渲染原始 slug */
export const characterRefKeys: ReadonlySet<string> = new Set([
	'speakerId',
	'from',
	'to',
])

export function enumText(value: string, ctx?: ValueCtx): string | undefined {
	if (!ctx?.key) return undefined
	const mapped = enumValueMap[ctx.key]?.[value]
	return mapped ? t(mapped) : undefined
}

/** 角色引用解析：查得到给角色名；查不到返回 undefined，由调用方决定省略或兜底 */
export function characterRefText(
	value: unknown,
	ctx?: ValueCtx,
): string | undefined {
	if (typeof value !== 'string' || !ctx?.key || !characterRefKeys.has(ctx.key))
		return undefined
	return ctx.characters?.find((item) => item.id === value)?.name
}

/** 参考图列表只展示描述：path 是内部细节，绝不渲染 */
export function referenceDescriptions(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined
	const out: string[] = []
	for (const item of value) {
		if (!item || typeof item !== 'object') return undefined
		const description = (item as { description?: unknown }).description
		if (typeof description !== 'string') return undefined
		out.push(description)
	}
	return out
}

/** 值按章节展示（`第 N 章`）而非原始 id 的键 */
export const chapterKeys: ReadonlySet<string> = new Set([
	'firstSeenChapter',
	'revealedChapter',
	'plantedChapter',
	'resolvedChapter',
	'chapterId',
	'fromChapter',
])

export function formatConflictValue(value: unknown, ctx?: ValueCtx): string {
	if (typeof value === 'string' && ctx?.key && chapterKeys.has(ctx.key))
		return chapterText(value, ctx.chapterOrder) || value
	const enumMapped =
		typeof value === 'string' ? enumText(value, ctx) : undefined
	if (enumMapped) return enumMapped
	if (typeof value === 'string' && ctx?.key && characterRefKeys.has(ctx.key)) {
		// 角色引用要么解析为角色名，要么以通用名兜底，绝不透出原始 slug
		return characterRefText(value, ctx) ?? t('未命名角色')
	}
	if (ctx?.key === 'references') {
		const descriptions = referenceDescriptions(value)
		if (descriptions)
			return descriptions.length ? descriptions.join(t('；')) : t('无')
	}
	if (Array.isArray(value))
		return value.length
			? value.map((item) => formatConflictValue(item, ctx)).join(t('；'))
			: t('无')
	if (value && typeof value === 'object') {
		// id / path 是内部实现细节，任意深度一律舍弃；
		// 角色引用解析不出时整条省略，绝不渲染原始 slug
		return Object.entries(value)
			.filter(([key]) => !hiddenValueKeys.has(key))
			.map(([key, item]) => {
				if (
					characterRefKeys.has(key) &&
					typeof item === 'string' &&
					!characterRefText(item, { ...ctx, key })
				)
					return undefined
				return t('{{value}}：{{value2}}', {
					value: labelFor(key),
					value2: formatConflictValue(item, { ...ctx, key }),
				})
			})
			.filter((item): item is string => item !== undefined)
			.join(t('，'))
	}
	if (typeof value === 'boolean') return value ? t('是') : t('否')
	return value === undefined || value === null ? t('未设置') : String(value)
}
