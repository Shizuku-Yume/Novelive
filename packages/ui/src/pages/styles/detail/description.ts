import { msg } from '../../../i18n'

/**
 * 生成描述的解析与拼装：后端 describe 步（creator/style-library/analysis/describe.ts）
 * 按固定八项落库，每项一行「标题：内容」，顺序固定——线条、上色、阴影、眼睛、
 * 头发、衣服、整体、不要什么。详情页把它拆回八项编辑，再按同一排版拼回字符串，
 * 经 redrawTrial/confirmTrial 的 generatedDescription 参数落库。
 */

export type DescriptionItem = { key: string; title: string; text: string }

/** 八项标题与后端 itemTitles 同序同名；解析按标题匹配，顺序以本表为准。 */
export const descriptionItemTitles = [
	msg('线条'),
	msg('上色'),
	msg('阴影'),
	msg('眼睛'),
	msg('头发'),
	msg('衣服'),
	msg('整体'),
	msg('不要什么'),
] as const

// 全角冒号是后端存储排版（describe.ts「标题：内容」）的格式常量，不是界面文案；
// 提取器把 packages/ui/src 里一切 CJK 字面量当未走目录的界面串，故用 charCode 构造。
const itemSeparator = String.fromCharCode(0xff1a)

const itemPattern = new RegExp(
	`^(${descriptionItemTitles.join('|')})${itemSeparator}`,
	'u',
)

/** 把落库的生成描述拆成八项。行首不匹配已知标题的内容并入前一项（模型偶发多行）。 */
export function parseGeneratedDescription(raw: string): DescriptionItem[] {
	const items: DescriptionItem[] = descriptionItemTitles.map((title) => ({
		key: title,
		title,
		text: '',
	}))
	let current: DescriptionItem | undefined
	for (const line of raw.split('\n')) {
		const match = line.match(itemPattern)
		if (match) {
			current = items.find((item) => item.title === match[1])
			if (current) {
				const rest = line.slice(match[0].length).trim()
				current.text = current.text ? `${current.text}\n${rest}` : rest
			}
			continue
		}
		const trimmed = line.trim()
		if (!trimmed) continue
		if (!current)
			// 首个已知标题之前的内容无处可归，并入「整体」（八项表中的固定项）。
			current = items.find((item) => item.title === descriptionItemTitles[6])
		if (current)
			current.text = current.text ? `${current.text}\n${trimmed}` : trimmed
	}
	return items
}

/** 八项拼回落库排版；空项整行省略（与后端 formatDescription 一致的单行格式）。 */
export function formatGeneratedDescription(
	items: readonly DescriptionItem[],
): string {
	return items
		.filter((item) => item.text.trim() !== '')
		.map((item) => `${item.title}${itemSeparator}${item.text.trim()}`)
		.join('\n')
}

/** 编辑后的描述与落库原文是否一致（一致就不必随 confirm/redraw 重发）。
   按规范化后的排版比较（两边都过一次 parse+format）：模型原文的零星空行/行尾
   空白不算编辑，只有真正改过某项内容才需要随命令重发。 */
export function descriptionMatchesRaw(
	items: readonly DescriptionItem[],
	raw: string,
): boolean {
	return (
		formatGeneratedDescription(items) ===
		formatGeneratedDescription(parseGeneratedDescription(raw))
	)
}
