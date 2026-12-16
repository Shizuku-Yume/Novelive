import type { ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, describe, expect, test } from 'vitest'
// 注入最小 DOM（见 fixtures/mini-dom.ts）；必须在任何 React 求值之前。
import '../fixtures/mini-dom'
import type { PreflightResult } from '@novelive/creator/contract'

// DOM 全局就绪之后再加载 React（canUseDOM 在模块加载时固定）。
const { act, createElement: h } = await import('react')
const { createRoot } = await import('react-dom/client')
const { MemoryRouter } = await import('react-router-dom')

const mounted: { unmount(): Promise<void> }[] = []

async function mount(node: ReactNode) {
	const host = document.createElement('div')
	document.body.appendChild(host)
	const root: Root = createRoot(host)
	await act(async () => {
		root.render(node)
	})
	const view = {
		host,
		root,
		async rerender(next: ReactNode) {
			await act(async () => {
				root.render(next)
			})
		},
		async unmount() {
			await act(async () => {
				root.unmount()
			})
			host.remove()
		},
	}
	mounted.push(view)
	return view
}

afterEach(async () => {
	while (mounted.length) await mounted.pop()?.unmount()
	document.body.innerHTML = ''
	Reflect.deleteProperty(window, 'novelive')
})

function installBridge(result: PreflightResult) {
	Object.defineProperty(window, 'novelive', {
		value: {
			call(command: string) {
				if (command !== 'config.preflight') {
					return { promise: Promise.reject(new Error(command)), cancel() {} }
				}
				return { promise: Promise.resolve(result), cancel() {} }
			},
			on() {
				return () => {}
			},
		},
		configurable: true,
	})
}

function preflightRow(
	overrides: Partial<PreflightResult['roles'][number]> & {
		role: string
		slot: PreflightResult['roles'][number]['slot']
	},
): PreflightResult['roles'][number] {
	return {
		source: 'provider',
		vision: false,
		contextWindow: 8192,
		problems: [],
		...overrides,
	}
}

describe('formatPreflightSummary', () => {
	test('只点名 7 个制作组职务，chat-*/image 等非职务行不计入', async () => {
		const { formatPreflightSummary } = await import(
			'../../packages/ui/src/hooks/usePreflight'
		)
		const result: PreflightResult = {
			ok: false,
			roles: [
				preflightRow({
					role: 'writer',
					slot: 'writing',
					source: 'unassigned',
					problems: [
						{ problem: 'missing_model', role: 'writer', slot: 'writing' },
					],
				}),
				preflightRow({
					role: 'chat-archivist',
					slot: 'fast',
					problems: [
						{ problem: 'missing_key', role: 'chat-archivist', slot: 'fast' },
					],
				}),
				preflightRow({
					role: 'painterVariant',
					slot: 'fast',
					problems: [
						{ problem: 'missing_key', role: 'painterVariant', slot: 'fast' },
					],
				}),
				preflightRow({ role: 'producer', slot: 'main' }),
			],
		}
		const summary = formatPreflightSummary(result)
		// 不出现「Agent」与内部槽位名；差分快速并入「画师」职务名
		expect(summary).not.toContain('Agent')
		expect(summary).not.toContain('chat-archivist')
		expect(summary).not.toContain('painterVariant')
		expect(summary).toContain('编剧')
		expect(summary).toContain('画师')
		expect(summary).toContain('未分配模型')
		expect(summary).toContain('未填写 API Key')
		// 无问题角色不出现
		expect(summary).not.toContain('制片')
	})

	test('全部正常时输出为空串', async () => {
		const { formatPreflightSummary } = await import(
			'../../packages/ui/src/hooks/usePreflight'
		)
		const summary = formatPreflightSummary({
			ok: true,
			roles: [preflightRow({ role: 'writer', slot: 'writing' })],
		})
		expect(summary).toBe('')
	})
})

describe('ModelPreflightNotice', () => {
	test('预检全部通过时不渲染任何内容', async () => {
		installBridge({
			ok: true,
			roles: [preflightRow({ role: 'writer', slot: 'writing' })],
		})
		const { ModelPreflightNotice } = await import(
			'../../packages/ui/src/hooks/usePreflight'
		)
		const view = await mount(h(MemoryRouter, null, h(ModelPreflightNotice)))
		await act(async () => {
			await Promise.resolve()
		})
		expect(view.host.textContent).toBe('')
		await view.unmount()
	})

	test('有问题角色时列出角色与深链', async () => {
		installBridge({
			ok: false,
			roles: [
				preflightRow({
					role: 'art_supervisor',
					slot: 'visual',
					problems: [
						{
							problem: 'vision_required',
							role: 'art_supervisor',
							slot: 'visual',
						},
					],
				}),
			],
		})
		const { ModelPreflightNotice } = await import(
			'../../packages/ui/src/hooks/usePreflight'
		)
		const view = await mount(h(MemoryRouter, null, h(ModelPreflightNotice)))
		await act(async () => {
			await Promise.resolve()
		})
		expect(view.host.textContent).toContain('美术监修')
		expect(view.host.textContent).toContain('需要支持识图的模型')
		const link = [...view.host.querySelectorAll('a')].find((node) =>
			(node.getAttribute('href') ?? '').includes('/settings/models'),
		)
		expect(link).toBeTruthy()
		expect(link?.getAttribute('href')).toContain('tab=roles')
		await view.unmount()
	})
})

describe('usePreflight 的 config.changed 刷新（polish2612 gate）', () => {
	// 桥接存根：config.preflight 按序返回多张表，on 记录 event 订阅以便
	// 测试手动派发 config.changed / 无关事件。
	function installEventBridge(results: PreflightResult[]) {
		const queue = [...results]
		const handlers: ((envelope: {
			event: { type: string; payload: unknown }
		}) => void)[] = []
		let calls = 0
		Object.defineProperty(window, 'novelive', {
			value: {
				call(command: string) {
					if (command !== 'config.preflight')
						return { promise: Promise.reject(new Error(command)), cancel() {} }
					calls++
					const result = queue.length > 1 ? queue.shift() : queue[0]
					return { promise: Promise.resolve(result), cancel() {} }
				},
				on(event: string, handler: never) {
					if (event !== 'event') return () => {}
					handlers.push(handler)
					// 真实退订：把回调从派发清单里移除——usePreflight 的清理
					// 依赖它，卸载后残留的订阅是「组件已死仍在刷新」的来源。
					return () => {
						const index = handlers.indexOf(handler)
						if (index >= 0) handlers.splice(index, 1)
					}
				},
			},
			configurable: true,
		})
		return {
			handlers,
			calls: () => calls,
			emit(type: string) {
				for (const handler of handlers)
					handler({
						event: { type, payload: {} },
					})
			},
		}
	}

	const broken: PreflightResult = {
		ok: false,
		roles: [
			preflightRow({
				role: 'writer',
				slot: 'writing',
				source: 'unassigned',
				problems: [
					{ problem: 'missing_model', role: 'writer', slot: 'writing' },
				],
			}),
		],
	}
	const healthy: PreflightResult = {
		ok: true,
		roles: [preflightRow({ role: 'writer', slot: 'writing' })],
	}

	async function mountNotice() {
		const { ModelPreflightNotice } = await import(
			'../../packages/ui/src/hooks/usePreflight'
		)
		return mount(h(MemoryRouter, null, h(ModelPreflightNotice, null)))
	}

	test('挂载中的横幅在 config.changed 后重取预检表并消失', async () => {
		// 维护者路径：导入向导挂着横幅，用户去模型设置修完配置返回，
		// 同一个向导实例必须反映修复后的真值而不是停在旧警告上。
		const bridge = installEventBridge([broken, healthy])
		const view = await mountNotice()
		await act(async () => {
			await Promise.resolve()
		})
		expect(view.host.textContent).toContain('尚未完成模型配置')
		expect(bridge.calls()).toBe(1)
		await act(async () => {
			bridge.emit('config.changed')
			await Promise.resolve()
		})
		expect(bridge.calls()).toBe(2)
		expect(view.host.textContent ?? '').not.toContain('尚未完成配置')
		await view.unmount()
	})

	test('无关事件不触发重取；卸载后事件不再写入状态', async () => {
		const bridge = installEventBridge([broken, healthy])
		const view = await mountNotice()
		await act(async () => {
			await Promise.resolve()
		})
		expect(bridge.calls()).toBe(1)
		await act(async () => {
			bridge.emit('library.changed')
			await Promise.resolve()
		})
		expect(bridge.calls()).toBe(1)
		await view.unmount()
		// 卸载时 usePreflight 的清理必须真正退订：事件处理器清单清空，
		// 再派发 config.changed 没有订阅者可触发——退订是 noop 的旧存根
		// 下残留的 handler 仍会重取预检表（calls 变 2），这里钉死真实语义。
		expect(bridge.handlers).toHaveLength(0)
		await act(async () => {
			bridge.emit('config.changed')
			await Promise.resolve()
		})
		expect(bridge.calls()).toBe(1)
	})
})
