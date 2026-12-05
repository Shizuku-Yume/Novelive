import type { JSX } from 'react'
import { useEffect, useRef, useState } from 'react'
import styles from './SlidingIndicator.module.css'

export const SLIDING_INDICATOR_DEFAULT_SELECTOR =
	'[aria-current], [aria-selected="true"], [data-active="true"]'

export type SlidingIndicatorRect = {
	x: number
	y: number
	width: number
	height: number
}

/** 纯测量逻辑（无 DOM 依赖，可单测）：激活项与容器的 offset 若在同一坐标系量取，
   二者之差即指示器相对容器的位移，尺寸直接取用；
   无激活项或激活项不可见（零尺寸）时返回 null（指示器隐藏而非滑向 0,0）。 */
export function measureIndicatorTarget(
	container: {
		offsetTop: number
		offsetLeft: number
	},
	active: {
		offsetTop: number
		offsetLeft: number
		offsetWidth: number
		offsetHeight: number
	} | null,
): SlidingIndicatorRect | null {
	if (!active) return null
	if (active.offsetWidth <= 0 || active.offsetHeight <= 0) return null
	return {
		x: active.offsetLeft - container.offsetLeft,
		y: active.offsetTop - container.offsetTop,
		width: active.offsetWidth,
		height: active.offsetHeight,
	}
}

/** 沿 offsetParent 链把元素位移累加到坐标系根，产出与纯测量函数同构的
   offset 快照。激活项与容器都走到同一坐标系根后，由 measureIndicatorTarget
   作差得到容器相对位置：真实浏览器里链沿定位祖先上溯（结果即页面坐标），
   无布局引擎的测试环境则两者各取原始 offset——两种语义一致。 */
function measureChain(el: HTMLElement): {
	offsetTop: number
	offsetLeft: number
	offsetWidth: number
	offsetHeight: number
} {
	let x = 0
	let y = 0
	let node: HTMLElement | null = el
	while (node) {
		x += node.offsetLeft ?? 0
		y += node.offsetTop ?? 0
		node = (node.offsetParent as HTMLElement | null) ?? null
	}
	return {
		offsetTop: y,
		offsetLeft: x,
		offsetWidth: el.offsetWidth ?? 0,
		offsetHeight: el.offsetHeight ?? 0,
	}
}

/** 在容器内查找激活项：默认匹配 aria-current / aria-selected / data-active。 */
export function findActiveItem(
	container: HTMLElement,
	activeSelector: string,
): HTMLElement | null {
	const hit = container.querySelector(activeSelector)
	return hit instanceof HTMLElement ? hit : null
}

/** 共享滑动选中指示器：渲染在 (position:relative) 容器内的绝对定位元素，
   随激活项移动/变形，transform 位移 + 尺寸过渡，首次测量不动画，
   无激活项时隐藏；prefers-reduced-motion 由全局 token collapse 覆盖 transition。 */
export function SlidingIndicator({
	containerRef,
	activeSelector = SLIDING_INDICATOR_DEFAULT_SELECTOR,
	axis = 'both',
	className,
}: {
	containerRef: React.RefObject<HTMLElement | null>
	/** 激活项选择器，默认 '[aria-current], [aria-selected="true"], [data-active="true"]' */
	activeSelector?: string
	/** 跟随方向：x 只横向滑动，y 只纵向滑动，both 两者皆动 */
	axis?: 'x' | 'y' | 'both'
	className?: string
}): JSX.Element {
	const [rect, setRect] = useState<SlidingIndicatorRect | null>(null)
	// 首次测量前不启用 transition，避免从 0,0 滑入
	const measuredOnce = useRef(false)
	const [ready, setReady] = useState(false)

	/* 用 passive effect 而非 useLayoutEffect：文档约定的拓扑是把指示器渲染在被测
	   容器内部（<nav ref>…<SlidingIndicator containerRef/>…</nav>），子组件的
	   layout effect 先于父宿主元素的 ref 挂载触发，那时 containerRef.current 必为
	   null；passive effect 在整个 commit（含全部 ref 挂载）之后才运行，两种拓扑下
	   都能拿到容器。容器更晚才挂载（条件渲染）时按帧有界重试。首次测量最晚晚一帧，
	   但指示器在量出矩形前 opacity 恒为 0、transition 由 data-ready 双 rAF 门控，
	   视觉上无缺陷。 */
	useEffect(() => {
		let resizeObserver: ResizeObserver | null = null
		let mutationObserver: MutationObserver | null = null
		let frame = 0
		let disposed = false

		const measure = (container: HTMLElement) => {
			const active = findActiveItem(container, activeSelector)
			// 两条链都走到坐标系根：同一坐标系作差即容器相对位置
			const next = measureIndicatorTarget(
				measureChain(container),
				active ? measureChain(active) : null,
			)
			setRect((prev) => {
				if (
					prev &&
					next &&
					prev.x === next.x &&
					prev.y === next.y &&
					prev.width === next.width &&
					prev.height === next.height
				) {
					return prev
				}
				if (!prev && !next) return prev
				return next
			})
			if (!measuredOnce.current) {
				measuredOnce.current = true
				// 双 rAF：等首帧无 transition 的落位绘制完成后再开启动画
				frame = requestAnimationFrame(() => {
					frame = requestAnimationFrame(() => {
						if (!disposed) setReady(true)
					})
				})
			}
		}

		const setup = (retriesLeft: number) => {
			if (disposed) return
			const container = containerRef.current
			if (!container) {
				// 容器还没挂载（条件渲染/更晚的 commit）：下一帧再试，有界（约 2 秒）
				if (retriesLeft > 0) {
					frame = requestAnimationFrame(() => setup(retriesLeft - 1))
				}
				return
			}

			measure(container)

			resizeObserver = new ResizeObserver(() => measure(container))
			resizeObserver.observe(container)
			const watchActive = () => {
				const active = findActiveItem(container, activeSelector)
				if (active) resizeObserver?.observe(active)
				return active
			}
			let observedActive = watchActive()

			// 激活项变化（aria/data 属性翻转、列表增删、文本改宽）时重测
			mutationObserver = new MutationObserver((mutations) => {
				for (const mutation of mutations) {
					if (mutation.type === 'attributes' || mutation.type === 'childList') {
						if (observedActive) resizeObserver?.unobserve(observedActive)
						observedActive = watchActive()
						measure(container)
						return
					}
				}
			})
			mutationObserver.observe(container, {
				attributes: true,
				attributeFilter: ['aria-current', 'aria-selected', 'data-active'],
				childList: true,
				subtree: true,
			})
		}

		setup(120)

		return () => {
			disposed = true
			cancelAnimationFrame(frame)
			resizeObserver?.disconnect()
			mutationObserver?.disconnect()
		}
	}, [containerRef, activeSelector])

	const moveX = axis !== 'y'
	const moveY = axis !== 'x'

	return (
		<span
			aria-hidden="true"
			data-ready={ready}
			data-visible={rect !== null}
			className={[styles.indicator, className].filter(Boolean).join(' ')}
			style={
				rect
					? {
							width: rect.width,
							height: rect.height,
							transform: `translate(${moveX ? rect.x : 0}px, ${moveY ? rect.y : 0}px)`,
						}
					: undefined
			}
		/>
	)
}
