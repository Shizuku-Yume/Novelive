import { afterEach, describe, expect, it, vi } from 'vitest'
// 注入最小 DOM（见 fixtures/mini-dom.ts）
import '../fixtures/mini-dom'

// 动态 import 是加载顺序要求：route-transition 顶层 import react-dom，
// 必须等 mini-dom 先把 DOM 注入全局再求值（react-dom 的 canUseDOM 在
// 模块加载时固定），静态 import 会把求值顺序倒过来。
const {
	canUseViewTransitions,
	runNavigationWithViewTransition,
	navigationHoldActive,
	subscribeNavigationHold,
} = await import('../../packages/ui/src/shell/route-transition')
const { HeldRoutes } = await import('../../packages/ui/src/shell/HeldRoutes')

afterEach(() => {
	vi.unstubAllGlobals()
	// defineProperty 打上的 startViewTransition 不属于 stubGlobal 体系，
	// 每个用例结束后手动摘除，避免泄漏进下一个用例。
	delete (document as Partial<Document>).startViewTransition
})

/**
 * 给真实 document 打 startViewTransition。不能用 vi.stubGlobal 展开拷贝：
 * document 的原生方法（createElement 等）挂在原型链上，{...document}
 * 只拷自有属性，React 渲染会拿不到 createElement 直接崩。
 */
function stubStartViewTransition(
	implementation: (callback: () => void) => {
		finished: Promise<void>
		updateCallbackDone: Promise<void>
	},
) {
	Object.defineProperty(document, 'startViewTransition', {
		value: implementation,
		configurable: true,
		writable: true,
	})
}

function stubMatchMedia(reduced = false) {
	Object.defineProperty(window, 'matchMedia', {
		// 只匹配包含 'reduce' 的媒体查询——canUseViewTransitions 只关心
		// prefers-reduced-motion，其余查询一律 matches: false 才不失真
		value: (query: string) => ({
			matches: query.includes('reduce') ? reduced : false,
			addEventListener() {},
			removeEventListener() {},
		}),
		configurable: true,
		writable: true,
	})
}

function vtStub() {
	return {
		finished: Promise.resolve(),
		updateCallbackDone: Promise.resolve(),
	}
}

describe('canUseViewTransitions', () => {
	it('浏览器不支持 startViewTransition 时返回 false', () => {
		stubMatchMedia()
		expect(canUseViewTransitions({} as Document)).toBe(false)
	})

	it('支持且未减弱动效时返回 true', () => {
		stubMatchMedia()
		const doc = { startViewTransition: () => ({}) } as unknown as Document
		expect(canUseViewTransitions(doc)).toBe(true)
	})

	it('prefers-reduced-motion 时即使支持也返回 false（尊重用户减弱动效）', () => {
		stubMatchMedia(true)
		const doc = { startViewTransition: () => ({}) } as unknown as Document
		expect(canUseViewTransitions(doc)).toBe(false)
	})
})

describe('runNavigationWithViewTransition', () => {
	it('导航同步执行：历史写在调用返回前落地（写湮灭/覆盖不存在）', () => {
		stubMatchMedia()
		stubStartViewTransition((callback: () => void) => {
			callback()
			return vtStub()
		})
		const order: string[] = []
		runNavigationWithViewTransition(() => {
			order.push('navigate')
		})
		order.push('after-call')
		// 顺序正确性（m4 回归防线）：navigate 的 pushState 必须同步落在
		// 调用里——推迟到回调会让「写时尚未挪走的地址」把同片段直写变成
		// no-op（浏览器无事件无察觉），导航随后覆盖掉写入意图。
		expect(order).toEqual(['navigate', 'after-call'])
	})

	it('过渡期间挂起渲染锁，回调里经 flushSync 释放（捕获正确性）', () => {
		stubMatchMedia()
		let releaseContext = ''
		stubStartViewTransition((callback: () => void) => {
			callback()
			releaseContext = navigationHoldActive() ? 'still-held' : 'released'
			return vtStub()
		})
		expect(navigationHoldActive()).toBe(false)
		runNavigationWithViewTransition(() => {})
		// 回调同步执行的桩里，调用返回后锁已经历「挂起→释放」全周期
		expect(navigationHoldActive()).toBe(false)
		expect(releaseContext).toBe('released')
	})

	it('回调执行前锁处于挂起状态', () => {
		stubMatchMedia()
		let heldDuringCallbackSetup = false
		stubStartViewTransition(() => {
			// 回调不立即执行（模拟真实浏览器等待渲染步），此刻锁必须挂着
			heldDuringCallbackSetup = navigationHoldActive()
			return vtStub()
		})
		runNavigationWithViewTransition(() => {})
		expect(heldDuringCallbackSetup).toBe(true)
		expect(navigationHoldActive()).toBe(true)
	})

	it('popstate 抢占时锁被抢先释放（挤掉导航的正确收敛前提）', () => {
		stubMatchMedia()
		stubStartViewTransition(() => vtStub()) // 回调永不执行的最坏情况
		runNavigationWithViewTransition(() => {})
		expect(navigationHoldActive()).toBe(true)
		// 模拟直写 location.hash 引发的 popstate：锁必须立即释放——否则
		// 中间导航永不物化，后续回到原路由拿不到重挂载（m4 实测失败模式）
		window.dispatchEvent(new window.Event('popstate') as Event)
		expect(navigationHoldActive()).toBe(false)
	})

	it('updateCallbackDone 拒绝（过渡被跳过）时兜底释放锁', async () => {
		stubMatchMedia()
		const { promise: updateCallbackDone, reject: rejectUpdate } =
			Promise.withResolvers<void>()
		stubStartViewTransition(() => ({
			finished: Promise.resolve(),
			updateCallbackDone,
		}))
		runNavigationWithViewTransition(() => {})
		expect(navigationHoldActive()).toBe(true)
		rejectUpdate(new Error('skipped'))
		await Promise.resolve()
		expect(navigationHoldActive()).toBe(false)
	})

	it('navigate 抛错时锁立即释放且错误照常上抛', () => {
		stubMatchMedia()
		stubStartViewTransition(() => vtStub())
		expect(() =>
			runNavigationWithViewTransition(() => {
				throw new Error('nav failed')
			}),
		).toThrow('nav failed')
		expect(navigationHoldActive()).toBe(false)
	})

	it('不支持过渡时不挂锁、不调用 startViewTransition、直接同步导航', () => {
		stubMatchMedia()
		// mini-dom 的 document 没有 startViewTransition
		let navigated = false
		runNavigationWithViewTransition(() => {
			navigated = true
		})
		expect(navigated).toBe(true)
		expect(navigationHoldActive()).toBe(false)
	})

	it('reduced-motion 时不挂锁不包裹过渡', () => {
		stubMatchMedia(true)
		let vtCalled = false
		stubStartViewTransition(() => {
			vtCalled = true
			return vtStub()
		})
		let navigated = false
		runNavigationWithViewTransition(() => {
			navigated = true
		})
		expect(navigated).toBe(true)
		expect(vtCalled).toBe(false)
		expect(navigationHoldActive()).toBe(false)
	})

	it('finished rejection 被吞掉，不产生未处理 rejection', () => {
		stubMatchMedia()
		const finished = Promise.reject(new Error('skipped'))
		finished.catch(() => {}) // 防止本测试自身的未处理 rejection 先于被测代码
		stubStartViewTransition((callback: () => void) => {
			callback()
			return { finished, updateCallbackDone: Promise.resolve() }
		})
		let navigated = false
		runNavigationWithViewTransition(() => {
			navigated = true
		})
		expect(navigated).toBe(true)
	})

	it('挂起锁订阅者能观察到完整的挂起-释放周期', () => {
		stubMatchMedia()
		stubStartViewTransition((callback: () => void) => {
			callback()
			return vtStub()
		})
		const seen: boolean[] = []
		const unsubscribe = subscribeNavigationHold(() => {
			seen.push(navigationHoldActive())
		})
		runNavigationWithViewTransition(() => {})
		// 挂起时通知 true，释放时通知 false——main.tsx 的挂起层据此重渲染
		expect(seen).toEqual([true, false])
		unsubscribe()
	})

	it('端到端顺序：写地址在点击后发生时永远胜出', async () => {
		// m4 回归的端到端不变量：导航历史同步落地后，随后的直写必然是
		// 真实变更，后到者胜出。用真实路由验证最终落点。
		const { act, createElement: h } = await import('react')
		const { createRoot } = await import('react-dom/client')
		const { MemoryRouter, useNavigate, useLocation } = await import(
			'react-router-dom'
		)
		stubMatchMedia()
		stubStartViewTransition((callback: () => void) => {
			callback()
			return vtStub()
		})
		const seen: string[] = []
		let doNavigate: ((to: string) => void) | undefined
		function Probe() {
			const navigate = useNavigate()
			const location = useLocation()
			doNavigate = (to: string) =>
				runNavigationWithViewTransition(() => navigate(to))
			seen.push(location.pathname)
			return null
		}
		const host = document.createElement('div')
		document.body.appendChild(host)
		const root = createRoot(host)
		await act(async () => {
			root.render(h(MemoryRouter, { initialEntries: ['/work/w1'] }, h(Probe)))
		})
		await act(async () => {
			doNavigate?.('/')
		})
		// 随后的跳转（等价于测试里写 location.hash='/import' 的效果）：
		// 导航早已同步落地，没有任何迟到回调能把它覆盖回去。
		await act(async () => {
			doNavigate?.('/import')
		})
		expect(seen[seen.length - 1]).toBe('/import')
		await act(async () => {
			root.unmount()
		})
		host.remove()
	})

})

describe('HeldRoutes 渲染挂起层', () => {
	// 用真实 React 渲染验证挂起语义本身（而非只验锁的状态机）：
	// 挂起中 Routes 必须钉在挂起前位置，释放后移动到导航目标位置。
	async function mountHeldRoutes() {
		const { act, createElement: h } = await import('react')
		const { createRoot } = await import('react-dom/client')
		const { MemoryRouter, Route, useLocation, useNavigate } = await import(
			'react-router-dom'
		)
		const locations: string[] = []
		let doNavigate: ((to: string) => void) | undefined
		// 探测组件渲染在 Routes 之内：它看到的 useLocation 就是 Routes
		// 实际匹配的 location——钉住与否直接体现在这里。
		function Probe() {
			const navigate = useNavigate()
			const location = useLocation()
			doNavigate = (to: string) =>
				runNavigationWithViewTransition(() => navigate(to))
			locations.push(location.pathname)
			return null
		}
		const host = document.createElement('div')
		document.body.appendChild(host)
		const root = createRoot(host)
		const tree = h(
			MemoryRouter,
			{ initialEntries: ['/work/w1'] },
			h(HeldRoutes, null, h(Route, { path: '*', element: h(Probe) })),
		)
		return {
			host,
			locations,
			act,
			async render() {
				await act(async () => {
					root.render(tree)
				})
			},
			async navigate(to: string) {
				await act(async () => {
					doNavigate?.(to)
				})
			},
			navigateSync(to: string) {
				doNavigate?.(to)
			},
			async flush() {
				await act(async () => {
					await Promise.resolve()
				})
			},
			async unmount() {
				await act(async () => {
					root.unmount()
				})
				host.remove()
			},
		}
	}

	it('非挂起状态下 Routes 跟随真实位置渲染', async () => {
		stubMatchMedia()
		stubStartViewTransition((callback: () => void) => {
			callback()
			return vtStub()
		})
		const view = await mountHeldRoutes()
		await view.render()
		expect(view.locations[view.locations.length - 1]).toBe('/work/w1')
		// 回调同步完成的桩里锁不留存，导航直接物化
		await view.navigate('/usage')
		expect(view.locations[view.locations.length - 1]).toBe('/usage')
		await view.unmount()
	})

	it('挂起期间位置钉在挂起前路由，释放后移动到导航目标', async () => {
		stubMatchMedia()
		// 回调不立即执行：锁持续挂起，直到我们在测试里手动触发回调
		let fireCallback: (() => void) | undefined
		stubStartViewTransition((callback: () => void) => {
			fireCallback = callback
			return vtStub()
		})
		const view = await mountHeldRoutes()
		await view.render()
		expect(view.locations[view.locations.length - 1]).toBe('/work/w1')

		// 同步导航：pushState 与 react-router 状态前进都同步落地，
		// 但视觉提交被挂起层按住——渲染出来的位置仍必须是 /work/w1
		view.navigateSync('/usage')
		await view.flush()
		expect(navigationHoldActive()).toBe(true)
		expect(view.locations[view.locations.length - 1]).toBe('/work/w1')

		// 释放（过渡回调经 flushSync 放开渲染）后：Routes 按真实位置
		// 重渲染，探测组件看到 /usage
		await view.act(async () => {
			fireCallback?.()
		})
		expect(navigationHoldActive()).toBe(false)
		expect(view.locations[view.locations.length - 1]).toBe('/usage')
		await view.unmount()
	})

	it('popstate 抢占时挂起层随锁释放而物化中间页', async () => {
		stubMatchMedia()
		stubStartViewTransition(() => vtStub()) // 回调永不执行的最坏情况
		const view = await mountHeldRoutes()
		await view.render()
		view.navigateSync('/usage')
		await view.flush()
		expect(navigationHoldActive()).toBe(true)
		expect(view.locations[view.locations.length - 1]).toBe('/work/w1')

		// 直写 hash/前进后退挤掉本次导航：popstate 抢先释放锁，
		// 钉住的位置必须立刻按真实路由物化
		await view.act(async () => {
			window.dispatchEvent(new window.Event('popstate') as Event)
		})
		expect(navigationHoldActive()).toBe(false)
		expect(view.locations[view.locations.length - 1]).toBe('/usage')
		await view.unmount()
	})
})
