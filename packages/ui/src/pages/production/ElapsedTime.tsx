import { useEffect, useState } from 'react'

/**
 * 自主走秒的已用时间叶子组件：interval 与 state 都收在这里，
 * 每秒的 tick 只重渲染这一片叶子，面板 / 弹窗主体一拍都不动。
 *
 * - `since`：起点的 unix 毫秒或 ISO 串；缺省时渲染 `fallback`（或不渲染）。
 * - `active`：false 时停表并冻结在末次取值（结束时不再空转 interval）。
 * - `format`：由调用方做本地化，组件本身不认识文案。
 */
export function ElapsedTime({
	since,
	format,
	active = true,
	minimum = 0,
	fallback = null,
}: {
	since?: number | string
	format(elapsedMs: number): string
	/** 运行中才走秒；停止后定格在最后读数，不再每秒重渲染。 */
	active?: boolean
	/** 小于这个毫秒数时不渲染（准备阶段不足一秒不出「1 秒」）。 */
	minimum?: number
	fallback?: React.ReactNode
}) {
	const origin = typeof since === 'string' ? Date.parse(since) : since
	const [now, setNow] = useState(() => Date.now())
	useEffect(() => {
		if (!active || origin === undefined || Number.isNaN(origin)) return
		const timer = setInterval(() => setNow(Date.now()), 1000)
		return () => clearInterval(timer)
	}, [active, origin])
	if (origin === undefined || Number.isNaN(origin)) return <>{fallback}</>
	const elapsed = Math.max(0, now - origin)
	if (elapsed < minimum) return <>{fallback}</>
	return <>{format(elapsed)}</>
}
