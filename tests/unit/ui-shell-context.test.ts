import type { ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
// 注入最小 DOM（见 fixtures/mini-dom.ts）；必须在任何 React 求值之前。
import '../fixtures/mini-dom'

// DOM 全局就绪之后再加载 React：静态 import 会在 DOM 注入之前求值
// react-dom（canUseDOM 在模块加载时固定），因此这里用 top-level await 动态加载。
const { act, createElement: h } = await import('react')
const { createRoot } = await import('react-dom/client')
const { MemoryRouter, Routes, Route, useOutletContext } = await import(
	'react-router-dom'
)

/*
 * AppShell 快照隔离与 outletContext 记忆化的集成级验证（D6 级联治理）：
 * 真实挂载 AppShell，在 Outlet 里放一个计数渲染次数的消费页面——
 * 高频 production.snapshot 事件到达时，既不重建 outletContext 身份，
 * 也不重渲染消费页面（快照流被隔离进外部存储，唯一订阅者是侧边栏导航子树）。
 */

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

function installStorage() {
	const data = new Map<string, string>()
	Object.defineProperty(globalThis, 'localStorage', {
		value: {
			getItem: (key: string) => data.get(key) ?? null,
			setItem: (key: string, value: string) =>
				void data.set(key, String(value)),
			removeItem: (key: string) => void data.delete(key),
			clear: () => data.clear(),
		},
		configurable: true,
		writable: true,
	})
}

type NoveliveEvent = 'creator.ready' | 'creator.down' | 'event' | 'package.open'

function installNovelive() {
	const handlers = new Map<NoveliveEvent, Set<(payload: unknown) => void>>()
	const novelive = {
		call() {
			return { promise: new Promise(() => {}), cancel() {} }
		},
		on(event: NoveliveEvent, handler: (payload: unknown) => void) {
			let set = handlers.get(event)
			if (!set) {
				set = new Set()
				handlers.set(event, set)
			}
			set.add(handler)
			return () => set?.delete(handler)
		},
		host: {
			appState: async () => ({
				creator: 'ready' as const,
				generation: 1,
				breakerOpen: false,
				logDir: '/tmp',
				homeDir: '/tmp',
			}),
			installed: { list: async () => [] },
		},
	}
	;(window as unknown as { novelive?: unknown }).novelive = novelive
	return {
		emit(event: NoveliveEvent, payload: unknown) {
			for (const handler of handlers.get(event) ?? []) handler(payload)
		},
	}
}

beforeEach(() => {
	installStorage()
	Object.defineProperty(window, 'matchMedia', {
		value: () => ({
			matches: false,
			addEventListener() {},
			removeEventListener() {},
		}),
		configurable: true,
		writable: true,
	})
	// mini-dom 元素没有 scrollTo（AppShell 换页滚回顶部用）：补原型级最小桩
	const proto = (window as unknown as { HTMLElement: { prototype: object } })
		.HTMLElement.prototype as Record<string, unknown>
	if (!proto.scrollTo) proto.scrollTo = () => {}
})

afterEach(async () => {
	while (mountedViews.length) {
		await mountedViews.pop()?.unmount()
	}
	document.body.innerHTML = ''
	delete (window as unknown as { novelive?: unknown }).novelive
})

function snapshotEvent(workId: string, published: number) {
	return {
		scope: 'app',
		scopeId: 'production',
		event: {
			type: 'production.snapshot',
			payload: {
				workId,
				chapters: Array.from({ length: published + 1 }, (_, index) => ({
					chapterId: `c${index}`,
					status: index < published ? 'published' : 'draft',
				})),
			},
		},
	}
}

describe('AppShell 快照级联隔离（集成）', () => {
	it('高频 production.snapshot 不重渲染 Outlet 消费页面，outletContext 身份稳定', async () => {
		const bridge = installNovelive()
		const { AppShell } = await import('../../packages/ui/src/shell/AppShell')
		let consumerRenders = 0
		const contexts: object[] = []
		function Consumer() {
			consumerRenders += 1
			const context = useOutletContext()
			contexts.push(context as object)
			return h('p', null, '消费页面')
		}
		const view = await mount(
			h(
				MemoryRouter,
				{ initialEntries: ['/'] },
				h(
					Routes,
					null,
					h(
						Route,
						{ path: '/', element: h(AppShell) },
						h(Route, { index: true, element: h(Consumer) }),
					),
				),
			),
		)
		await act(async () => {
			await Promise.resolve()
		})
		expect(view.host.textContent).toContain('消费页面')
		const baselineRenders = consumerRenders
		const baselineContext = contexts.at(-1)
		expect(baselineContext).toBeTruthy()

		// 连发多次高频快照：AppShell state 时代每次都会全壳重渲染
		for (let count = 1; count <= 5; count++) {
			await act(async () => {
				bridge.emit('event', snapshotEvent('w1', count))
			})
		}
		// 消费页面一次都不该多渲染；上下文身份保持同一引用
		expect(consumerRenders).toBe(baselineRenders)
		expect(contexts.at(-1)).toBe(baselineContext)
		await view.unmount()
	})

	it('侧边栏三段导航容器内接线共享滑动指示器', async () => {
		installNovelive()
		const { AppShell } = await import('../../packages/ui/src/shell/AppShell')
		const view = await mount(
			h(
				MemoryRouter,
				{ initialEntries: ['/'] },
				h(
					Routes,
					null,
					h(
						Route,
						{ path: '/', element: h(AppShell) },
						h(Route, { index: true, element: h('p', null, '首页') }),
					),
				),
			),
		)
		const nav = view.host.querySelector('nav[aria-label="全局导航"]')
		expect(nav).toBeTruthy()
		// 滑动指示器渲染在导航容器内（axis=y 纵向跟随激活项）
		const indicator = nav?.querySelector('span[data-visible]')
		expect(indicator, '全局导航必须接线共享滑动指示器').toBeTruthy()
		expect(indicator?.getAttribute('aria-hidden')).toBe('true')
		await view.unmount()
	})
})
