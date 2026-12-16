/** 标题中可用作章序或卷序的数字写法，供导入与目录展示共用。 */
export const headingNumber =
	'[0-9０-９零〇一二三四五六七八九十百千万兩两壹贰叁肆伍陆柒捌玖拾佰仟]+'

/** 输入须为匹配 headingNumber 的数字部分。 */
export function headingOrdinal(token: string): number {
	const normalized = token
		.replace(/[０-９]/g, (digit) => String(digit.charCodeAt(0) - 0xff10))
		.replace(
			/[零〇兩两壹贰叁肆伍陆柒捌玖拾佰仟]/g,
			(char) =>
				(
					({
						零: '〇',
						〇: '〇',
						兩: '二',
						两: '二',
						壹: '一',
						贰: '二',
						叁: '三',
						肆: '四',
						伍: '五',
						陆: '六',
						柒: '七',
						捌: '八',
						玖: '九',
						拾: '十',
						佰: '百',
						仟: '千',
					}) as Record<string, string>
				)[char],
		)
	if (/^\d+$/.test(normalized)) return Number(normalized)
	if (/^[〇一二三四五六七八九]+$/.test(normalized))
		return Number(
			[...normalized]
				.map((char) => '〇一二三四五六七八九'.indexOf(char))
				.join(''),
		)
	let total = 0
	let section = 0
	let digit = 0
	for (const char of normalized) {
		const unit = (
			{ 十: 10, 百: 100, 千: 1000, 万: 10000 } as Record<string, number>
		)[char]
		if (unit === 10000) {
			total += (section + digit) * unit
			section = 0
			digit = 0
		} else if (unit) {
			section += (digit || 1) * unit
			digit = 0
		} else
			digit =
				char === '两' || char === '兩'
					? 2
					: Math.max('〇一二三四五六七八九'.indexOf(char), 0)
	}
	return total + section + digit
}
