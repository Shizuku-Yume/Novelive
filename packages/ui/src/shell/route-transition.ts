import { flushSync } from 'react-dom'

/**
 * 壳内导航的 View Transitions 包裹（D6）：支持 `document.startViewTransition`
 * 且用户未要求减弱动效时把导航的提交包进一次视图过渡，否则直接同步导航。
 * `view-transition-name: main` 在 AppShell.module.css 的主滚动容器上，伪元素
 * 动画时长/曲线在 base.css，三者共同构成完整过渡——这里只负责「什么时候包」。
 *
 * 为什么不用 react-router 自带的 viewTransition 选项：6.30 的实现只在数据
 * 路由器（createHashRouter/RouterProvider）里接线，本应用用声明式
 * <HashRouter>，该选项静默无效（已核实 @remix-run/router 的
 * viewTransitionOpts 只在数据路由器 navigate 流程里生成）。
 */
export function canUseViewTransitions(
	doc: Pick<Document, 'startViewTransition'>,
): boolean {
	if (typeof doc.startViewTransition !== 'function') return false
	if (typeof window === 'undefined' || typeof window.matchMedia !== 'function')
		return false
	return !window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/**
 * 路由渲染挂起锁。navigate() 写历史与通知 react-router 都是同步的，同步
 * 泳道的提交在微任务里就落——总抢在过渡捕获之前，旧快照会被染成新页面
 * （实测：冻结 ::view-transition-old 看到的是目标页）。唯一正确的解法是
 * 把「看见哪一路由」与「react-router 认为当前是哪一路由」解耦：挂起期间
 * main.tsx 的 Routes 按挂起前位置渲染，react-router 状态照常前进。
 *
 * 释放时机三条路径，先到先赢，幂等：
 * 1. 过渡回调里 flushSync 释放——提交落在捕获窗口内，新快照是真正的新
 *    页面（捕获正确性）。
 * 2. popstate 监听抢先释放——地址直写/前进后退把本次导航挤掉时，抢先
 *    于 react-router 自己的 popstate 处理放开渲染：此刻 react-router
 *    的状态仍是本次导航的目标，中间页得以真实物化（提交）一次，随后
 *    的再导航才有正确的卸载/重挂载语义（m4：书库点击被写 '/import'
 *    挤掉，ImportPage 必须先卸再挂才能回到向导初态）。本模块静态
 *    初始化即注册监听，先于 react-router 的 handlePop（后者在 Router
 *    挂载的 layout effect 里注册），同一事件里我们先跑。
 * 3. updateCallbackDone 拒绝兜底——过渡在捕获前被跳过时回调可能永不
 *    执行，不释放渲染就永远冻结。
 */
let holdActive = false
const holdListeners = new Set<() => void>()

export function subscribeNavigationHold(listener: () => void): () => void {
	holdListeners.add(listener)
	return () => {
		holdListeners.delete(listener)
	}
}

export function navigationHoldActive(): boolean {
	return holdActive
}

function engageNavigationHold(): void {
	holdActive = true
	for (const listener of holdListeners) listener()
}

function releaseNavigationHold(): void {
	if (!holdActive) return
	holdActive = false
	for (const listener of holdListeners) listener()
}

if (typeof window !== 'undefined')
	window.addEventListener('popstate', () => {
		// 只有挂起中的导航才需要抢先释放——无锁时 flushSync 纯属干扰，
		// 直写 hash 引发的每个 popstate 都强制同步提交会扰乱页面自身的
		// 渲染节奏（bible 等重页面的加载时序）。
		if (!holdActive) return
		flushSync(() => {
			releaseNavigationHold()
		})
	})

/**
 * 壳内导航的 View Transitions 包裹。历史写入必须同步落在事件回调里：
 * 推变异步化有两个已在真实测试里复现的失败模式——迟到的导航覆盖先到
 * 一步的地址直写（m4 回归之一）；以及更隐蔽的「写湮灭」——直写
 * location.hash 时地址还没被导航挪走，同片段赋值在浏览器里是彻底的
 * no-op（无 hashchange、无 popstate、无 href 变化，实测确认），任何
 * 守卫都无从察觉这次写入曾经发生，导航随后落地，写入意图凭空消失
 * （m4 回归之二）。navigate() 同步执行意味着 pushState 同步落地，点击、
 * 直写、程序化导航谁先谁后严格按处理顺序进入历史，湮灭与覆盖都不存在。
 *
 * 捕获正确性由挂起锁承担（见上），不依赖泳道：flushSync 不冲洗
 * transition 泳道（react-dom 的 flushSyncWork 实现里 syncTransitionLanes
 * =0），高负载下泳道渲染还会被 IPC 事件流打断饿死——m4 实测中间导航
 * 两秒后仍未物化。
 *
 * 数字导航（navigate(-1) 类历史移动）没有可预计算的目标地址，go() 的
 * 效果经历史遍历任务异步落地，本来就进不了捕获窗口；壳内当前无数字
 * 导航调用方。
 */
export function runNavigationWithViewTransition(
	routerNavigate: () => void,
): void {
	if (!canUseViewTransitions(document)) {
		routerNavigate()
		return
	}
	engageNavigationHold()
	try {
		routerNavigate()
	} catch (error) {
		releaseNavigationHold()
		throw error
	}
	const transition = document.startViewTransition(() => {
		flushSync(() => {
			releaseNavigationHold()
		})
	})
	transition.updateCallbackDone.catch(() => {
		releaseNavigationHold()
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
