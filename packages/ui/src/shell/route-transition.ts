import { flushSync } from 'react-dom'

/**
 * 路由切换的 View Transitions 包裹（D6）：支持 `document.startViewTransition`
 * 且用户未要求减弱动效时，把导航突变包进一次视图过渡；否则直接同步执行。
 * `view-transition-name: main` 在 AppShell.module.css 的主滚动容器上，伪元素
 * 动画时长/曲线在 base.css，三者共同构成完整过渡——这里只负责「什么时候包」。
 *
 * 为什么不用 react-router 自带的 viewTransition 选项：6.30 的实现只在数据
 * 路由器（createHashRouter/RouterProvider）里接线，本应用用声明式
 * <HashRouter>，该选项静默无效（已核实 @remix-run/router 的
 * viewTransitionOpts 只在数据路由器 navigate 流程里生成）。
 *
 * flushSync：突变必须同步落进过渡回调，浏览器才能在新旧两帧之间做捕获。
 * 快速连续导航由浏览器自身的打断语义处理：新 startViewTransition 调用会
 * 跳过进行中的旧过渡（旧 finished 立即兑现），不挂起、不叠加。
 */
export function canUseViewTransitions(
	doc: Pick<Document, 'startViewTransition'>,
): boolean {
	if (typeof doc.startViewTransition !== 'function') return false
	if (typeof window === 'undefined' || typeof window.matchMedia !== 'function')
		return false
	return !window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

export function runWithViewTransition(mutate: () => void): void {
	if (!canUseViewTransitions(document)) {
		mutate()
		return
	}
	const transition = document.startViewTransition(() => {
		flushSync(() => {
			mutate()
		})
	})
	// finished 的 rejection 只在过渡被跳过（快速连续导航的本意）或更新回调
	// 抛错时出现；跳过是正常路径，这里显式吞掉避免未处理 rejection 误报进
	// shell 的最后一道错误边界。
	transition.finished.catch(() => {})
}

/**
 * 链接点击是否应该走应用内导航（而非浏览器默认行为）：
 * 与 react-router shouldProcessLinkClick 同语义——左键、无修饰键、
 * 无 target=_blank 类覆盖。侧边栏导航在 Electron 里没有新窗口语义，
 * 修饰点击与双击都退化为普通导航，不做防御性区分。
 */
export function shouldHandleNavClick(
	event: Pick<
		MouseEvent,
		'button' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'
	>,
): boolean {
	return (
		event.button === 0 &&
		!event.ctrlKey &&
		!event.metaKey &&
		!event.altKey &&
		!event.shiftKey
	)
}
