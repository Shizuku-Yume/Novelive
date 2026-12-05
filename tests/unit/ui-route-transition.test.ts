import { afterEach, describe, expect, it, vi } from 'vitest'
// 注入最小 DOM（见 fixtures/mini-dom.ts）
import '../fixtures/mini-dom'

const { canUseViewTransitions, runWithViewTransition } = await import(
	'../../packages/ui/src/shell/route-transition'
)

afterEach(() => {
	vi.unstubAllGlobals()
})

describe('canUseViewTransitions', () => {
	function stubMatchMedia(reduced: boolean) {
		Object.defineProperty(window, 'matchMedia', {
			value: (query: string) => ({
				matches: query.includes('reduce') ? reduced : false,
				media: query,
				addEventListener() {},
				removeEventListener() {},
			}),
			configurable: true,
			writable: true,
		})
	}

	it('浏览器不支持 startViewTransition 时返回 false', () => {
		stubMatchMedia(false)
		expect(canUseViewTransitions({} as Document)).toBe(false)
	})

	it('支持且未减弱动效时返回 true', () => {
		stubMatchMedia(false)
		const doc = { startViewTransition: () => ({}) } as unknown as Document
		expect(canUseViewTransitions(doc)).toBe(true)
	})

	it('prefers-reduced-motion 时即使支持也返回 false（尊重用户减弱动效）', () => {
		stubMatchMedia(true)
		const doc = { startViewTransition: () => ({}) } as unknown as Document
		expect(canUseViewTransitions(doc)).toBe(false)
	})
})

describe('runWithViewTransition', () => {
	it('不支持过渡时直接同步执行突变', () => {
		Object.defineProperty(window, 'matchMedia', {
			value: () => ({
				matches: false,
				addEventListener() {},
				removeEventListener() {},
			}),
			configurable: true,
			writable: true,
		})
		// mini-dom 的 document 没有 startViewTransition
		let ran = false
		runWithViewTransition(() => {
			ran = true
		})
		expect(ran).toBe(true)
	})

	it('支持时突变经 startViewTransition 回调执行，finished rejection 被吞掉', async () => {
		Object.defineProperty(window, 'matchMedia', {
			value: () => ({
				matches: false,
				addEventListener() {},
				removeEventListener() {},
			}),
			configurable: true,
			writable: true,
		})
		let ran = false
		const finished = Promise.reject(new Error('skipped'))
		finished.catch(() => {}) // 防止本测试自身的未处理 rejection 先于被测代码
		const calls: number[] = []
		vi.stubGlobal('document', {
			...document,
			startViewTransition: (callback: () => void) => {
				calls.push(1)
				callback()
				return { finished }
			},
		})
		runWithViewTransition(() => {
			ran = true
		})
		expect(calls.length).toBe(1)
		expect(ran).toBe(true)
		vi.unstubAllGlobals()
	})
})

describe('runWithViewTransition 导航集成', () => {
	it('不支持过渡的环境里编程式导航照常完成（React Router 集成）', async () => {
		const { act, createElement: h } = await import('react')
		const { createRoot } = await import('react-dom/client')
		const { MemoryRouter, useNavigate, useLocation } = await import(
			'react-router-dom'
		)
		Object.defineProperty(window, 'matchMedia', {
			value: () => ({
				matches: false,
				addEventListener() {},
				removeEventListener() {},
			}),
			configurable: true,
			writable: true,
		})
		const seen: string[] = []
		function Probe() {
			const navigate = useNavigate()
			const location = useLocation()
			seen.push(location.pathname)
			return h(
				'button',
				{ onClick: () => runWithViewTransition(() => navigate('/target')) },
				'go',
			)
		}
		const host = document.createElement('div')
		document.body.appendChild(host)
		const root = createRoot(host)
		await act(async () => {
			root.render(h(MemoryRouter, { initialEntries: ['/'] }, h(Probe)))
		})
		const button = host.querySelector('button') as HTMLButtonElement
		await act(async () => {
			button.click()
		})
		// mini-dom 没有 startViewTransition：走 fallback 直执行，导航必须照样落地
		expect(seen).toEqual(['/', '/target'])
		await act(async () => {
			root.unmount()
		})
		host.remove()
	})
})
