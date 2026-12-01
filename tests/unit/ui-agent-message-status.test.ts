import type { ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
// 注入最小 DOM（见 fixtures/mini-dom.ts）；必须在任何 React 求值之前。
import '../fixtures/mini-dom'

// DOM 全局就绪之后再加载 React：静态 import 会在 DOM 注入之前求值
// react-dom（canUseDOM 在模块加载时固定），因此这里用 top-level await 动态加载。
const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { MessageStatusLine } = await import(
	'../../packages/ui/src/panels/agent/MessageView'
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
})

describe('MessageStatusLine', () => {
	it('shows the interrupted copy for a restored interrupted reply', async () => {
		const view = await mount(
			createElement(MessageStatusLine, { status: 'interrupted' }),
		)
		const line = view.host.querySelector('[role="status"]')
		expect(line).toBeTruthy()
		expect(line?.textContent).toContain('回复已中断')
		expect(line?.getAttribute('data-tone')).toBe('error')
	})

	it('reuses the existing cancelled and failed copy', async () => {
		const cancelled = await mount(
			createElement(MessageStatusLine, { status: 'cancelled' }),
		)
		const cancelledLine = cancelled.host.querySelector('[role="status"]')
		expect(cancelledLine?.textContent).toContain('已取消')
		expect(cancelledLine?.getAttribute('data-tone')).toBeNull()

		const failed = await mount(
			createElement(MessageStatusLine, { status: 'failed' }),
		)
		const failedLine = failed.host.querySelector('[role="status"]')
		expect(failedLine?.textContent).toContain('失败')
		expect(failedLine?.getAttribute('data-tone')).toBe('error')
	})
})
