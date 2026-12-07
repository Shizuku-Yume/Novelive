import {
	bibleEnumLabel,
	bibleFieldLabel,
	isSourceRef,
} from '../../format/bible-fields'
import { scoped } from '../../i18n'
import { chapterText, occurrenceText } from './bibleHelpers'

const t = scoped('bible')

/**
 * 已知字段 → 本地化标签；未知键返回 undefined，
 * 由调用方整行省略，绝不把英文键名 humanize 后上屏。
 */
export function labelFor(key: string): string | undefined {
	return bibleFieldLabel(key)
}

/** 结构化/冲突渲染共用的上下文：章节序号表 + 角色名查找 + 出处浮层所需的作品 id */
export type ValueCtx = {
	key?: string
	chapterOrder?: ReadonlyMap<string, number>
	characters?: readonly { id: string; name: string }[]
	workId?: string
}

/** 引用角色条目的键：值必须解析为角色名，绝不渲染原始 slug */
export const characterRefKeys: ReadonlySet<string> = new Set([
	'speakerId',
	'from',
	'to',
])

export function enumText(value: string, ctx?: ValueCtx): string | undefined {
	if (!ctx?.key) return undefined
	return bibleEnumLabel(ctx.key, value)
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
	// 出处引用渲染为「第 N 章 · 第 M 段」，不拆成 chapterId/paragraphId 键值
	if (isSourceRef(value))
		return occurrenceText(value.chapterId, value.paragraphId, ctx?.chapterOrder)
	if (Array.isArray(value))
		return value.length
			? value.map((item) => formatConflictValue(item, ctx)).join(t('；'))
			: t('无')
	if (value && typeof value === 'object') {
		// 未知键与内部实现细节一律舍弃；
		// 角色引用解析不出时整条省略，绝不渲染原始 slug
		return Object.entries(value)
			.map(([key, item]) => {
				if (
					characterRefKeys.has(key) &&
					typeof item === 'string' &&
					!characterRefText(item, { ...ctx, key })
				)
					return undefined
				const label = labelFor(key)
				if (label === undefined) return undefined
				return t('{{value}}：{{value2}}', {
					value: label,
					value2: formatConflictValue(item, { ...ctx, key }),
				})
			})
			.filter((item): item is string => item !== undefined)
			.join(t('，'))
	}
	if (typeof value === 'boolean') return value ? t('是') : t('否')
	return value === undefined || value === null ? t('未设置') : String(value)
}
