import { useRef, useSyncExternalStore } from 'react'
import { Routes, useLocation } from 'react-router-dom'
import {
	navigationHoldActive,
	subscribeNavigationHold,
} from './route-transition'

/**
 * 路由过渡的渲染挂起层（D6 捕获正确性，见 shell/route-transition.ts）：
 * 挂起期间 Routes 仍按挂起前位置匹配——react-router 的状态已同步前进，
 * 但新路由的视觉提交被按住，浏览器捕获旧快照时看到的才是旧页面；
 * 锁释放（过渡回调/popstate 抢占/跳过兜底）后按真实位置渲染。
 * 非挂起期间 frozen 跟随真实位置，与裸 Routes 完全等价。
 */
export function HeldRoutes({ children }: { children: React.ReactNode }) {
	const location = useLocation()
	const held = useSyncExternalStore(
		subscribeNavigationHold,
		navigationHoldActive,
	)
	const frozen = useRef(location)
	if (!held) frozen.current = location
	return <Routes location={held ? frozen.current : location}>{children}</Routes>
}
