import { i18n } from '../../i18n'
import type { Granularity } from './usage-data'

/** 本地化日期显示：zh-CN/ja 取 Intl 短格式（如 2026/3/4），month 粒度只有年、月两段。 */
export function formatPeriodDisplay(
	value: string,
	granularity: Granularity,
): string {
	const [year, month, day] = value.split('-').map(Number)
	if (!year || !month) return value
	return new Intl.DateTimeFormat(i18n.language, {
		year: 'numeric',
		month: granularity === 'month' ? 'long' : 'numeric',
		...(granularity === 'day' ? { day: 'numeric' } : {}),
		timeZone: 'UTC',
	}).format(new Date(Date.UTC(year, month - 1, day || 1)))
}

/** 柱状图轴标签：day 粒度用本地化月/日短格式（zh 3/4、en 3/4 顺序随 locale），
    month 粒度用本地化年月。 */
export function formatAxisLabel(
	period: string,
	granularity: Granularity,
): string {
	if (granularity === 'month') return formatPeriodDisplay(period, granularity)
	const [year, month, day] = period.split('-').map(Number)
	return new Intl.DateTimeFormat(i18n.language, {
		month: 'numeric',
		day: 'numeric',
		timeZone: 'UTC',
	}).format(new Date(Date.UTC(year, month - 1, day || 1)))
}

/** 空输入时按 UI 语言推导的格式占位（如 yyyy/mm/dd、mm/dd/yyyy）：
    取 Intl 部件顺序，绝不写死英文 mm/dd/yyyy。 */
export function formatPlaceholder(granularity: Granularity): string {
	const parts = new Intl.DateTimeFormat(i18n.language, {
		year: 'numeric',
		month: 'numeric',
		day: 'numeric',
	}).formatToParts(new Date(Date.UTC(2026, 2, 4)))
	const letter: Record<string, string> = {
		year: 'yyyy',
		month: 'mm',
		day: 'dd',
	}
	return parts
		.filter(
			(part) =>
				part.type === 'literal' ||
				(granularity === 'day' ? part.type in letter : part.type !== 'day'),
		)
		.map((part) =>
			part.type === 'literal' ? part.value : (letter[part.type] ?? ''),
		)
		.join('')
}
