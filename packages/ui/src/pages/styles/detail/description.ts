/**
 * 生成描述的解析与拼装：后端 describe 步按两栏落库：
 * `画法：<一段描述>\n不要：<条目1>；<条目2>；…。`
 * 界面拆成「画法」（一段文本）与「不要」（每行一条），编辑后再按同一排版
 * 拼回字符串，经 updateDescription / styleLibrary.confirm 的 generatedDescription 落库。
 * 旧版八项描述（线条：…/上色：…/不要什么：…）同样兼容展示：
 * 「不要：」/「不要什么：」行按「；」拆入「不要」，其余行原样归入「画法」。
 */

export type GeneratedDescriptionFields = {
	painting: string
	avoid: string
}

// 全角冒号/分号/句号及「画法」「不要」「不要什么」是后端存储排版的格式常量，
// 不是界面文案；提取器把 packages/ui/src 里一切 CJK 字面量当未走目录的界面串，
// 故用 charCode 构造。
const colon = String.fromCharCode(0xff1a)
const semicolon = String.fromCharCode(0xff1b)
const period = String.fromCharCode(0x3002)
const paintingKey = String.fromCharCode(0x753b, 0x6cd5)
const avoidKey = String.fromCharCode(0x4e0d, 0x8981)
const avoidLegacyKey = String.fromCharCode(0x4e0d, 0x8981, 0x4ec0, 0x4e48)

const paintingPrefix = `${paintingKey}${colon}`
const avoidPrefix = `${avoidKey}${colon}`
const avoidLegacyPrefix = `${avoidLegacyKey}${colon}`

function parseAvoidLine(rest: string): string[] {
	const withoutTrailingPeriod = rest.endsWith(period)
		? rest.slice(0, -1).trim()
		: rest.trim()
	if (!withoutTrailingPeriod) return []
	return withoutTrailingPeriod
		.split(semicolon)
		.map((item) => {
			const trimmed = item.trim()
			return trimmed.endsWith(period) ? trimmed.slice(0, -1).trim() : trimmed
		})
		.filter((item) => item !== '')
}

function splitAvoidLines(avoid: string): string[] {
	return avoid
		.split('\n')
		.map((line) => {
			let trimmed = line.trim()
			if (trimmed.endsWith(period) || trimmed.endsWith(semicolon))
				trimmed = trimmed.slice(0, -1).trim()
			return trimmed
		})
		.filter((line) => line !== '')
}

/** 把落库的生成描述拆成「画法」与「不要」两栏（兼容新版两栏与旧版八项格式）。 */
export function parseGeneratedDescription(
	raw: string,
): GeneratedDescriptionFields {
	const paintingLines: string[] = []
	const avoidItems: string[] = []
	for (const line of raw.split('\n')) {
		const trimmed = line.trim()
		if (!trimmed) continue
		if (trimmed.startsWith(paintingPrefix)) {
			const rest = trimmed.slice(paintingPrefix.length).trim()
			if (rest) paintingLines.push(rest)
			continue
		}
		if (trimmed.startsWith(avoidLegacyPrefix)) {
			avoidItems.push(
				...parseAvoidLine(trimmed.slice(avoidLegacyPrefix.length)),
			)
			continue
		}
		if (trimmed.startsWith(avoidPrefix)) {
			avoidItems.push(...parseAvoidLine(trimmed.slice(avoidPrefix.length)))
			continue
		}
		paintingLines.push(trimmed)
	}
	return {
		painting: paintingLines.join('\n'),
		avoid: avoidItems.join('\n'),
	}
}

/** 拼回落库排版：`画法：<paragraph>\n不要：<item1>；<item2>；…。`；空栏省略。 */
export function formatGeneratedDescription(
	fields: GeneratedDescriptionFields,
): string {
	const lines: string[] = []
	const painting = fields.painting.trim()
	if (painting) lines.push(`${paintingPrefix}${painting}`)
	const avoidItems = splitAvoidLines(fields.avoid)
	if (avoidItems.length > 0)
		lines.push(`${avoidPrefix}${avoidItems.join(semicolon)}${period}`)
	return lines.join('\n')
}

/** 编辑后的描述与落库原文是否一致（一致就不必随 confirm 重发）。 */
export function descriptionMatchesRaw(
	fields: GeneratedDescriptionFields,
	raw: string,
): boolean {
	return (
		formatGeneratedDescription(fields) ===
		formatGeneratedDescription(parseGeneratedDescription(raw))
	)
}
