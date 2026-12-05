import type { ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
// 注入最小 DOM（见 fixtures/mini-dom.ts）；必须在任何 React 求值之前。
import '../fixtures/mini-dom'

const { act, createElement, useState } = await import('react')
const { createRoot } = await import('react-dom/client')
const { ElapsedTime } = await import(
	'../../packages/ui/src/pages/production/ElapsedTime'
)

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
		root,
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
	vi.useRealTimers()
})

const seconds = (ms: number) => `${Math.floor(ms / 1000)}s`

describe('ElapsedTime', () => {
	it('ticks every second without re-rendering its parent', async () => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date('2026-12-05T10:00:00Z'))
		let parentRenders = 0
		let leafRenders = 0
		function Parent() {
			parentRenders++
			return createElement(ElapsedTime, {
				since: Date.now() - 2000,
				format: (ms: number) => {
					leafRenders++
					return seconds(ms)
				},
			})
		}
		const view = await mount(createElement(Parent))
		const baseParent = parentRenders
		const baseLeaf = leafRenders
		expect(view.host.textContent).toBe('2s')

		// 走秒只翻新叶子：父组件函数不再执行，文本逐秒推进。
		await act(async () => {
			vi.advanceTimersByTime(1000)
		})
		expect(view.host.textContent).toBe('3s')
		await act(async () => {
			vi.advanceTimersByTime(2000)
		})
		expect(view.host.textContent).toBe('5s')
		expect(parentRenders).toBe(baseParent)
		expect(leafRenders).toBeGreaterThan(baseLeaf)
	})

	it('stops ticking when active flips false and freezes the reading', async () => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date('2026-12-05T10:00:00Z'))
		function Probe() {
			const [active, setActive] = useState(true)
			return createElement(
				'div',
				null,
				createElement(ElapsedTime, {
					since: Date.now(),
					format: seconds,
					active,
				}),
				createElement('button', {
					type: 'button',
					onClick: () => setActive(false),
				}),
			)
		}
		const view = await mount(createElement(Probe))
		await act(async () => {
			vi.advanceTimersByTime(3000)
		})
		expect(view.host.textContent).toContain('3s')
		// active=false 后 interval 拆除：再走表文本不变（冻结在读数上）。
		const button = view.host.querySelector('button')
		await act(async () => {
			button?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
		})
		const frozen = view.host.textContent
		await act(async () => {
			vi.advanceTimersByTime(5000)
		})
		expect(view.host.textContent).toBe(frozen)
	})

	it('renders fallback below the minimum threshold', async () => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date('2026-12-05T10:00:00Z'))
		const view = await mount(
			createElement(ElapsedTime, {
				since: Date.now() - 400,
				format: seconds,
				minimum: 1000,
				fallback: '—',
			}),
		)
		expect(view.host.textContent).toBe('—')
		await act(async () => {
			vi.advanceTimersByTime(1000)
		})
		expect(view.host.textContent).toBe('1s')
	})

	it('parses ISO string start times', async () => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date('2026-12-05T10:00:30Z'))
		const view = await mount(
			createElement(ElapsedTime, {
				since: '2026-12-05T10:00:00Z',
				format: seconds,
			}),
		)
		expect(view.host.textContent).toBe('30s')
	})
})
