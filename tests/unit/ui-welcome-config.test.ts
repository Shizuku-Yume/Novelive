import type { ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
// 注入最小 DOM（见 fixtures/mini-dom.ts）；必须在任何 React 求值之前。
import '../fixtures/mini-dom'

// DOM 全局就绪之后再加载 React 全家桶：静态 import 会在 DOM 注入之前求值
// react-dom（canUseDOM 在模块加载时固定），因此这里用 top-level await 动态加载。
const { act, createElement: h } = await import('react')
const { createRoot } = await import('react-dom/client')
const { MemoryRouter, Routes, Route } = await import('react-router-dom')
const { WelcomePage } = await import(
	'../../packages/ui/src/pages/welcome/WelcomePage'
)
const { ToastProvider } = await import('../../packages/ui/src/components/Toast')

/**
 * WLC-2：引导页模型配置一步的配置读取失败态。
 * config.get 有两种失败形态——promise 拒绝（IPC/宿主层错误）与按契约
 * 返回 configError 变体（配置文件损坏）。两种都必须进入带病因、
 * 配置文件位置和重试入口的失败态；重试重新发起 config.get，
 * 成功后照常渲染模型配置表单。
 */

type ConfigResult =
	| Record<string, unknown>
	| { configError: { path: string; reason: string } }

/**
 * 一份掩码后的健康配置：形状对齐 defaultConfig() + mask() 的输出
 * （legacy 槽位加 providers/assignments/production/secretStorage），
 * WelcomeModels 渲染所需的每个字段都是真实类型，不是装出来的。
 */
function healthyConfig(): Record<string, unknown> {
	const textSlot = {
		format: 'openai-completions',
		compat: 'auto',
		baseUrl: 'https://api.openai.com/v1',
		model: '',
		contextWindow: null,
		apiKeyMasked: '',
	}
	return {
		theme: 'system',
		language: 'zh-CN',
		projectDir: '',
		models: {
			fast: textSlot,
			main: { ...textSlot, inheritFast: true },
			writing: { ...textSlot, inheritFast: true },
			visual: { ...textSlot, inheritFast: true },
			image: {
				baseUrl: textSlot.baseUrl,
				model: '',
				apiKeyMasked: '',
				concurrency: 8,
				retries: 3,
				quality: 'high',
				nativeMaxEdge: 1536,
				postProcess: 'single',
				upscaleTier: 'anime',
			},
		},
		providers: [],
		assignments: {},
		production: {
			writer: { presets: [], replacements: [] },
		},
		secretStorage: { protected: true },
	}
}

function installNovelive(results: (ConfigResult | Error)[]) {
	const calls: string[] = []
	const novelive = {
		call(command: string) {
			calls.push(command)
			if (command === 'config.get') {
				const next = results.length > 1 ? results.shift() : results[0]
				const promise =
					next instanceof Error ? Promise.reject(next) : Promise.resolve(next)
				// 拒绝必须在同一拍挂好 catch，否则 mini-dom 没有
				// unhandledrejection 边界，vitest 会把它当测试失败。
				promise.catch(() => {})
				return { promise, cancel() {} }
			}
			return {
				promise: Promise.reject(new Error(`unexpected command: ${command}`)),
				cancel() {},
			}
		},
		on() {
			return () => {}
		},
		host: {
			appState: () =>
				Promise.resolve({ creator: 'ready', homeDir: '/home/creator' }),
			onboarding: { done: () => Promise.resolve() },
		},
	}
	Object.defineProperty(window, 'novelive', {
		value: novelive,
		configurable: true,
		writable: true,
	})
	return { calls }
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

async function flush(times = 4) {
	for (let i = 0; i < times; i++)
		await act(async () => {
			await Promise.resolve()
		})
}

function buttons(): { text: string; click(): void }[] {
	// mini-dom 在 TS 视角就是 lib.dom：标签选择器返回 HTMLButtonElement，
	// 运行时由 MiniButtonElement 兑现同样的 click/textContent 表面。
	return [...document.querySelectorAll('button')].map((el) => ({
		text: el.textContent ?? '',
		click: () => el.click(),
	}))
}

async function clickButton(text: string) {
	const button = buttons().find((entry) => entry.text === text)
	if (!button)
		throw new Error(
			`button not found: ${text}; have ${buttons()
				.map((b) => b.text)
				.join('|')}`,
		)
	await act(async () => {
		button.click()
	})
}

function bodyText(): string {
	return document.body.textContent ?? ''
}

/** 从第一步走到「模型配置」一步（创作路径默认选中）。 */
async function walkToModelStep() {
	await clickButton('继续') // 语言 → 创作还是游玩
	await clickButton('继续') // 路径 → 使用流程
	await clickButton('继续') // 流程 → 模型配置
}

async function mountWelcome() {
	return mount(
		h(
			ToastProvider,
			null,
			h(
				MemoryRouter,
				{ initialEntries: ['/welcome'] },
				h(
					Routes,
					null,
					h(Route, { path: '/welcome', element: h(WelcomePage) }),
					h(Route, { path: '/settings', element: h('div', null, 'settings') }),
				),
			),
		),
	)
}

beforeEach(() => {
	// useAppearance 读取 prefers-color-scheme；mini-dom 没有 matchMedia，补最小桩。
	Object.defineProperty(window, 'matchMedia', {
		value: () => ({
			matches: false,
			addEventListener() {},
			removeEventListener() {},
		}),
		configurable: true,
		writable: true,
	})
})

afterEach(async () => {
	while (mountedViews.length) await mountedViews.pop()?.unmount()
	document.body.innerHTML = ''
	vi.restoreAllMocks()
	delete (window as unknown as { novelive?: unknown }).novelive
	delete (window as unknown as { matchMedia?: unknown }).matchMedia
})

describe('WLC-2 welcome config failure states', () => {
	it('a rejected config.get shows the retry state instead of spinning forever', async () => {
		installNovelive([new Error('ipc down')])
		await mountWelcome()
		await flush()
		await walkToModelStep()
		await flush()

		const text = bodyText()
		expect(text).toContain('无法读取设置。')
		expect(text).not.toContain('正在读取设置…')
		expect(buttons().some((b) => b.text === '重试')).toBe(true)
		expect(buttons().some((b) => b.text === '前往设置')).toBe(true)
	})

	it('a returned configError variant names the cause and the config location', async () => {
		installNovelive([
			{
				configError: {
					path: '/home/creator/.config/@novelive/desktop/config.json',
					reason: 'invalid_json',
				},
			},
		])
		await mountWelcome()
		await flush()
		await walkToModelStep()
		await flush()

		const text = bodyText()
		expect(text).toContain('无法读取设置。')
		// 病因用创作者的语言，而不是枚举码。
		expect(text).toContain('配置文件不是有效的 JSON。')
		expect(text).not.toContain('invalid_json')
		// 配置位置按设置页的方式折叠家目录展示。
		expect(text).toContain('~/.config/@novelive/desktop/config.json')
		expect(text).not.toContain('正在读取设置…')
	})

	it('retry re-fetches and a healthy config restores the model form', async () => {
		const results: (ConfigResult | Error)[] = [
			{
				configError: { path: '/cfg/config.json', reason: 'decrypt_failed' },
			},
			healthyConfig(),
		]
		const bridge = installNovelive(results)
		await mountWelcome()
		await flush()
		await walkToModelStep()
		await flush()

		expect(bodyText()).toContain('无法读取设置。')
		expect(bodyText()).toContain('无法解密保存的 API Key，请在设置中重新填写。')
		const before = bridge.calls.filter((c) => c === 'config.get').length

		await clickButton('重试')
		await flush(6)

		// 重试确实重新发起了 config.get。
		expect(bridge.calls.filter((c) => c === 'config.get').length).toBe(
			before + 1,
		)
		// 成功后失败态让位给模型配置表单。
		expect(bodyText()).not.toContain('无法读取设置。')
		expect(bodyText()).not.toContain('正在读取设置…')
		// WelcomeModels 渲染供应商配置区。
		expect(bodyText()).toContain('供应商')
	})

	it('a rejected first attempt recovered by retry never shows a stale failure', async () => {
		const results: (ConfigResult | Error)[] = [
			new Error('ipc down'),
			healthyConfig(),
		]
		installNovelive(results)
		await mountWelcome()
		await flush()
		await walkToModelStep()
		await flush()
		expect(bodyText()).toContain('无法读取设置。')

		await clickButton('重试')
		await flush(6)
		expect(bodyText()).not.toContain('无法读取设置。')
		expect(bodyText()).toContain('供应商')
	})

	it('the loading state shows while the first read is still pending', async () => {
		// config.get 永远不落地的桥：只能停在「正在读取设置…」。
		Object.defineProperty(window, 'novelive', {
			value: {
				call(command: string) {
					if (command === 'config.get')
						return { promise: new Promise(() => {}), cancel() {} }
					return {
						promise: Promise.reject(new Error(`unexpected: ${command}`)),
						cancel() {},
					}
				},
				on() {
					return () => {}
				},
				host: {
					appState: () =>
						Promise.resolve({ creator: 'ready', homeDir: '/home/creator' }),
					onboarding: { done: () => Promise.resolve() },
				},
			},
			configurable: true,
			writable: true,
		})
		// LoadingState 延迟 150ms 显示（避免快速本地 IPC 闪屏）：用假时钟推进过延迟后再断言。
		vi.useFakeTimers()
		try {
			await mountWelcome()
			await flush()
			await walkToModelStep()
			await flush()
			await act(async () => {
				vi.advanceTimersByTime(200)
			})
			await flush()
			expect(bodyText()).toContain('正在读取设置…')
			expect(bodyText()).not.toContain('无法读取设置。')
		} finally {
			vi.useRealTimers()
		}
	})
})
