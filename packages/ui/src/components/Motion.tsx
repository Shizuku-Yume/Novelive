import { useEffect, useRef, useState } from 'react'

export { Collapse } from './Collapse'

/** 进出场状态控制：打开时立刻挂载，关闭时先切换到 exit，等退场动画完成后卸载 */
export function usePresence(
	open: boolean,
	exitMs = 180,
): { mounted: boolean; state: 'enter' | 'exit' } {
	const [mounted, setMounted] = useState(open)
	const [state, setState] = useState<'enter' | 'exit'>(open ? 'enter' : 'exit')

	if (open) {
		if (!mounted) setMounted(true)
		if (state !== 'enter') setState('enter')
	} else if (mounted && state !== 'exit') {
		setState('exit')
	}

	useEffect(() => {
		if (open || !mounted) return
		const timer = window.setTimeout(() => setMounted(false), exitMs)
		return () => window.clearTimeout(timer)
	}, [open, mounted, exitMs])

	return { mounted, state }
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
