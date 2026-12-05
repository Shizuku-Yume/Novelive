import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, describe, expect, test, vi } from 'vitest'
// 注入最小 DOM（见 fixtures/mini-dom.ts）；必须在任何 React 求值之前。
import '../fixtures/mini-dom'
import type {
	ConfigUpdate,
	MaskedConfig,
	PreflightResult,
} from '@novelive/creator/contract'
import { createConfigStore } from '../../packages/creator/src/config'
import { createTestCipher } from '../fixtures/test-cipher'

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
	// @ts-expect-error 清理测试注入的桥接对象
	delete window.novelive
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
	test('每个有问题的角色一行短语，chat-* 合并为一条 Agent', async () => {
		const { formatPreflightSummary } = await import(
			'../../packages/ui/src/components/ModelPreflightNotice'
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
					role: 'chat-organizer',
					slot: 'fast',
					problems: [
						{ problem: 'missing_key', role: 'chat-organizer', slot: 'fast' },
					],
				}),
				preflightRow({ role: 'organizer', slot: 'fast' }),
			],
		}
		const summary = formatPreflightSummary(result)
		expect(summary).toContain('Agent')
		expect(summary).toContain('写手')
		expect(summary).toContain('未分配模型')
		expect(summary).toContain('未填写 API Key')
		// chat 角色不单独列名
		expect(summary).not.toContain('chat-organizer')
		// 无问题角色不出现
		expect(summary).not.toContain('整理')
	})

	test('全部正常时输出为空串', async () => {
		const { formatPreflightSummary } = await import(
			'../../packages/ui/src/components/ModelPreflightNotice'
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
			'../../packages/ui/src/components/ModelPreflightNotice'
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
					role: 'reviewer-visual',
					slot: 'visual',
					problems: [
						{
							problem: 'vision_required',
							role: 'reviewer-visual',
							slot: 'visual',
						},
					],
				}),
			],
		})
		const { ModelPreflightNotice } = await import(
			'../../packages/ui/src/components/ModelPreflightNotice'
		)
		const view = await mount(h(MemoryRouter, null, h(ModelPreflightNotice)))
		await act(async () => {
			await Promise.resolve()
		})
		expect(view.host.textContent).toContain('视觉审核')
		expect(view.host.textContent).toContain('需要支持识图的模型')
		const link = [...view.host.querySelectorAll('a')].find((node) =>
			(node.getAttribute('href') ?? '').includes('/settings/models'),
		)
		expect(link).toBeTruthy()
		expect(link?.getAttribute('href')).toContain('tab=roles')
		await view.unmount()
	})
})

describe('useProviders 脏草稿守卫（CFG-6）', () => {
	async function baseConfig() {
		const { createConfigStore } = await import(
			'../../packages/creator/src/config'
		)
		const { createTestCipher } = await import('../fixtures/test-cipher')
		const { mkdtemp, rm } = await import('node:fs/promises')
		const { tmpdir } = await import('node:os')
		const { join } = await import('node:path')
		const userData = await mkdtemp(join(tmpdir(), 'novelive-guard-cfg-'))
		try {
			const store = createConfigStore(userData, createTestCipher(), true)
			const config = await store.get()
			if ('configError' in config) throw new Error(config.configError.reason)
			return config
		} finally {
			await rm(userData, { recursive: true, force: true })
		}
	}

	function withProviders(
		config: Awaited<ReturnType<typeof baseConfig>>,
		providers: string[],
	) {
		return {
			...config,
			providers: providers.map((provider: string, index: number) => ({
				id: `p${index}`,
				name: provider,
				format: 'openai-completions' as const,
				compat: 'auto' as const,
				baseUrl: 'https://relay.invalid/v1',
				apiKeyMasked: '••••' as const,
				apiKeyLength: 4,
				models: [],
			})),
		}
	}

	test('切换供应商时有未保存修改 → 弹出确认对话框，取消后留在原供应商', async () => {
		const config = withProviders(await baseConfig(), ['甲供应商', '乙供应商'])
		Object.defineProperty(window, 'novelive', {
			value: {
				call: (command: string) => ({
					promise: Promise.reject(new Error(command)),
					cancel() {},
				}),
				on: () => () => {},
			},
			configurable: true,
		})
		const { ProvidersTab } = await import(
			'../../packages/ui/src/pages/settings/models/ProvidersTab'
		)
		const { ToastProvider } = await import(
			'../../packages/ui/src/components/Toast'
		)
		const view = await mount(
			h(
				MemoryRouter,
				null,
				h(ToastProvider, null, [
					h(ProvidersTab, {
						key: 'tab',
						config,
						addSignal: 0,
						update: () => Promise.resolve(config),
						migrateLegacy: () => Promise.resolve(config),
					}),
				]),
			),
		)
		// 编辑名称使草稿变脏
		const nameInput = view.host.querySelector('input')
		expect(nameInput).toBeTruthy()
		if (!nameInput) throw new Error('name input missing')
		await act(async () => {
			const setter = Object.getOwnPropertyDescriptor(
				window.HTMLInputElement.prototype,
				'value',
			)?.set
			setter?.call(nameInput, '改名')
			nameInput.dispatchEvent(new Event('input', { bubbles: true }))
		})
		// 点击另一个供应商
		const railButtons = [...view.host.querySelectorAll('nav button')]
		const target = railButtons.find((node) =>
			node.textContent?.includes('乙供应商'),
		)
		expect(target).toBeTruthy()
		if (!target) throw new Error('rail target missing')
		await act(async () => {
			;(target as HTMLElement).click()
		})
		// 确认对话框出现
		const dialog = document.body.querySelector('[role="dialog"]')
		expect(dialog?.textContent).toContain('未保存的修改')
		if (!dialog) throw new Error('dialog missing')
		// 取消：留在原供应商，草稿仍在
		const cancel = [...dialog.querySelectorAll('button')].find((node) =>
			node.textContent?.includes('取消'),
		)
		if (!cancel) throw new Error('cancel button missing')
		await act(async () => {
			;(cancel as HTMLElement).click()
		})
		// Modal 退出动画 180ms 后才卸载（usePresence）：不等墙钟，等结果——
		// 套件并行压满事件循环时定时器可能晚于任何固定 sleep 触发。
		await vi.waitFor(
			() => expect(document.body.querySelector('[role="dialog"]')).toBeFalsy(),
			{ timeout: 5_000 },
		)
		const stillInput = view.host.querySelector('input')
		expect(stillInput?.value).toBe('改名')
		await view.unmount()
	})

	function rejectBridge() {
		Object.defineProperty(window, 'novelive', {
			value: {
				call: (command: string) => ({
					promise: Promise.reject(new Error(command)),
					cancel() {},
				}),
				on: () => () => {},
			},
			configurable: true,
		})
	}

	async function providersTabNode(props: {
		config: MaskedConfig
		addSignal?: number
		update?: (patch: unknown) => Promise<MaskedConfig>
		migrateLegacy?: () => Promise<MaskedConfig>
	}) {
		const { ProvidersTab } = await import(
			'../../packages/ui/src/pages/settings/models/ProvidersTab'
		)
		const { ToastProvider } = await import(
			'../../packages/ui/src/components/Toast'
		)
		return h(
			MemoryRouter,
			null,
			h(ToastProvider, null, [
				h(ProvidersTab, {
					key: 'tab',
					config: props.config,
					addSignal: props.addSignal ?? 0,
					update: props.update ?? (() => Promise.resolve(props.config)),
					migrateLegacy:
						props.migrateLegacy ?? (() => Promise.resolve(props.config)),
				}),
			]),
		)
	}

	async function dirtyConnectionName(host: HTMLElement) {
		const nameInput = host.querySelector('input')
		if (!nameInput) throw new Error('name input missing')
		await act(async () => {
			const setter = Object.getOwnPropertyDescriptor(
				window.HTMLInputElement.prototype,
				'value',
			)?.set
			setter?.call(nameInput, '改名')
			nameInput.dispatchEvent(new Event('input', { bubbles: true }))
		})
	}

	async function fillAddProviderModal(dialog: Element, name: string) {
		// 对话框输入框经 <Field label> 包裹，没有独立 aria-label：
		// 按外层 label 的文本定位对应的 input。
		const fill = (label: string, value: string) => {
			const field = [...dialog.querySelectorAll('label')].find((node) =>
				node.textContent?.includes(label),
			)
			const input = field?.querySelector('input')
			if (!input) throw new Error(`${label} input missing`)
			const setter = Object.getOwnPropertyDescriptor(
				window.HTMLInputElement.prototype,
				'value',
			)?.set
			setter?.call(input, value)
			input.dispatchEvent(new Event('input', { bubbles: true }))
		}
		await act(async () => {
			fill('供应商名称', name)
			fill('接口地址', 'https://new-relay.invalid/v1')
		})
	}

	test('有未保存修改时添加供应商 → 先弹确认，不静默丢弃草稿', async () => {
		// 回归（CFG-6）：旧实现 handleAddProvider 直接 setSelectedId，
		// 未保存的连接草稿被悄悄丢弃。「添加供应商」按钮在页头（addSignal），
		// 所以现有供应商里必须有供应商才能构造出脏草稿。
		const config = withProviders(await baseConfig(), ['甲供应商', '乙供应商'])
		rejectBridge()
		const written: unknown[] = []
		const update = (patch: unknown) => {
			written.push(patch)
			return Promise.resolve(config)
		}
		// 先以 addSignal 0 挂载并弄脏草稿，再模拟页头按钮推动 addSignal，
		// 这正是产品里「编辑连接 → 点添加供应商」的顺序。
		const view = await mount(await providersTabNode({ config, update }))
		await dirtyConnectionName(view.host)
		await view.rerender(
			await providersTabNode({ config, update, addSignal: 1 }),
		)
		// addSignal 打开「添加供应商」对话框，填表提交
		const addDialog = [...document.body.querySelectorAll('[role="dialog"]')]
			.map((node) => node as HTMLElement)
			.find((node) => node.textContent?.includes('供应商名称'))
		if (!addDialog) throw new Error('add provider dialog missing')
		await fillAddProviderModal(addDialog, '丙供应商')
		const submit = [...addDialog.querySelectorAll('button')].find(
			(node) => node.textContent?.trim() === '添加供应商',
		)
		if (!submit) throw new Error('submit button missing')
		await act(async () => {
			;(submit as HTMLElement).click()
		})
		// 脏草稿必须先弹确认对话框，供应商尚未写入
		const confirmDialog = [...document.body.querySelectorAll('[role="dialog"]')]
			.map((node) => node as HTMLElement)
			.find((node) => node.textContent?.includes('未保存的修改'))
		expect(confirmDialog).toBeTruthy()
		expect(
			written.some((patch) => JSON.stringify(patch).includes('丙供应商')),
		).toBe(false)
		if (!confirmDialog) throw new Error('confirm dialog missing')
		// 放弃修改 → 新供应商写入并选上
		const discard = [...confirmDialog.querySelectorAll('button')].find((node) =>
			node.textContent?.includes('放弃修改'),
		)
		if (!discard) throw new Error('discard button missing')
		await act(async () => {
			;(discard as HTMLElement).click()
			// finishPendingSwitch 里的写入是异步的，等微任务排空
			await Promise.resolve()
			await Promise.resolve()
		})
		expect(
			written.some((patch) => JSON.stringify(patch).includes('丙供应商')),
		).toBe(true)
		await view.unmount()
	})

	test('迁移在干净草稿下直接开始并反馈结果（冒烟）', async () => {
		const base = await baseConfig()
		const legacyModels = {
			...base.models,
			fast: {
				...base.models.fast,
				model: 'legacy-fast',
				apiKey: 'legacy-key',
				baseUrl: 'https://legacy.invalid/v1',
			},
		}
		const preMigration: MaskedConfig = { ...base, models: legacyModels }
		const postMigration: MaskedConfig = {
			...withProviders(base, ['默认供应商']),
			models: legacyModels,
		}
		rejectBridge()
		let migrated = 0
		const migrateLegacy = () => {
			migrated += 1
			return Promise.resolve(postMigration)
		}
		const view = await mount(
			await providersTabNode({ config: preMigration, migrateLegacy }),
		)
		const button = [...view.host.querySelectorAll('button')].find((node) =>
			node.textContent?.includes('导入为供应商'),
		)
		if (!button) throw new Error('migrate button missing')
		await act(async () => {
			;(button as HTMLElement).click()
			await Promise.resolve()
			await Promise.resolve()
		})
		expect(migrated).toBe(1)
		// 无脏草稿时绝不弹确认对话框
		expect(
			[...document.body.querySelectorAll('[role="dialog"]')].some((node) =>
				node.textContent?.includes('未保存的修改'),
			),
		).toBe(false)
		await view.unmount()
	})

	test('未保存修改时调用迁移 → 不直接迁移，确认放弃后才执行（CFG-6）', async () => {
		// 回归（CFG-6）：旧实现 handleMigrateLegacy 迁移后把选择切到
		// 导入的第一个供应商，未保存的连接草稿被悄悄丢弃。
		// 迁移横幅只在零供应商安装渲染，而脏草稿需要已有供应商，
		// 产品 UI 里两者无法同时成立——但守卫必须在 dirty 时拦截：
		// 迁移本身支持幂等合并（后端把旧槽位并入现有供应商），
		// 一旦入口扩展或被再次触发，脏草稿不得静默丢弃。
		// 这里直接驱动 hook 验证守卫语义。
		const config = withProviders(await baseConfig(), ['甲供应商'])
		rejectBridge()
		let migrated = 0
		const migrateLegacy = () => {
			migrated += 1
			return Promise.resolve(config)
		}
		const { useProviders } = await import(
			'../../packages/ui/src/pages/settings/models/useProviders'
		)
		const { ToastProvider } = await import(
			'../../packages/ui/src/components/Toast'
		)
		type HookApi = ReturnType<typeof useProviders>
		let api: HookApi | undefined
		function Harness() {
			api = useProviders({
				config,
				addSignal: 0,
				update: () => Promise.resolve(config),
				migrateLegacy,
			})
			return null
		}
		const view = await mount(
			h(MemoryRouter, null, h(ToastProvider, null, [h(Harness, { key: 'x' })])),
		)
		const hook = () => {
			if (!api) throw new Error('hook not mounted')
			return api
		}
		expect(hook().dirty).toBe(false)
		// 弄脏连接草稿
		await act(async () => {
			hook().setDraft((prev) => (prev ? { ...prev, name: '改名' } : prev))
		})
		expect(hook().dirty).toBe(true)
		// dirty 状态下调迁移：不得直接执行，必须落入确认流程
		await act(async () => {
			await hook().handleMigrateLegacy()
		})
		expect(migrated).toBe(0)
		expect(hook().pendingSelectId).toBe('__migrate__')
		// 取消确认：迁移不发生，草稿保留
		await act(async () => {
			hook().discardPendingSwitch()
		})
		expect(migrated).toBe(0)
		expect(hook().dirty).toBe(true)
		// 再次调用并确认「放弃修改」→ 迁移执行
		await act(async () => {
			await hook().handleMigrateLegacy()
		})
		expect(migrated).toBe(0)
		await act(async () => {
			await hook().confirmPendingSwitch('discard')
			await Promise.resolve()
		})
		expect(migrated).toBe(1)
		await view.unmount()
	})
})

/**
 * 走真实 config store 产出 MaskedConfig 与后端预检表：
 * 形状永不与实现漂移；预检经 window.novelive 桥接喂给组件。
 */
async function realConfigStore(update?: ConfigUpdate) {
	const userData = await mkdtemp(join(tmpdir(), 'novelive-ui-preflight-'))
	try {
		const store = createConfigStore(userData, createTestCipher(), true)
		if (update) await store.update(update)
		const config = await store.get()
		if ('configError' in config) throw new Error(config.configError.reason)
		return { config, preflight: await store.preflight() }
	} finally {
		await rm(userData, { recursive: true, force: true })
	}
}

describe('RolesTab 顶部告警（CFG-3）', () => {
	async function mountRolesTab(config: MaskedConfig) {
		const { RolesTab } = await import(
			'../../packages/ui/src/pages/settings/models/RolesTab'
		)
		const { ToastProvider } = await import(
			'../../packages/ui/src/components/Toast'
		)
		const view = await mount(
			h(
				MemoryRouter,
				null,
				h(ToastProvider, null, [
					h(RolesTab, {
						key: 'tab',
						config,
						update: () => Promise.resolve(config),
						onGoProviders: () => {},
					}),
				]),
			),
		)
		// usePreflight 在 effect 里经桥接异步取表
		await act(async () => {
			await Promise.resolve()
		})
		return view
	}

	test('全新配置（零供应商模型）也展示无法运行告警，不只展示中性提示', async () => {
		// 回归：旧实现把告警门控在 hasAnyModel 上，半配置的旧用户永远看不到它。
		const { config, preflight } = await realConfigStore()
		expect(preflight.ok).toBe(false)
		installBridge(preflight)
		const view = await mountRolesTab(config)
		const warning = view.host.querySelector(
			'[data-testid="broken-roles-warning"]',
		)
		expect(warning).toBeTruthy()
		// 10 个生产角色 + 图片模型，全部未分配。
		expect(warning?.textContent).toContain('11')
		expect(warning?.textContent).toContain('写手')
		expect(warning?.textContent).toContain('图片模型')
		// 每个角色附带卡在哪一步的问题短语，与预检横幅措辞同源。
		expect(warning?.textContent).toContain('未分配模型')
		await view.unmount()
	})

	test('旧配置只填快速槽：告警列出其余角色且计数不含已就绪角色', async () => {
		// 旧 inheritFast 语义陷阱（CFG-3）：fast 槽完整后 main/writing/visual
		// 继承连接但缺自己的模型名；没有任何供应商模型时告警也必须出现。
		const { config, preflight } = await realConfigStore({
			models: {
				fast: {
					model: 'legacy-fast',
					apiKey: 'legacy-key',
					baseUrl: 'https://legacy.example.test/v1',
					contextWindow: 8192,
				},
			},
		})
		expect(config.providers).toHaveLength(0)
		installBridge(preflight)
		const view = await mountRolesTab(config)
		const warning = view.host.querySelector(
			'[data-testid="broken-roles-warning"]',
		)
		expect(warning).toBeTruthy()
		// 8 个生产角色（organizer 走 fast 槽已就绪）+ 图片模型。
		expect(warning?.textContent).toContain('9')
		expect(warning?.textContent).toContain('写手')
		expect(warning?.textContent).not.toContain('整理')
		await view.unmount()
	})

	test('预检全部通过时不渲染告警', async () => {
		installBridge({
			ok: true,
			roles: [preflightRow({ role: 'writer', slot: 'writing' })],
		})
		const { config } = await realConfigStore()
		const view = await mountRolesTab(config)
		expect(
			view.host.querySelector('[data-testid="broken-roles-warning"]'),
		).toBeFalsy()
		await view.unmount()
	})

	test('图片模型连接损坏计入告警计数与名单', async () => {
		// 回归：旧实现 brokenRoles 排除了 image 行，坏掉的图片连接
		// 永远不会出现在顶部横幅里。
		installBridge({
			ok: false,
			roles: [
				preflightRow({
					role: 'image',
					slot: 'image',
					source: 'unassigned',
					problems: [{ problem: 'missing_key', role: 'image', slot: 'image' }],
				}),
				preflightRow({ role: 'writer', slot: 'writing' }),
			],
		})
		const { config } = await realConfigStore()
		const view = await mountRolesTab(config)
		const warning = view.host.querySelector(
			'[data-testid="broken-roles-warning"]',
		)
		expect(warning).toBeTruthy()
		expect(warning?.textContent).toContain('1')
		expect(warning?.textContent).toContain('图片模型')
		expect(warning?.textContent).toContain('未填写 API Key')
		// 无问题的写手不出现。
		expect(warning?.textContent).not.toContain('写手')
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
			'../../packages/ui/src/components/ModelPreflightNotice'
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
		expect(view.host.textContent).toContain('以下模型角色无法运行')
		expect(bridge.calls()).toBe(1)
		await act(async () => {
			bridge.emit('config.changed')
			await Promise.resolve()
		})
		expect(bridge.calls()).toBe(2)
		expect(view.host.textContent ?? '').not.toContain('以下模型角色无法运行')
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
