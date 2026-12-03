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
const { MemoryRouter } = await import('react-router-dom')

function withRouter(node: ReactNode) {
	return createElement(MemoryRouter, null, node)
}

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

	it('shows the humanized reason, retry button, and collapsed detail for a failed reply', async () => {
		let retried = 0
		const view = await mount(
			withRouter(
				createElement(MessageStatusLine, {
					status: 'failed',
					error: {
						code: 'auth',
						message: '回复失败',
						detail: '401 invalid api key',
					},
					onRetry() {
						retried += 1
					},
				}),
			),
		)
		const line = view.host.querySelector('[role="status"]')
		// 失败行带 humanize 后的原因（auth → 模型授权类文案），而不是干巴巴的「失败」。
		expect(line?.textContent).toContain('失败')
		expect(line?.textContent?.length).toBeGreaterThan(2)
		// 原始 provider 文本不许出现在状态行，只能进折叠的详细信息。
		expect(line?.textContent).not.toContain('401')
		const retry = view.host.querySelector('button')
		expect(retry?.textContent).toContain('重试')
		await act(async () => {
			retry?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
		})
		expect(retried).toBe(1)
		// auth 类原因附模型设置链接。
		const link = view.host.querySelector('a[href="/settings/models"]')
		expect(link).toBeTruthy()
		// 详细信息折叠存在且装原始文本。
		const detail = view.host.querySelector('details, pre')
		expect(detail?.textContent).toContain('401 invalid api key')
	})

	it('humanizes model not_found with the model-specific copy, not the command override', async () => {
		// AG-1 核心场景：模型名配错时，失败原因必须指向模型配置，
		// 而不是命令错误的「找不到相关内容，请刷新后重试」——
		// code 是模型错误分类，走 kind 通道才不会被命令覆盖文案截胡。
		const view = await mount(
			withRouter(
				createElement(MessageStatusLine, {
					status: 'failed',
					error: { code: 'not_found', message: '回复失败' },
				}),
			),
		)
		const line = view.host.querySelector('[role="status"]')
		expect(line?.textContent).toContain('无法找到所选模型')
		expect(line?.textContent).not.toContain('找不到相关内容')
		// 模型配置类原因附设置链接。
		expect(view.host.querySelector('a[href="/settings/models"]')).toBeTruthy()
	})

	it('uses chat-specific copy for context_limit instead of chapter wording', async () => {
		// 会话不是章节：通用表里的「这一章」措辞在聊天语境里是错的表面。
		const view = await mount(
			withRouter(
				createElement(MessageStatusLine, {
					status: 'failed',
					error: { code: 'context_limit', message: '回复失败' },
				}),
			),
		)
		const line = view.host.querySelector('[role="status"]')
		expect(line?.textContent).toContain('会话内容超出')
		expect(line?.textContent).not.toContain('这一章')
	})

	it('offers retry for an interrupted (crash-recovered) reply', async () => {
		// 崩溃恢复出的中断占位与失败同一条死路：重发父级用户消息的分支逻辑
		// 两侧完全一致，中断不该没有出路（AG-1）。
		let retried = 0
		const view = await mount(
			createElement(MessageStatusLine, {
				status: 'interrupted',
				onRetry() {
					retried += 1
				},
			}),
		)
		const retry = [...view.host.querySelectorAll('button')].find((button) =>
			button.textContent?.includes('重试'),
		)
		expect(retry).toBeTruthy()
		await act(async () => {
			retry?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
		})
		expect(retried).toBe(1)
	})

	it('omits retry and settings link for non-config failures without a retry handler', async () => {
		const view = await mount(
			withRouter(
				createElement(MessageStatusLine, {
					status: 'failed',
					error: { code: 'network', message: '回复失败' },
				}),
			),
		)
		// 无重试句柄则不渲染重试按钮（折叠「详细信息」自己的开关不算）。
		const retry = [...view.host.querySelectorAll('button')].find((button) =>
			button.textContent?.includes('重试'),
		)
		expect(retry).toBeUndefined()
		const link = view.host.querySelector('a[href="/settings/models"]')
		expect(link).toBeNull()
	})
})
