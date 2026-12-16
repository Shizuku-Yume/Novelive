import { useCallback, useLayoutEffect, useRef } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'

export function useShellNavigation() {
	const { pathname } = useLocation()
	const navigate = useNavigate()
	const positions = useRef(new Map<string, Map<string, number>>())
	const content = useRef<HTMLElement>(null)
	const remember = useCallback(() => {
		const areas = content.current?.querySelectorAll<HTMLElement>(
			'[data-scroll-viewport]',
		)
		if (!areas) return
		const saved = new Map<string, number>()
		for (const [index, area] of Array.from(areas).entries())
			saved.set(area.dataset.testid ?? String(index), area.scrollTop)
		positions.current.set(pathname, saved)
	}, [pathname])
	useLayoutEffect(() => {
		const saved = positions.current.get(pathname)
		const areas = content.current?.querySelectorAll<HTMLElement>(
			'[data-scroll-viewport]',
		)
		if (!areas) return
		const dispose: (() => void)[] = []
		for (const [index, area] of Array.from(areas).entries()) {
			const target = saved?.get(area.dataset.testid ?? String(index)) ?? 0
			area.scrollTop = target
			// 书库先渲染加载占位，再接真实列表；等内容撑开后恢复，而不是记住被浏览器钳制的 0。
			if (area.scrollTop >= target || !area.firstElementChild) continue
			const resize = new ResizeObserver(() => {
				area.scrollTop = target
				if (area.scrollTop >= target) stop()
			})
			const stop = () => {
				resize.disconnect()
				area.removeEventListener('wheel', stop)
				area.removeEventListener('pointerdown', stop)
				area.removeEventListener('keydown', stop)
			}
			resize.observe(area.firstElementChild)
			area.addEventListener('wheel', stop, { passive: true })
			area.addEventListener('pointerdown', stop, { passive: true })
			area.addEventListener('keydown', stop)
			dispose.push(stop)
		}
		return () => {
			for (const stop of dispose) stop()
		}
	}, [pathname])
	const go = useCallback(
		(to: string) => {
			remember()
			navigate(to)
		},
		[navigate, remember],
	)
	return { content, go, remember }
}
