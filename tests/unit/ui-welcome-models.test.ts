import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, describe, expect, test } from 'vitest'
// 注入最小 DOM（见 fixtures/mini-dom.ts）；必须在任何 React 求值之前。
import '../fixtures/mini-dom'
import type {
	CommandInput,
	CommandOutput,
	ConfigUpdate,
	MaskedConfig,
} from '@novelive/creator/contract'
import { createConfigStore } from '../../packages/creator/src/config'
import { createTestCipher } from '../fixtures/test-cipher'

// DOM 全局就绪之后再加载 React 全家桶（canUseDOM 在模块加载时固定）。
const { act, createElement: h } = await import('react')
const { createRoot } = await import('react-dom/client')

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

/** 走真实 config store 产出 MaskedConfig，快照形状永不漂移。 */
async function emptySnapshot(): Promise<MaskedConfig> {
	const userData = await mkdtemp(join(tmpdir(), 'novelive-welcome-cfg-'))
	try {
		const store = createConfigStore(userData, createTestCipher(), true)
		const config = await store.get()
		if ('configError' in config) throw new Error(config.configError.reason)
		return config
	} finally {
		await rm(userData, { recursive: true, force: true })
	}
}

type Call = {
	command: string
	payload: unknown
}

/**
 * 安装最小 window.novelive 桥：记录每次调用，按命令名分派到测试给的实现；
 * 未覆盖的命令直接抛错，防止组件在测试里碰到真实后端。
 */
function installBridge(
	handlers: {
		[K in
			| 'model.testText'
			| 'model.testImage'
			| 'model.fetchProviderModels'
			| 'model.suggestCatalogCapabilities']?: (
			payload: never,
		) => Promise<unknown>
	},
) {
	const calls: Call[] = []
	Object.defineProperty(window, 'novelive', {
		value: {
			call(command: string, payload: unknown) {
				calls.push({ command, payload })
				const handler = handlers[command as keyof typeof handlers]
				const promise = handler
					? (handler as (input: unknown) => Promise<unknown>)(payload)
					: Promise.reject(new Error(`unexpected command ${command}`))
				return { promise, cancel: () => {} }
			},
		},
		configurable: true,
	})
	return calls
}

async function renderWelcome(options?: {
	config?: MaskedConfig
	onDone?: () => void
	updates?: ConfigUpdate[]
}) {
	const { WelcomeModels } = await import(
		'../../packages/ui/src/pages/welcome/WelcomeModels'
	)
	const config = options?.config ?? (await emptySnapshot())
	const updates = options?.updates ?? []
	const done = { count: 0 }
	const view = await mount(
		h(WelcomeModels, {
			config,
			update: (patch: ConfigUpdate) => {
				updates.push(patch)
				return Promise.resolve(config)
			},
			onDone: () => {
				done.count++
				options?.onDone?.()
			},
		}),
	)
	return { view, updates, done }
}

function fillInput(input: HTMLInputElement, value: string) {
	const nativeSetter = Object.getOwnPropertyDescriptor(
		HTMLInputElement.prototype,
		'value',
	)?.set
	nativeSetter?.call(input, value)
	input.dispatchEvent(new Event('input', { bubbles: true }))
}

function submitForm(host: HTMLElement) {
	const form = host.querySelector('form')
	if (!form) throw new Error('welcome form missing')
	form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
}

function fieldInput(host: HTMLElement, label: string): HTMLInputElement {
	for (const span of host.querySelectorAll('span')) {
		if (span.textContent !== label) continue
		const field = span.parentElement
		const input = field?.querySelector('input')
		if (input) return input as HTMLInputElement
	}
	throw new Error(`field ${label} not found`)
}

describe('WelcomeModels onboarding submit', () => {
	test('empty submit skips without writing any provider or assignment', async () => {
		installBridge({})
		const { view, updates, done } = await renderWelcome()
		await act(async () => {
			submitForm(view.host)
		})
		expect(done.count).toBe(1)
		expect(updates).toEqual([])
	})

	test('partial input fails validation inline and writes nothing', async () => {
		installBridge({})
		const { view, updates, done } = await renderWelcome()
		await act(async () => {
			fillInput(fieldInput(view.host, '快速模型'), 'gemini-3.8-flash')
		})
		await act(async () => {
			submitForm(view.host)
		})
		// 只填了模型名、没填 Key：行内提示、不写配置、不继续。
		expect(view.host.textContent).toContain('请填写 API Key。')
		expect(updates).toEqual([])
		expect(done.count).toBe(0)
	})

	test('invalid endpoint fails validation inline and writes nothing', async () => {
		installBridge({})
		const { view, updates, done } = await renderWelcome()
		await act(async () => {
			fillInput(fieldInput(view.host, '接口地址'), 'not-a-url')
			fillInput(fieldInput(view.host, 'API Key'), 'offline-key')
			fillInput(fieldInput(view.host, '快速模型'), 'gemini-3.8-flash')
		})
		await act(async () => {
			submitForm(view.host)
		})
		expect(view.host.textContent).toContain('接口地址无效，请检查接口地址。')
		expect(updates).toEqual([])
		expect(done.count).toBe(0)
	})

	test('image-only input requires at least one text model', async () => {
		installBridge({})
		const { view, updates, done } = await renderWelcome()
		await act(async () => {
			fillInput(fieldInput(view.host, 'API Key'), 'offline-key')
			fillInput(fieldInput(view.host, '图片模型'), 'image-model-x')
		})
		await act(async () => {
			submitForm(view.host)
		})
		expect(view.host.textContent).toContain('请至少填写一个文本模型。')
		expect(updates).toEqual([])
		expect(done.count).toBe(0)
	})

	test('successful text test continues and probes capabilities', async () => {
		const calls = installBridge({
			'model.suggestCatalogCapabilities': () =>
				Promise.resolve({ contextWindow: 1000000, vision: true }),
			'model.testText': () =>
				Promise.resolve({
					ok: true,
					capabilities: { forced_tool: { supported: true } },
				} satisfies CommandOutput<'model.testText'>),
		})
		const { view, updates, done } = await renderWelcome()
		await act(async () => {
			fillInput(fieldInput(view.host, '接口地址'), 'https://relay.invalid/v1')
			fillInput(fieldInput(view.host, 'API Key'), 'offline-key')
			fillInput(fieldInput(view.host, '快速模型'), 'gemini-3.8-flash')
		})
		await act(async () => {
			submitForm(view.host)
		})
		expect(done.count).toBe(1)
		expect(updates).toHaveLength(1)
		const textTest = calls.find(({ command }) => command === 'model.testText')
		if (!textTest) throw new Error('model.testText was never called')
		expect(
			(textTest.payload as CommandInput<'model.testText'>).probeCapabilities,
		).toBe(true)
		// 没有填写图片模型时不应触发图片测试。
		expect(
			calls.find(({ command }) => command === 'model.testImage'),
		).toBeUndefined()
	})

	test('configured image model is tested after the text test passes', async () => {
		const calls = installBridge({
			'model.suggestCatalogCapabilities': () =>
				Promise.resolve({ contextWindow: 1000000, vision: true }),
			'model.testText': () =>
				Promise.resolve({ ok: true } satisfies CommandOutput<'model.testText'>),
			'model.testImage': () =>
				Promise.resolve({
					generate: { ok: true, path: '/tmp/a.png', thumbnail: 't' },
					transparent: { ok: true, path: '/tmp/b.png', thumbnail: 't' },
					edit: { ok: true, path: '/tmp/c.png', thumbnail: 't' },
				} satisfies CommandOutput<'model.testImage'>),
		})
		const { view, done } = await renderWelcome()
		await act(async () => {
			fillInput(fieldInput(view.host, '接口地址'), 'https://relay.invalid/v1')
			fillInput(fieldInput(view.host, 'API Key'), 'offline-key')
			fillInput(fieldInput(view.host, '快速模型'), 'gemini-3.8-flash')
			fillInput(fieldInput(view.host, '图片模型'), 'image-model-x')
		})
		await act(async () => {
			submitForm(view.host)
		})
		expect(done.count).toBe(1)
		expect(
			calls.find(({ command }) => command === 'model.testImage'),
		).toBeTruthy()
	})

	test('test failure stays inline and only 仍然继续 navigates away', async () => {
		installBridge({
			'model.suggestCatalogCapabilities': () =>
				Promise.resolve({ contextWindow: 1000000, vision: true }),
			'model.testText': () =>
				Promise.reject({ code: 'auth', message: 'HTTP 401' }),
		})
		const { view, updates, done } = await renderWelcome()
		await act(async () => {
			fillInput(fieldInput(view.host, '接口地址'), 'https://relay.invalid/v1')
			fillInput(fieldInput(view.host, 'API Key'), 'offline-key')
			fillInput(fieldInput(view.host, '快速模型'), 'gemini-3.8-flash')
		})
		await act(async () => {
			submitForm(view.host)
		})
		// 配置已写入（有效输入），但测试失败：就地报错且不前进。
		expect(updates).toHaveLength(1)
		expect(done.count).toBe(0)
		expect(view.host.textContent).toContain(
			'鉴权失败，请检查接口地址、API Key 和模型名。',
		)
		const cont = [...view.host.querySelectorAll('button')].find(
			(button) => button.textContent === '仍然继续',
		)
		expect(cont).toBeTruthy()
		await act(async () => {
			cont?.click()
		})
		expect(done.count).toBe(1)
	})

	test('image capability failure blocks completion with the inline error', async () => {
		installBridge({
			'model.suggestCatalogCapabilities': () =>
				Promise.resolve({ contextWindow: 1000000, vision: true }),
			'model.testText': () =>
				Promise.resolve({ ok: true } satisfies CommandOutput<'model.testText'>),
			'model.testImage': () =>
				Promise.resolve({
					generate: { ok: true, path: '/tmp/a.png', thumbnail: 't' },
					transparent: { ok: true, path: '/tmp/b.png', thumbnail: 't' },
					edit: {
						ok: false,
						error: { code: 'unsupported', message: '图片编辑能力不支持' },
					},
				} satisfies CommandOutput<'model.testImage'>),
		})
		const { view, done } = await renderWelcome()
		await act(async () => {
			fillInput(fieldInput(view.host, '接口地址'), 'https://relay.invalid/v1')
			fillInput(fieldInput(view.host, 'API Key'), 'offline-key')
			fillInput(fieldInput(view.host, '快速模型'), 'gemini-3.8-flash')
			fillInput(fieldInput(view.host, '图片模型'), 'image-model-x')
		})
		await act(async () => {
			submitForm(view.host)
		})
		expect(done.count).toBe(0)
		expect(view.host.textContent).toContain('仍然继续')
	})

	test('probe reporting forced_tool unsupported blocks completion inline', async () => {
		installBridge({
			'model.suggestCatalogCapabilities': () =>
				Promise.resolve({ contextWindow: 1000000, vision: true }),
			'model.testText': () =>
				Promise.resolve({
					ok: true,
					capabilities: {
						forced_tool: { supported: false, detail: 'tools ignored' },
						strict_schema: { supported: true },
					},
				} satisfies CommandOutput<'model.testText'>),
		})
		const { view, updates, done } = await renderWelcome()
		await act(async () => {
			fillInput(fieldInput(view.host, '接口地址'), 'https://relay.invalid/v1')
			fillInput(fieldInput(view.host, 'API Key'), 'offline-key')
			fillInput(fieldInput(view.host, '快速模型'), 'gemini-3.8-flash')
		})
		await act(async () => {
			submitForm(view.host)
		})
		// 探测显式不支持强制工具调用：连接测试本身虽通过，仍按测试失败
		// 就地展示并给出「仍然继续」，绝不直接进下一步。
		expect(done.count).toBe(0)
		expect(updates).toHaveLength(1)
		expect(view.host.textContent).toContain(
			'该模型不支持制作必需的强制工具调用，请更换模型或供应商。',
		)
		expect(view.host.textContent).toContain('仍然继续')
	})

	test('probe reporting strict_schema unsupported blocks completion inline', async () => {
		installBridge({
			'model.suggestCatalogCapabilities': () =>
				Promise.resolve({ contextWindow: 1000000, vision: true }),
			'model.testText': () =>
				Promise.resolve({
					ok: true,
					capabilities: {
						forced_tool: { supported: true },
						strict_schema: { supported: false },
					},
				} satisfies CommandOutput<'model.testText'>),
		})
		const { view, done } = await renderWelcome()
		await act(async () => {
			fillInput(fieldInput(view.host, '接口地址'), 'https://relay.invalid/v1')
			fillInput(fieldInput(view.host, 'API Key'), 'offline-key')
			fillInput(fieldInput(view.host, '快速模型'), 'gemini-3.8-flash')
		})
		await act(async () => {
			submitForm(view.host)
		})
		expect(done.count).toBe(0)
		expect(view.host.textContent).toContain(
			'该模型不支持制作必需的严格结构化输出，请更换模型或供应商。',
		)
	})

	test('fully supported probes pass through to completion', async () => {
		installBridge({
			'model.suggestCatalogCapabilities': () =>
				Promise.resolve({ contextWindow: 1000000, vision: true }),
			'model.testText': () =>
				Promise.resolve({
					ok: true,
					capabilities: {
						forced_tool: { supported: true },
						strict_schema: { supported: true },
					},
				} satisfies CommandOutput<'model.testText'>),
		})
		const { view, done } = await renderWelcome()
		await act(async () => {
			fillInput(fieldInput(view.host, '接口地址'), 'https://relay.invalid/v1')
			fillInput(fieldInput(view.host, 'API Key'), 'offline-key')
			fillInput(fieldInput(view.host, '快速模型'), 'gemini-3.8-flash')
		})
		await act(async () => {
			submitForm(view.host)
		})
		expect(done.count).toBe(1)
		expect(view.host.textContent).not.toContain('仍然继续')
	})

	test('no existing provider does not seed the api key with a mask', async () => {
		// legacy 槽位曾填过 Key 时掩码为「••••」；没有既有供应商时若沿用
		// 该掩码，提交会把哨兵写进新供应商、服务端解析成空 Key。正确行为
		// 是 Key 留空、校验行内要求填写。
		const userData = await mkdtemp(join(tmpdir(), 'novelive-welcome-cfg-'))
		let config: MaskedConfig
		try {
			const store = createConfigStore(userData, createTestCipher(), true)
			const empty = await store.get()
			if ('configError' in empty) throw new Error(empty.configError.reason)
			await store.update({
				models: { fast: { apiKey: 'legacy-key' } },
			})
			const masked = await store.get()
			if ('configError' in masked) throw new Error(masked.configError.reason)
			config = masked
		} finally {
			await rm(userData, { recursive: true, force: true })
		}
		expect(config.providers).toHaveLength(0)
		expect(config.models.fast.apiKeyMasked).toBe('••••')
		installBridge({})
		const { view, updates, done } = await renderWelcome({ config })
		await act(async () => {
			fillInput(fieldInput(view.host, '接口地址'), 'https://relay.invalid/v1')
			fillInput(fieldInput(view.host, '快速模型'), 'gemini-3.8-flash')
		})
		await act(async () => {
			submitForm(view.host)
		})
		expect(view.host.textContent).toContain('请填写 API Key。')
		expect(updates).toEqual([])
		expect(done.count).toBe(0)
	})

	test('fetch models with invalid endpoint writes nothing and errors inline', async () => {
		const calls = installBridge({
			'model.fetchProviderModels': () =>
				Promise.resolve({ models: [{ id: 'm1' }] }),
		})
		const { view, updates } = await renderWelcome()
		await act(async () => {
			fillInput(fieldInput(view.host, '接口地址'), 'not-a-url')
			fillInput(fieldInput(view.host, 'API Key'), 'offline-key')
		})
		const fetchButton = [...view.host.querySelectorAll('button')].find(
			(button) => button.textContent === '获取模型',
		)
		expect(fetchButton).toBeTruthy()
		await act(async () => {
			fetchButton?.click()
		})
		expect(view.host.textContent).toContain('接口地址无效，请检查接口地址。')
		expect(updates).toEqual([])
		expect(
			calls.find(({ command }) => command === 'model.fetchProviderModels'),
		).toBeUndefined()
	})

	test('fetch models without an api key writes nothing and errors inline', async () => {
		installBridge({})
		const { view, updates } = await renderWelcome()
		await act(async () => {
			fillInput(fieldInput(view.host, '接口地址'), 'https://relay.invalid/v1')
		})
		const fetchButton = [...view.host.querySelectorAll('button')].find(
			(button) => button.textContent === '获取模型',
		)
		await act(async () => {
			fetchButton?.click()
		})
		expect(view.host.textContent).toContain('请填写 API Key。')
		expect(updates).toEqual([])
	})
})
