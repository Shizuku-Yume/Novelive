/**
 * 24 小时制「时:分」格式化器：按界面语言取 Intl 部件顺序与分隔符
 * （zh / ja / en 均为 `14:05` 这类输出），固定 `hourCycle: 'h23'`，
 * 不随运行环境落到 12 小时制或系统语言。
 * `Intl.DateTimeFormat` 按 locale 缓存，适合列表渲染里反复调用。
 */

const formatters = new Map<string, Intl.DateTimeFormat>()

/**
 * 按界面语言返回 24 小时制时分格式化器。
 * 输入非有限数或 ≤0 的时间戳时返回空串（与原先时间线占位行为一致）。
 */
export function formatTime(locale: string): (value: number | Date) => string {
	let formatter = formatters.get(locale)
	if (!formatter) {
		formatter = new Intl.DateTimeFormat(locale, {
			hour: '2-digit',
			minute: '2-digit',
			hourCycle: 'h23',
		})
		formatters.set(locale, formatter)
	}
	return (value) => {
		const ms = +value
		return Number.isFinite(ms) && ms > 0 ? formatter.format(ms) : ''
	}
}
