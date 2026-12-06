import type { ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
// 注入最小 DOM（见 fixtures/mini-dom.ts）；必须在任何 React 求值之前。
import '../fixtures/mini-dom'

// DOM 全局就绪之后再加载 React：静态 import 会在 DOM 注入之前求值
// react-dom（canUseDOM 在模块加载时固定），因此这里用 top-level await 动态加载。
const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const {
	measureIndicatorTarget,
	findActiveItem,
	SLIDING_INDICATOR_DEFAULT_SELECTOR,
	SlidingIndicator,
} = await import('../../packages/ui/src/components/SlidingIndicator')

afterAll(() => {
	vi.useRealTimers()
})

const mountedViews: { unmount(): Promise<void> }[] = []

async function mount(node: ReactNode) {
	const host = document.createElement('div')
	document.body.appendChild(host)
	const root: Root = createRoot(host)
	await act(async () => {
		root.render(node)
	})
	let done = false
	const view = {
		host,
		async unmount() {
			if (done) return
			done = true
			await act(async () => {
				root.unmount()
			})
			host.remove()
		},
	}
	mountedViews.push(view)
	return view
}

afterEach(async () => {
	while (mountedViews.length) {
		await mountedViews.pop()?.unmount()
	}
	document.body.innerHTML = ''
	vi.unstubAllGlobals()
})

describe('measureIndicatorTarget（纯测量）', () => {
	it('激活项相对容器定位：offset 之差给出 x/y，尺寸直接取用', () => {
		const rect = measureIndicatorTarget(
			{ offsetTop: 10, offsetLeft: 20 },
			{ offsetTop: 34, offsetLeft: 68, offsetWidth: 96, offsetHeight: 28 },
		)
		expect(rect).toEqual({ x: 48, y: 24, width: 96, height: 28 })
	})

	it('无激活项返回 null（指示器必须隐藏而非滑向 0,0）', () => {
		expect(
			measureIndicatorTarget({ offsetTop: 0, offsetLeft: 0 }, null),
		).toBeNull()
	})

	it('激活项折叠（零宽或零高）时返回 null', () => {
		const container = { offsetTop: 0, offsetLeft: 0 }
		expect(
			measureIndicatorTarget(container, {
				offsetTop: 4,
				offsetLeft: 4,
				offsetWidth: 0,
				offsetHeight: 28,
			}),
		).toBeNull()
		expect(
			measureIndicatorTarget(container, {
				offsetTop: 4,
				offsetLeft: 4,
				offsetWidth: 96,
				offsetHeight: 0,
			}),
		).toBeNull()
	})
})

describe('findActiveItem', () => {
	it('默认选择器命中 aria-selected / aria-current / data-active', () => {
		const container = document.createElement('div')
		const a = document.createElement('button')
		const b = document.createElement('button')
		b.setAttribute('aria-selected', 'true')
		container.appendChild(a)
		container.appendChild(b)
		expect(findActiveItem(container, SLIDING_INDICATOR_DEFAULT_SELECTOR)).toBe(
			b,
		)
		b.removeAttribute('aria-selected')
		a.setAttribute('data-active', 'true')
		expect(findActiveItem(container, SLIDING_INDICATOR_DEFAULT_SELECTOR)).toBe(
			a,
		)
		a.removeAttribute('data-active')
		expect(
			findActiveItem(container, SLIDING_INDICATOR_DEFAULT_SELECTOR),
		).toBeNull()
	})
})

/*
 * 行为用例共享的线束：容器 + 两个可选按钮 + 指示器。
 * mini-dom 的 ResizeObserver/MutationObserver 是空壳且 offset* 恒为 0，
 * 因此在挂载前给容器/按钮的实例贴上布局值（defineProperty 实例级覆盖），
 * 指示器 mount 时的首次测量才能量出非零矩形。
 */
function pinLayout(
	el: object,
	layout: {
		offsetWidth?: number
		offsetHeight?: number
		offsetTop?: number
		offsetLeft?: number
	},
) {
	for (const key of [
		'offsetWidth',
		'offsetHeight',
		'offsetTop',
		'offsetLeft',
	] as const) {
		Object.defineProperty(el, key, {
			value: layout[key] ?? 0,
			configurable: true,
		})
	}
}

/** 渲染前调用：给即将创建的元素排队布局值（按选择器在挂载后补贴无效——测量已在 mount 时完成）。
    这里改为预先创建好布局可控的按钮元素不可行（React 自建元素），
    所以线束改用 forwardRef 之外的手段：渲染后在 effect 重测前不可行。
    最简单可靠的路径：用原生 DOM 搭好容器与激活项，再用 createRef 直接喂给指示器。 */
function buildMeasuredContainer(activeKey: 'a' | 'b' | 'none') {
	const container = document.createElement('div')
	const a = document.createElement('button')
	const b = document.createElement('button')
	a.setAttribute('data-tab', 'a')
	b.setAttribute('data-tab', 'b')
	if (activeKey === 'a') a.setAttribute('aria-selected', 'true')
	if (activeKey === 'b') b.setAttribute('aria-selected', 'true')
	container.appendChild(a)
	container.appendChild(b)
	pinLayout(container, { offsetTop: 8, offsetLeft: 8 })
	pinLayout(a, {
		offsetTop: 12,
		offsetLeft: 24,
		offsetWidth: 80,
		offsetHeight: 32,
	})
	pinLayout(b, {
		offsetTop: 12,
		offsetLeft: 140,
		offsetWidth: 96,
		offsetHeight: 32,
	})
	document.body.appendChild(container)
	return { container, a, b }
}

const findIndicator = (host: HTMLElement) =>
	host.querySelector('span[data-visible]') as HTMLElement | null

describe('SlidingIndicator 行为', () => {
	function IndicatorHarness({
		containerRef,
		axis,
	}: {
		containerRef: { current: HTMLElement | null }
		axis?: 'x' | 'y' | 'both'
	}) {
		return createElement(SlidingIndicator, { containerRef, axis })
	}

	it('跟随激活项落位：transform 平移到相对坐标，宽高取激活项尺寸', async () => {
		vi.useFakeTimers()
		try {
			const { container } = buildMeasuredContainer('a')
			const containerRef = { current: container }
			const view = await mount(
				createElement(IndicatorHarness, { containerRef }),
			)
			const indicator = findIndicator(view.host)
			expect(indicator).toBeTruthy()
			expect(indicator?.getAttribute('data-visible')).toBe('true')
			// x = 24 - 8 = 16，y = 12 - 8 = 4
			expect(indicator?.style.transform).toBe('translate(16px, 4px)')
			expect(indicator?.style.width).toBe('80px')
			expect(indicator?.style.height).toBe('32px')
			await view.unmount()
			container.remove()
		} finally {
			vi.useRealTimers()
		}
	})

	it('axis=x 只横向滑动：y 分量钉在 0', async () => {
		vi.useFakeTimers()
		try {
			const { container } = buildMeasuredContainer('b')
			const containerRef = { current: container }
			const view = await mount(
				createElement(IndicatorHarness, { containerRef, axis: 'x' }),
			)
			const indicator = findIndicator(view.host)
			// x = 140 - 8 = 132；axis=x 时 y 恒为 0
			expect(indicator?.style.transform).toBe('translate(132px, 0px)')
			await view.unmount()
			container.remove()
		} finally {
			vi.useRealTimers()
		}
	})

	it('无激活项时隐藏：data-visible=false 且不写内联尺寸/位移', async () => {
		vi.useFakeTimers()
		try {
			const { container } = buildMeasuredContainer('none')
			const containerRef = { current: container }
			const view = await mount(
				createElement(IndicatorHarness, { containerRef }),
			)
			const indicator = findIndicator(view.host)
			expect(indicator?.getAttribute('data-visible')).toBe('false')
			expect(indicator?.style.width ?? '').toBe('')
			expect(indicator?.style.transform ?? '').toBe('')
			await view.unmount()
			container.remove()
		} finally {
			vi.useRealTimers()
		}
	})

	it('首次测量不开 transition（data-ready=false），双 rAF 后才启用', async () => {
		vi.useFakeTimers()
		try {
			const { container } = buildMeasuredContainer('a')
			const containerRef = { current: container }
			const view = await mount(
				createElement(IndicatorHarness, { containerRef }),
			)
			expect(findIndicator(view.host)?.getAttribute('data-ready')).toBe('false')
			// mini-dom 的 requestAnimationFrame 走 setTimeout(0)；嵌套 rAF 在 act 的
			// 任务队列里按 pending 逐轮结算（advanceTimersByTime 会被 React 的 work 循环
			// 抢先消费），runOnlyPendingTimers 逐层放出双重嵌套
			await act(async () => {
				vi.runOnlyPendingTimers()
			})
			await act(async () => {
				vi.runOnlyPendingTimers()
			})
			expect(findIndicator(view.host)?.getAttribute('data-ready')).toBe('true')
			await view.unmount()
			container.remove()
		} finally {
			vi.useRealTimers()
		}
	})
})

describe('Tabs 接线滑动指示器', () => {
	it('tablist 内渲染共享 SlidingIndicator（aria-hidden 指示元素存在）', async () => {
		const { Tabs } = await import('../../packages/ui/src/components/Tabs')
		const view = await mount(
			createElement(Tabs, {
				id: 'nav',
				tabs: [
					{ key: 'one', label: '一' },
					{ key: 'two', label: '二' },
				],
				active: 'one',
				onChange: () => {},
			}),
		)
		const tablist = view.host.querySelector('[role="tablist"]')
		expect(tablist).toBeTruthy()
		const indicator = tablist?.querySelector('span[data-visible]')
		expect(indicator, 'Tabs 必须渲染共享滑动指示器').toBeTruthy()
		expect(indicator?.getAttribute('aria-hidden')).toBe('true')
		await view.unmount()
	})

	it('激活 tab 带 aria-selected=true 供指示器定位，键盘导航翻转选中', async () => {
		const { Tabs } = await import('../../packages/ui/src/components/Tabs')
		const keys: string[] = []
		const view = await mount(
			createElement(Tabs, {
				id: 'kb',
				tabs: [
					{ key: 'one', label: '一' },
					{ key: 'two', label: '二' },
				],
				active: 'one',
				onChange: (key: string) => keys.push(key),
			}),
		)
		const first = view.host.querySelector('#kb-tab-one')
		expect(first?.getAttribute('aria-selected')).toBe('true')
		// roving tabindex：激活项 tabIndex=0，其余 -1，方向键循环切换交给 onChange
		expect(first?.getAttribute('tabindex')).toBe('0')
		expect(
			view.host.querySelector('#kb-tab-two')?.getAttribute('tabindex'),
		).toBe('-1')
		// mini-dom 未实现 document.getElementById：Tabs 键盘导航末尾的 focus 调用
		// 在完整 DOM 里把焦点移到新激活的 tab 上。这里补一个最小实现，验证整条
		// 方向键 → onChange → focus 链路不断裂。
		const doc = document as unknown as {
			getElementById?: (id: string) => HTMLElement | null
		}
		const original = doc.getElementById
		doc.getElementById = (id: string) => {
			const match = view.host.querySelector(`[id="${id}"]`)
			return (match as HTMLElement | null) ?? null
		}
		const tablist = view.host.querySelector('[role="tablist"]') as HTMLElement
		await act(async () => {
			tablist.dispatchEvent(
				new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
			)
		})
		expect(keys).toEqual(['two'])
		doc.getElementById = original
		await view.unmount()
	})
})
