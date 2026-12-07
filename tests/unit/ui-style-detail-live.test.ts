import type { ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '../fixtures/mini-dom'

// mini-dom 必须先于 React 求值注入（canUseDOM 在模块加载时固定）——
// 动态 import 是本仓库 UI 测试的固定模式，非运行期选模块。
const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { MemoryRouter, Routes, Route } = await import('react-router-dom')
const { StyleDetailPage } = await import(
	'../../packages/ui/src/pages/styles/detail/StyleDetailPage'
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
	vi.unstubAllGlobals()
})

function makeStyle() {
	return {
		id: 'style-1',
		name: '柚子社',
		userDescription: '',
		generatedDescription: '',
		status: 'analyzing',
		referenceMode: 'samples',
		version: 0,
		steps: {
			classify: { state: 'done' },
			describe: { state: 'done' },
			// 关键：落盘读侧把 running 回落成 pending——DTO 里永无 running。
			samples: { state: 'pending' },
			trial: { state: 'pending' },
		},
		references: [],
		trials: [],
	}
}

type EventHandler = (envelope: unknown) => void

function stubNovelive(style: unknown) {
	const handlers = new Set<EventHandler>()
	const calls: { command: string; input: unknown }[] = []
	Object.assign(window, {
		novelive: {
			call(command: string, input: unknown) {
				calls.push({ command, input })
				if (command === 'styleLibrary.list')
					return { promise: Promise.resolve({ styles: [style] }), cancel() {} }
				if (command === 'styleLibrary.readFile')
					return {
						promise: Promise.resolve({
							bytesBase64: '',
							mimeType: 'image/png',
						}),
						cancel() {},
					}
				return { promise: Promise.resolve(style), cancel() {} }
			},
			on(type: string, handler: EventHandler) {
				if (type === 'event') handlers.add(handler)
				return () => handlers.delete(handler)
			},
		},
	})
	return {
		calls,
		emitProgress(payload: Record<string, unknown>) {
			for (const handler of handlers)
				handler({
					scope: 'app',
					scopeId: 'app',
					seq: 1,
					at: new Date().toISOString(),
					event: { type: 'styleLibrary.progress', payload },
				})
		},
	}
}

async function flush() {
	// 微任务冲刷：stub 的 IPC promise 链在几次周转内落定，不用 wall-clock。
	for (let index = 0; index < 10; index++) await Promise.resolve()
}

describe('StyleDetailPage live progress overlay', () => {
	it('marks the step running from live events even though persisted says pending', async () => {
		const bus = stubNovelive(makeStyle())
		const view = await mount(
			createElement(
				MemoryRouter,
				{ initialEntries: ['/styles/style-1'] },
				createElement(
					Routes,
					null,
					createElement(Route, {
						path: '/styles/:id',
						element: createElement(StyleDetailPage),
					}),
				),
			),
		)
		await act(flush)
		// 未发事件时：pending，且无停止按钮/进度计数
		expect(
			view.host
				.querySelector('[data-testid="style-step-samples"]')
				?.getAttribute('data-state'),
		).toBe('pending')
		expect(
			view.host.querySelector('[data-testid="style-progress-count"]'),
		).toBeNull()

		await act(async () => {
			bus.emitProgress({
				styleId: 'style-1',
				step: 'samples',
				state: 'running',
				detail: '生成样本',
				imagesDone: 3,
				imagesTotal: 8,
			})
			await flush()
		})
		expect(
			view.host
				.querySelector('[data-testid="style-step-samples"]')
				?.getAttribute('data-state'),
		).toBe('running')
		expect(
			view.host.querySelector('[data-testid="style-progress-count"]')
				?.textContent,
		).toBe('3/8')
		// 停止在 ⋯ 菜单里：点开菜单验证 style-stop 渲染（testId 经 Dropdown 透传）。
		const trigger = [...view.host.querySelectorAll('button')].find(
			(button) => button.getAttribute('aria-label') === '更多操作',
		)
		expect(trigger).toBeTruthy()
		await act(async () => {
			trigger?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
			await flush()
		})
		expect(document.querySelector('[data-testid="style-stop"]')).toBeTruthy()
	})

	it('shows static 已停止 chip when stopped and switches to 分析中 once running', async () => {
		const bus = stubNovelive(makeStyle())
		const view = await mount(
			createElement(
				MemoryRouter,
				{ initialEntries: ['/styles/style-1'] },
				createElement(
					Routes,
					null,
					createElement(Route, {
						path: '/styles/:id',
						element: createElement(StyleDetailPage),
					}),
				),
			),
		)
		await act(flush)
		const status = view.host.querySelector('[data-testid="style-status"]')
		expect(status?.textContent).toBe('已停止')
		expect(status?.querySelector('svg.lucide-loader-circle')).toBeNull()

		await act(async () => {
			bus.emitProgress({
				styleId: 'style-1',
				step: 'samples',
				state: 'running',
			})
			await flush()
		})
		expect(status?.textContent).toBe('分析中')
		expect(status?.querySelector('svg.lucide-loader-circle')).toBeTruthy()
	})

	it('flushes unsaved generatedDescription edits on unmount', async () => {
		const style = {
			...makeStyle(),
			status: 'review',
			generatedDescription: '线条：原线条',
			steps: {
				classify: { state: 'done' },
				describe: { state: 'done' },
				samples: { state: 'done' },
				trial: { state: 'done' },
			},
		}
		const bus = stubNovelive(style)
		const view = await mount(
			createElement(
				MemoryRouter,
				{ initialEntries: ['/styles/style-1'] },
				createElement(
					Routes,
					null,
					createElement(Route, {
						path: '/styles/:id',
						element: createElement(StyleDetailPage),
					}),
				),
			),
		)
		await act(flush)
		const textarea = view.host.querySelector<HTMLTextAreaElement>(
			'[data-testid="style-generated-description"] textarea[aria-label="线条"]',
		)
		expect(textarea).toBeTruthy()
		await act(async () => {
			if (!textarea) return
			textarea.value = '新线条描述'
			textarea.dispatchEvent(new Event('input', { bubbles: true }))
		})
		await view.unmount()
		await flush()
		const update = bus.calls.find(
			(entry) => entry.command === 'styleLibrary.updateDescription',
		)
		expect(update?.input).toEqual({
			styleId: 'style-1',
			generatedDescription: '线条：新线条描述',
		})
	})
})
