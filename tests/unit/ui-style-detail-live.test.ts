import type { ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '../fixtures/mini-dom'

// mini-dom 必须先于 React 求值注入（canUseDOM 在模块加载时固定）——
// 动态 import 是本仓库 UI 测试的固定模式，非运行期选模块。
const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { MemoryRouter, Routes, Route } = await import('react-router-dom')
const { clearCachedQueries, ToastProvider } = await import(
	'../../packages/ui/src/components'
)
const { StyleDetailPage } = await import(
	'../../packages/ui/src/pages/styles/detail/StyleDetailPage'
)
const {
	descriptionMatchesRaw,
	formatGeneratedDescription,
	parseGeneratedDescription,
} = await import('../../packages/ui/src/pages/styles/detail/description')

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
	clearCachedQueries()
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

	it('flushes unsaved two-column generatedDescription edits on unmount', async () => {
		const style = {
			...makeStyle(),
			status: 'review',
			generatedDescription: '画法：原画法描述。\n不要：灰暗色调；过曝。',
			steps: {
				classify: { state: 'done' },
				describe: { state: 'done' },
				samples: { state: 'done' },
			},
		}
		const bus = stubNovelive(style)
		const view = await mount(
			createElement(
				ToastProvider,
				null,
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
			),
		)
		await act(flush)
		const painting = view.host.querySelector<HTMLTextAreaElement>(
			'[data-testid="style-generated-description"] textarea[aria-label="画法"]',
		)
		const avoid = view.host.querySelector<HTMLTextAreaElement>(
			'[data-testid="style-generated-description"] textarea[aria-label="不要"]',
		)
		expect(painting?.value || painting?.defaultValue).toBe('原画法描述。')
		expect(avoid?.value || avoid?.defaultValue).toBe('灰暗色调\n过曝')
		await act(async () => {
			if (!painting || !avoid) return
			painting.value = '新画法描述'
			painting.dispatchEvent(new Event('input', { bubbles: true }))
			avoid.value = '灰暗色调\n多余装饰'
			avoid.dispatchEvent(new Event('input', { bubbles: true }))
		})
		await view.unmount()
		await flush()
		const update = bus.calls.find(
			(entry) => entry.command === 'styleLibrary.updateDescription',
		)
		expect(update?.input).toEqual({
			styleId: 'style-1',
			generatedDescription: '画法：新画法描述\n不要：灰暗色调；多余装饰。',
		})
	})

	it('labels samples by sampleSource and shows source reference index', async () => {
		const style = {
			...makeStyle(),
			status: 'review',
			steps: {
				classify: { state: 'done' },
				describe: { state: 'done' },
				samples: { state: 'done' },
			},
			references: [
				{
					id: 'orig-1',
					file: 'originals/orig-1.png',
					assetType: 'sprite',
					color: 'color',
					origin: 'original',
					classificationEdited: false,
					cleanSprite: true,
				},
				{
					id: 'orig-2',
					file: 'originals/orig-2.png',
					assetType: 'sprite',
					color: 'color',
					origin: 'original',
					classificationEdited: false,
					cleanSprite: false,
				},
				{
					id: 's-orig',
					file: 'samples/s-orig.webp',
					assetType: 'sprite',
					color: 'color',
					origin: 'sample',
					classificationEdited: false,
					sampleStatus: 'pending',
					sampleSource: 'original',
					sourceReferenceId: 'orig-1',
				},
				{
					id: 's-conv',
					file: 'samples/s-conv.webp',
					assetType: 'sprite',
					color: 'color',
					origin: 'sample',
					classificationEdited: false,
					sampleStatus: 'pending',
					sampleSource: 'converted',
					sourceReferenceId: 'orig-2',
				},
				{
					id: 's-fill',
					file: 'samples/s-fill.webp',
					assetType: 'sprite',
					color: 'color',
					origin: 'sample',
					classificationEdited: false,
					sampleStatus: 'pending',
					sampleSource: 'fill',
				},
			],
		}
		stubNovelive(style)
		const view = await mount(
			createElement(
				ToastProvider,
				null,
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
			),
		)
		await act(flush)
		const srcOrig = view.host.querySelector(
			'[data-testid="style-sample-source-s-orig"]',
		)?.textContent
		expect(srcOrig).toContain('原图')
		expect(srcOrig).toContain('来自参考图 1')

		const srcConv = view.host.querySelector(
			'[data-testid="style-sample-source-s-conv"]',
		)?.textContent
		expect(srcConv).toContain('转换')
		expect(srcConv).toContain('来自参考图 2')

		const srcFill = view.host.querySelector(
			'[data-testid="style-sample-source-s-fill"]',
		)?.textContent
		expect(srcFill).toContain('补画')
		expect(srcFill).not.toContain('来自参考图')
	})

	it('disables trial section while analysis runs with visible reason', async () => {
		const runningStyle = makeStyle()
		const runningBus = stubNovelive(runningStyle)
		const runningView = await mount(
			createElement(
				ToastProvider,
				null,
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
			),
		)
		await act(flush)
		await act(async () => {
			runningBus.emitProgress({
				styleId: 'style-1',
				step: 'samples',
				state: 'running',
			})
			await flush()
		})
		// 默认分析视图下不再把试画堆在阶段下方；点击顶部「试画」栏再进入试画页
		expect(
			runningView.host.querySelector('[data-testid="style-trial-section"]'),
		).toBeNull()
		await act(async () => {
			runningView.host
				.querySelector<HTMLButtonElement>('[data-testid="style-tab-trial"]')
				?.click()
			await flush()
		})
		expect(
			runningView.host.querySelector(
				'[data-testid="style-trial-disabled-reason"]',
			)?.textContent,
		).toContain('分析正在进行中')
		expect(
			runningView.host.querySelector<HTMLButtonElement>(
				'[data-testid="style-trial-suggest"]',
			)?.disabled,
		).toBe(true)
		expect(
			runningView.host.querySelector<HTMLButtonElement>(
				'[data-testid="style-trial-draw"]',
			)?.disabled,
		).toBe(true)
	})

	it('supports trial compose, draw, newest-first history and delete when idle', async () => {
		const idleStyle = {
			...makeStyle(),
			status: 'review',
			steps: {
				classify: { state: 'done' },
				describe: { state: 'done' },
				samples: { state: 'done' },
			},
			trials: [
				{
					id: 't-old',
					assetType: 'scene',
					prompt: '旧的试画场景',
					file: 'trials/t-old.webp',
					at: 1000,
				},
				{
					id: 't-new',
					assetType: 'sprite',
					prompt: '新的试画立绘',
					file: 'trials/t-new.webp',
					at: 2000,
				},
			],
		}
		const calls: { command: string; input: unknown }[] = []
		Object.assign(window, {
			novelive: {
				call(command: string, input: unknown) {
					calls.push({ command, input })
					if (command === 'styleLibrary.list')
						return {
							promise: Promise.resolve({ styles: [idleStyle] }),
							cancel() {},
						}
					if (command === 'styleLibrary.readFile')
						return {
							promise: Promise.resolve({
								bytesBase64: '',
								mimeType: 'image/webp',
							}),
							cancel() {},
						}
					if (command === 'styleLibrary.composeTrialPrompt') {
						const payload = input as { mode: string }
						return {
							promise: Promise.resolve({
								prompt:
									payload.mode === 'suggest'
										? 'AI 想出的樱花校舍场景'
										: '润色后的细腻樱花校舍场景',
							}),
							cancel() {},
						}
					}
					return { promise: Promise.resolve(idleStyle), cancel() {} }
				},
				on() {
					return () => {}
				},
			},
		})
		const idleView = await mount(
			createElement(
				ToastProvider,
				null,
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
			),
		)
		await act(flush)
		expect(
			idleView.host.querySelector('[data-testid="style-trial-section"]'),
		).toBeNull()
		await act(async () => {
			idleView.host
				.querySelector<HTMLButtonElement>('[data-testid="style-tab-trial"]')
				?.click()
			await flush()
		})

		// 试画记录按最新在前展示
		const historyItems = [
			...idleView.host.querySelectorAll(
				'[data-testid="style-trial-history"] li',
			),
		].map((el) => el.getAttribute('data-testid'))
		expect(historyItems).toEqual([
			'style-trial-item-t-new',
			'style-trial-item-t-old',
		])

		// 提示词为空时「AI 润色」与「试画」禁用
		const polishBtn = idleView.host.querySelector<HTMLButtonElement>(
			'[data-testid="style-trial-polish"]',
		)
		const suggestBtn = idleView.host.querySelector<HTMLButtonElement>(
			'[data-testid="style-trial-suggest"]',
		)
		const drawBtn = idleView.host.querySelector<HTMLButtonElement>(
			'[data-testid="style-trial-draw"]',
		)
		const promptInput = idleView.host.querySelector<HTMLTextAreaElement>(
			'[data-testid="style-trial-prompt"]',
		)
		expect(polishBtn?.disabled).toBe(true)
		expect(drawBtn?.disabled).toBe(true)
		expect(suggestBtn?.disabled).toBe(false)

		// 切到场景后隐藏人物参考图与人物描述
		expect(
			idleView.host.querySelector('[data-testid="style-trial-char-desc"]'),
		).toBeTruthy()
		const sceneRadio = idleView.host
			.querySelector('[data-testid="style-trial-type-scene"]')
			?.parentElement?.querySelector<HTMLInputElement>('input[type="radio"]')
		await act(async () => {
			sceneRadio?.click()
			await flush()
		})
		expect(
			idleView.host.querySelector('[data-testid="style-trial-char-desc"]'),
		).toBeNull()

		// AI 想一张只填回提示词框
		await act(async () => {
			suggestBtn?.click()
			await flush()
		})
		expect(promptInput?.value).toBe('AI 想出的樱花校舍场景')
		expect(polishBtn?.disabled).toBe(false)

		// AI 润色只填回提示词框
		await act(async () => {
			polishBtn?.click()
			await flush()
		})
		expect(promptInput?.value).toBe('润色后的细腻樱花校舍场景')

		// 点试画调用 drawTrial
		await act(async () => {
			drawBtn?.click()
			await flush()
		})
		expect(
			calls.find((entry) => entry.command === 'styleLibrary.drawTrial')?.input,
		).toEqual({
			styleId: 'style-1',
			assetType: 'scene',
			prompt: '润色后的细腻樱花校舍场景',
		})

		// 点试画大图或放大按钮打开全尺寸预览 Modal，点关闭收起
		const trialZoomBtn = idleView.host.querySelector<HTMLButtonElement>(
			'[data-testid="style-trial-item-t-new"] button[aria-label="放大预览"]',
		)
		expect(trialZoomBtn).toBeTruthy()
		await act(async () => {
			trialZoomBtn?.click()
			await flush()
		})
		expect(
			document.querySelector('[data-testid="style-image-preview"]'),
		).toBeTruthy()
		const closePreviewBtn = [...document.querySelectorAll('button')].find(
			(button) => button.textContent === '关闭',
		)
		await act(async () => {
			closePreviewBtn?.click()
			await flush()
		})

		// 删除历史试画调用 deleteTrial
		const deleteBtn = idleView.host.querySelector<HTMLButtonElement>(
			'[data-testid="style-trial-delete-t-new"]',
		)
		await act(async () => {
			deleteBtn?.click()
			await flush()
		})
		expect(
			calls.find((entry) => entry.command === 'styleLibrary.deleteTrial')
				?.input,
		).toEqual({
			styleId: 'style-1',
			trialId: 't-new',
		})
	})
})

describe('style description wire format parser and formatter', () => {
	it('round-trips the two-column wire format and supports legacy 8-line fallback', () => {
		const raw =
			'画法：清透赛璐璐平涂，暖调阴影。\n不要：灰暗色调；过度渐变；多余饰品。'
		const parsed = parseGeneratedDescription(raw)
		expect(parsed).toEqual({
			painting: '清透赛璐璐平涂，暖调阴影。',
			avoid: '灰暗色调\n过度渐变\n多余饰品',
		})
		expect(formatGeneratedDescription(parsed)).toBe(raw)
		expect(descriptionMatchesRaw(parsed, raw)).toBe(true)

		const legacy = '线条：细匀深棕线\n上色：高饱和平涂\n不要什么：灰调；厚涂'
		const parsedLegacy = parseGeneratedDescription(legacy)
		expect(parsedLegacy).toEqual({
			painting: '线条：细匀深棕线\n上色：高饱和平涂',
			avoid: '灰调\n厚涂',
		})
		expect(formatGeneratedDescription(parsedLegacy)).toBe(
			'画法：线条：细匀深棕线\n上色：高饱和平涂\n不要：灰调；厚涂。',
		)
	})
})
