import { headingNumber } from '@novelive/format/model'
import { scoped } from '../i18n'

const t = scoped('format')

/**
 * 章节、卷、段落、场景的统一展示标签。所有函数保证不返回内部 id：
 * 查不到信息时退回序号或通用的本地化名称。
 */

/** 行首序号列用的零填充章序号（`03`）。index 为 0 起的数组下标。 */
export function formatChapterNumeral(index: number): string {
	return String(index + 1).padStart(2, '0')
}

// 标题本身已带章节前缀（`第1章 …`、`第一章 …`、`一　…`、`序章`、`楔子`、`尾声`、`番外`）
// 时不再叠加生成的「第 N 章 · 」，直接展示原标题。
export const chapterPrefix = new RegExp(
	`^\\s*(?:第\\s*(${headingNumber})\\s*[章节節回卷话話]|${headingNumber}(?=[\\s、.．])|chapter\\s+(?:(\\d+)|[ivxlc]+\\b)\\.?|序章|楔子|终章|終章|尾声|尾聲|后记|後記|番外)`,
	'i',
)

/** 把标题拆成章号和章名，去掉章名外的括号；只有章号时章名就是整个标题。 */
export function splitChapterTitle(title: string): {
	number?: string
	name: string
} {
	const number = chapterPrefix.exec(title)?.[0]
	const name = title
		.slice(number?.length ?? 0)
		.replace(/^[\s:：·.、-]+/, '')
		.replace(/^[『「《〈“](.+)[』」》〉”]$/, '$1')
		.trim()
	return number && name
		? { number: number.trim(), name }
		: { name: title.trim() }
}

/**
 * 章节标签：`第 N 章 · 标题`。index 为 1 起的序数；
 * 只有标题时返回标题本身，两者都缺时退回「未命名章节」。
 * 标题已带章节前缀或与生成的序数前缀重复时不再叠加。
 */
export function formatChapterLabel(chapter: {
	index?: number
	title?: string
}): string {
	const index = chapter.index
	const title = chapter.title?.trim()
	if (index !== undefined && Number.isFinite(index) && index >= 1) {
		const prefix = t('第 {{index}} 章', { index })
		if (title) {
			if (title === prefix || chapterPrefix.test(title)) return title
			return t('第 {{index}} 章 · {{title}}', { index, title })
		}
		return prefix
	}
	if (title) return title
	return t('未命名章节')
}

/**
 * 在章节列表中按 id 解析标签。列表项的次序决定序数；
 * 查不到该 id 时退回「未命名章节」，绝不返回 id 本身。
 */
export function formatChapterLabelFor(
	chapters: readonly { chapterId: string; title?: string }[],
	chapterId: string | undefined,
): string {
	const index = chapters.findIndex((entry) => entry.chapterId === chapterId)
	if (index < 0) return formatChapterLabel({})
	return formatChapterLabel({
		index: index + 1,
		title: chapters[index].title,
	})
}

/** 章节范围：`第 1–5 章`。起止为 1 起的序数。 */
export function formatChapterRange(start: number, end: number): string {
	return t('第 {{start}}–{{end}} 章', { start, end })
}

const paragraphDigits = /(\d+)/

/**
 * 从 `p0007` 形的段落 id 解析序数。无法解析时返回 undefined，
 * 由调用方决定舍弃这一段落标签。
 */
export function paragraphOrdinal(id: string): number | undefined {
	const match = paragraphDigits.exec(id)
	if (!match) return undefined
	const value = Number.parseInt(match[1], 10)
	return Number.isFinite(value) && value > 0 ? value : undefined
}

/**
 * 段落标签：`第 N 段`。接受 `p0007` 形的 id 或 1 起的序数；
 * id 无法解析时返回空串（调用方舍弃该段）。
 */
export function formatParagraphLabel(paragraph: string | number): string {
	const ordinal =
		typeof paragraph === 'number' ? paragraph : paragraphOrdinal(paragraph)
	if (ordinal === undefined || !Number.isFinite(ordinal) || ordinal < 1)
		return ''
	return t('第 {{index}} 段', { index: ordinal })
}

/** 段落范围：`第 1–5 段`。接受 id 或 1 起的序数。 */
export function formatParagraphRange(
	start: string | number,
	end: string | number,
): string {
	const first = typeof start === 'number' ? start : paragraphOrdinal(start)
	const last = typeof end === 'number' ? end : paragraphOrdinal(end)
	if (first === undefined || last === undefined) return ''
	return t('第 {{start}}–{{end}} 段', { start: first, end: last })
}

// 标题已带卷／部／季前缀（`第2卷 …`、`第一卷 …`、`第三部 …`）时不再叠加
// 生成的「第 N 卷 · 」。
const volumePrefix = /^第[零一二三四五六七八九十百千\d]+[卷部季]/

// EPUB 目录页残留的模板标题（小写键做大小写不敏感匹配）：
// 不是真正的卷名，按没有标题处理，只显示生成的「第 N 卷」。
const tocTitles: Record<string, true> = {
	contents: true,
	'table of contents': true,
	目录: true,
	目次: true,
	もくじ: true,
}

/**
 * 卷标签：`第 N 卷 · 标题`。index 为 1 起的序数；
 * 只有标题时返回标题本身，两者都缺时退回「未命名卷」。
 * 标题已带卷／部／季前缀或与生成前缀重复时不再叠加；
 * EPUB 目录模板标题（CONTENTS、目录、目次…）视为无标题。
 */
export function formatVolumeLabel(volume: {
	index?: number
	title?: string
}): string {
	const index = volume.index
	const rawTitle = volume.title?.trim()
	// 目录模板标题不是卷名，按缺省处理
	const title =
		rawTitle && !tocTitles[rawTitle.toLowerCase()] ? rawTitle : undefined
	if (index !== undefined && Number.isFinite(index) && index >= 1) {
		const prefix = t('第 {{index}} 卷', { index })
		if (title) {
			if (title === prefix || volumePrefix.test(title)) return title
			return t('第 {{index}} 卷 · {{title}}', { index, title })
		}
		return prefix
	}
	if (title) return title
	return t('未命名卷')
}

/** 场景标签：`第 N 场`。index 为 1 起的序数；缺省时返回空串。 */
export function formatSceneLabel(index: number | undefined): string {
	if (index === undefined || !Number.isFinite(index) || index < 1) return ''
	return t('第 {{index}} 场', { index })
}
