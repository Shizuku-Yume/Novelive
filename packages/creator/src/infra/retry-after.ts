/** 供应商要求等更久时不再等，直接告诉创作者什么时候恢复。 */
const longestWait = 5 * 60_000

/** 响应要求过多久再发，毫秒；没说就是 0。 */
export function retryAfterMs(headers: Headers | undefined) {
	const value = headers?.get('retry-after')
	if (!value) return 0
	const now = Date.now()
	const delay = /^\d+(?:\.\d+)?$/.test(value)
		? Number(value) * 1000
		: value.includes(':')
			? Date.parse(value) - now
			: 0
	return delay > 0 && Number.isFinite(new Date(now + delay).getTime())
		? delay
		: 0
}

/** 等得太久时给出恢复时间；值得等一等时没有。 */
export function recoveryTime(delay: number) {
	if (delay <= longestWait) return undefined
	return formatRecoveryTime(Date.now() + delay)
}

export function formatRecoveryTime(timestamp: number) {
	const at = new Date(timestamp)
	return at.toLocaleString('zh-CN', {
		...(at.toDateString() === new Date().toDateString()
			? {}
			: { month: 'long', day: 'numeric' }),
		hour: '2-digit',
		minute: '2-digit',
		hourCycle: 'h23',
	})
}
