import type { ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
// 注入最小 DOM（见 fixtures/mini-dom.ts）；必须在任何 React 求值之前。
import '../fixtures/mini-dom'
import type { WorkSettings } from '@novelive/format/model'

// DOM 全局就绪之后再加载 React 全家桶：静态 import 会在 DOM 注入之前求值
// react-dom（canUseDOM 在模块加载时固定），因此这里用 top-level await 动态加载。
const { act, createElement: h } = await import('react')
const { createRoot } = await import('react-dom/client')
const { MemoryRouter, Routes, Route, Outlet } = await import('react-router-dom')
const { WorkSettingsDrawer } = await import(
	'../../packages/ui/src/pages/work/WorkSettings'
)
const { ToastProvider } = await import('../../packages/ui/src/components/Toast')

/**
 * 作品设置自动保存泵的界面级测试（review 发现 3/4/6）：
 * 失败重试不得覆盖在途的更新编辑（丢更新），冲突不得静默丢弃未保存草稿。
 * 抽屉经 MemoryRouter + Outlet context 挂载，window.novelive 用可控替身：
 * `work.saveSettings` 的每一轮由测试手动放行／打回，交错时序完全确定。
 */

type SaveCall = {
	settings: WorkSettings
	resolve(value: { revision: string; settings: WorkSettings }): void
	reject(error: unknown): void
}

function baseSettings(): WorkSettings {
	return {
		adaptation: 'balanced',
		stagingDensity: 'standard',
		requirements: '',
		rules: [],
		chapterRules: {},
		fidelityReview: true,
		styleReview: false,
		autoFinalize: false,
		confirmFirstChapter: true,
		customMarks: {},
		outputResolution: '2K',
	}
}

function installNovelive() {
	const saves: SaveCall[] = []
	// 服务端（别处写入方）视角的设置文档与修订号：初始快照之后，
	// 测试可以模拟 Agent 在别处改动（advanceServer），编辑器快照
	// 重读时返回最新文档——冲突、重载、重定基线都按真实时序发生。
	let serverSettings = baseSettings()
	let revision = 'rev-0'
	const novelive = {
		call(command: string, payload: Record<string, unknown>) {
			if (command === 'editor.snapshot') {
				return {
					promise: Promise.resolve({
						chapter: {},
						settings: structuredClone(serverSettings),
						settingsRevision: revision,
						undoLines: [],
					}),
					cancel() {},
				}
			}
			if (command === 'config.get') {
				return {
					promise: Promise.resolve({
						production: { writer: { presets: [] } },
					}),
					cancel() {},
				}
			}
			if (command === 'work.saveSettings') {
				const { promise, resolve, reject } = Promise.withResolvers<{
					revision: string
					settings: WorkSettings
				}>()
				saves.push({
					settings: structuredClone(payload.settings as WorkSettings),
					resolve,
					reject,
				})
				return { promise, cancel() {} }
			}
			return {
				promise: Promise.reject(
					new Error(`unexpected command in test: ${command}`),
				),
				cancel() {},
			}
		},
		on() {
			return () => {}
		},
	}
	Object.defineProperty(window, 'novelive', {
		value: novelive,
		configurable: true,
		writable: true,
	})
	return {
		saves,
		accept(call: SaveCall) {
			revision = `rev-${saves.indexOf(call) + 1}`
			serverSettings = structuredClone(call.settings)
			call.resolve({
				revision,
				settings: structuredClone(call.settings),
			})
		},
		/** 模拟别处的写入（Agent / 编辑器）：文档与修订号前进。 */
		advanceServer(apply: (settings: WorkSettings) => void) {
			const next = structuredClone(serverSettings)
			apply(next)
			serverSettings = next
			revision = `${revision}-elsewhere`
		},
	}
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
	vi.useRealTimers()
})

const productionContext = {
	snapshot: {
		workId: 'w1',
		phase: 'producing',
		status: 'producing',
		chapters: [{ chapterId: 'ch0001' }],
	},
	busy: false,
	run: async () => false,
}

function ShellOutlet() {
	return h(Outlet, { context: productionContext })
}

async function mountDrawer() {
	return mount(
		h(
			ToastProvider,
			null,
			h(
				MemoryRouter,
				{ initialEntries: ['/work/w1'] },
				h(
					Routes,
					null,
					h(
						Route,
						{ element: h(ShellOutlet) },
						h(Route, {
							path: '/work/w1',
							element: h(WorkSettingsDrawer, {
								open: true,
								onClose: () => {},
							}),
						}),
					),
				),
			),
		),
	)
}

/** 等编辑器快照加载完、设置面板渲染出来。 */
async function flush(times = 4) {
	for (let i = 0; i < times; i++)
		await act(async () => {
			await Promise.resolve()
		})
}

// mini-dom 的元素不是 lib.dom 类型：这里是查询助手返回值的结构化视图，
// 类型边界就在这两个助手，用例里不再出现逐处断言。
type MiniButtonish = {
	click(): void
	disabled: boolean
}

type MiniSelectish = {
	value: string
	dispatchEvent(event: Event): void
}

function toggle(label: string): MiniButtonish {
	for (const el of document.querySelectorAll('[role="switch"]'))
		if (el.getAttribute('aria-label') === label)
			return el as unknown as MiniButtonish
	throw new Error(`toggle not found: ${label}`)
}

function select(label: string): MiniSelectish {
	for (const el of document.querySelectorAll('select'))
		if (el.getAttribute('aria-label') === label)
			return el as unknown as MiniSelectish
	throw new Error(`select not found: ${label}`)
}

async function click(el: { click(): void }) {
	await act(async () => {
		el.click()
	})
}

async function choose4K(el: MiniSelectish) {
	await act(async () => {
		el.value = '4K'
		el.dispatchEvent(new Event('change', { bubbles: true }))
	})
}

async function advance(ms: number) {
	await act(async () => {
		vi.advanceTimersByTime(ms)
	})
}

describe('work settings auto-save pump', () => {
	it('a failed save retried after a newer edit never overwrites the newer draft', async () => {
		vi.useFakeTimers()
		const bridge = installNovelive()
		await mountDrawer()
		await flush()
		expect(document.querySelector('[role="dialog"]')).toBeTruthy()

		// (1) 打开忠实度检查切换 → 脏草稿 S1，泵开始写回。
		await click(toggle('忠实度检查'))
		expect(bridge.saves).toHaveLength(1)
		expect(bridge.saves[0].settings.fidelityReview).toBe(false)
		// pump 同步进入在途态；第一个 IPC 还没落地。

		// (2) 写回在途时改输出分辨率 → 脏草稿 S2（整份快照，涵盖 S1）。
		await choose4K(select('输出分辨率'))
		// pumping 为 true，S2 只在排队，不起第二个 IPC。
		expect(bridge.saves).toHaveLength(1)

		// (3) S1 的写回瞬时失败。修复前这里会把 dirty 覆盖回 S1，
		// 丢掉分辨率改动；修复后 S2 原样保留。
		await act(async () => {
			bridge.saves[0].reject({ code: 'internal', message: 'transient' })
			await Promise.resolve()
		})

		// (4) 2 秒后的自动重试必须写 S2（含两处改动），而不是 S1。
		await advance(2000)
		expect(bridge.saves).toHaveLength(2)
		expect(bridge.saves[1].settings.fidelityReview).toBe(false)
		expect(bridge.saves[1].settings.outputResolution).toBe('4K')

		// 重试成功落地：无进一步写回，失而复得的草稿不复活。
		await act(async () => {
			bridge.accept(bridge.saves[1])
			await Promise.resolve()
		})
		await advance(4000)
		expect(bridge.saves).toHaveLength(2)
	})

	it('the visual-direction toggles render with helper text and write autoFinalize / confirmFirstChapter', async () => {
		vi.useFakeTimers()
		const bridge = installNovelive()
		await mountDrawer()
		await flush()

		// 两个开关都带着说明小字渲染（任务 09：取代旧「已有参考图时停在
		// 确认点 1」的开关）；默认 autoFinalize 关、confirmFirstChapter 开。
		const text = document.body.textContent ?? ''
		expect(text).toContain('候选画完后自动定稿并开工，不用逐张确认。')
		expect(text).toContain('关闭后第一章发布，后续章节不停直接继续做。')

		// 拨动「自动定稿」：整份草稿写回里 autoFinalize 翻开、
		// confirmFirstChapter 保持默认开——键名没有接错。
		await click(toggle('自动定稿'))
		expect(bridge.saves).toHaveLength(1)
		expect(bridge.saves[0].settings.autoFinalize).toBe(true)
		expect(bridge.saves[0].settings.confirmFirstChapter).toBe(true)

		// 第一笔写回落地后拨动「第一章做完后停下」：同一整份快照里
		// 两个键都按界面状态写回。
		await act(async () => {
			bridge.accept(bridge.saves[0])
			await Promise.resolve()
		})
		await click(toggle('第一章做完后停下'))
		expect(bridge.saves).toHaveLength(2)
		expect(bridge.saves[1].settings.autoFinalize).toBe(true)
		expect(bridge.saves[1].settings.confirmFirstChapter).toBe(false)
		// 旧字段已经废除：写回的整份设置里不得再出现它。
		expect(bridge.saves[1].settings).not.toHaveProperty('confirmWithReferences')
	})

	it('a conflict keeps the dirty draft and the banner warns about unsaved edits', async () => {
		vi.useFakeTimers()
		const bridge = installNovelive()
		await mountDrawer()
		await flush()

		// 编辑后写回撞上修订冲突（别处的 Agent / 编辑器先写了）。
		await click(toggle('忠实度检查'))
		expect(bridge.saves).toHaveLength(1)
		await act(async () => {
			bridge.saves[0].reject({ code: 'stale_revision', message: 'conflict' })
			await Promise.resolve()
		})
		await flush()

		// 横幅必须提示未保存改动，并给出「保留改动，继续编辑」的选择；
		// 冲突未决期间字段禁用，防止误以为编辑正在保存。
		const text = document.body.textContent ?? ''
		expect(text).toContain('你有未保存的改动')
		expect(text).toContain('放弃改动，重新载入')
		expect(toggle('忠实度检查').disabled).toBe(true)
		const keep = [...document.querySelectorAll('button')].find((el) =>
			(el.textContent ?? '').includes('保留改动，继续编辑'),
		)
		expect(keep).toBeTruthy()

		// 模拟别处在冲突期间又改了改编强度——保留改动后按整份草稿
		// 覆盖（规则除外）：用户的忠实度检查改动写回，别处的改动被覆盖。
		bridge.advanceServer((settings) => {
			settings.adaptation = 'condensed'
		})

		// 选「保留改动，继续编辑」：重读最新快照重定基线，未保存草稿
		// 立即以新修订号写回，兑现「覆盖别处的修改」。
		if (!keep) throw new Error('keep button missing')
		await click(keep as { click(): void })
		await flush()
		expect(document.body.textContent ?? '').not.toContain('你有未保存的改动')
		// 重定基线后泵立即写回（不需要用户再编辑）：草稿从未被冲突丢弃。
		expect(bridge.saves).toHaveLength(2)
		expect(bridge.saves[1].settings.fidelityReview).toBe(false)

		// 写回成功落地后，后续编辑照常排队写回。
		await act(async () => {
			bridge.accept(bridge.saves[1])
			await Promise.resolve()
		})
		await click(toggle('文风审稿'))
		expect(bridge.saves).toHaveLength(3)
		expect(bridge.saves[2].settings.styleReview).toBe(true)
	})

	it('choosing reload after a conflict discards the draft with explicit copy', async () => {
		vi.useFakeTimers()
		const bridge = installNovelive()
		await mountDrawer()
		await flush()

		await click(toggle('忠实度检查'))
		await act(async () => {
			bridge.saves[0].reject({ code: 'stale_revision', message: 'conflict' })
			await Promise.resolve()
		})
		await flush()
		expect(document.body.textContent ?? '').toContain('放弃改动，重新载入')

		// 重新载入：快照重新拉取，回到无冲突的可编辑状态。
		const reload = [...document.querySelectorAll('button')].find((el) =>
			(el.textContent ?? '').includes('放弃改动，重新载入'),
		)
		expect(reload).toBeTruthy()
		if (!reload) throw new Error('reload button missing')
		await click(reload as { click(): void })
		await flush()
		expect(document.body.textContent ?? '').not.toContain('你有未保存的改动')
		// 面板恢复可编辑：切换不再被禁用。
		expect(toggle('忠实度检查').disabled).toBe(false)
	})
})
