import { useEffect, useLayoutEffect, useRef, useState } from 'react'

/** 关闭时沿用 CSS 退场时长；减弱动效下 --dur-exit 为 0ms，绘制前就移除覆盖层。 */
export function usePresence(open: boolean): {
	mounted: boolean
	state: 'enter' | 'exit'
} {
	const [retained, setRetained] = useState(open)

	useLayoutEffect(() => {
		if (open === retained) return
		if (open) {
			setRetained(true)
			return
		}
		const exitMs = Number.parseFloat(
			getComputedStyle(document.documentElement).getPropertyValue('--dur-exit'),
		)
		if (exitMs === 0) {
			setRetained(false)
			return
		}
		const timer = window.setTimeout(() => setRetained(false), exitMs)
		return () => window.clearTimeout(timer)
	}, [open, retained])

	return { mounted: open || retained, state: open ? 'enter' : 'exit' }
}

/** 关闭后沿用最后一次打开时的值，退场动画期间内容不会因父级清空状态而先消失 */
export function useRetained<T>(value: T, open: boolean): T {
	const retained = useRef(value)
	if (open) retained.current = value
	return retained.current
}

/** 延迟显示：delay 毫秒内不渲染，避免本地快速 IPC 的 spinner/骨架闪屏。
   计时器在卸载或 delay 变化时清理；reduced-motion 下同样按延迟走（显示与否不是动效，
   全局 token collapse 已覆盖后续入场动画）。 */
export function useDelayedVisible(delayMs: number): boolean {
	const [visible, setVisible] = useState(delayMs <= 0)
	useEffect(() => {
		if (delayMs <= 0) {
			setVisible(true)
			return
		}
		setVisible(false)
		const timer = window.setTimeout(() => setVisible(true), delayMs)
		return () => window.clearTimeout(timer)
	}, [delayMs])
	return visible
}
