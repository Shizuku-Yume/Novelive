import type { ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '../fixtures/mini-dom'

// mini-dom 必须先于 React 求值注入（canUseDOM 在模块加载时固定）——
// 动态 import 是本仓库 UI 测试的固定模式：react/react-dom 若静态求值，
// canUseDOM 在 mini-dom 注入前就已定格为 false（例外：模块加载边界测试）。
const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { MemoryRouter, Routes, Route } = await import('react-router-dom')
const { StyleDetailPage } = await import(
	'../../packages/ui/src/pages/styles/detail/StyleDetailPage'
)

/**
 * 「确认入库」前置门槛的 UI 镜像（M2 rework + T14-01）：review 态、无论
 * samples 还是 originals 模式，没有已确认样本时按钮禁用并带可见提示
 * （不靠撞错误发现前置）；确认一张样本后按钮启用、提示消失。全部走
 * 真组件渲染 + 内存版 IPC stub。
 */

type SampleShape = {
	id: string
	file: string
	assetType: string
	color: string
	origin: string
	classificationEdited: boolean
	sampleStatus: 'pending' | 'confirmed'
}

type StyleShape = {
	id: string
	name: string
	userDescription: string
	generatedDescription: string
	status: string
	referenceMode: string
	version: number
	steps: {
		classify: { state: string }
		describe: { state: string }
		samples: { state: string }
	}
	references: SampleShape[]
	trials: unknown[]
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
	vi.unstubAllGlobals()
})

function makeSample(
	id: string,
	sampleStatus: 'pending' | 'confirmed',
): SampleShape {
	return {
		id,
		file: `samples/${id}.webp`,
		assetType: 'sprite',
		color: 'color',
		origin: 'sample',
		classificationEdited: false,
		sampleStatus,
	}
}

/** 三步全 done、review 态、samples 模式的画风；样本状态由参数定（试画可跳过）。 */
function makeStyle(samples: SampleShape[]): StyleShape {
	return {
		id: 'style-1',
		name: '柚子社',
		userDescription: '',
		generatedDescription: '',
		status: 'review',
		referenceMode: 'samples',
		version: 0,
		steps: {
			classify: { state: 'done' },
			describe: { state: 'done' },
			samples: { state: 'done' },
		},
		references: samples,
		trials: [],
	}
}

function stubNovelive(style: StyleShape) {
	Object.assign(window, {
		novelive: {
			call(command: string) {
				if (command === 'styleLibrary.list')
					return { promise: Promise.resolve({ styles: [style] }), cancel() {} }
				if (command === 'styleLibrary.readFile')
					return {
						promise: Promise.resolve({
							bytesBase64: '',
							mimeType: 'image/webp',
						}),
						cancel() {},
					}
				return { promise: Promise.resolve(style), cancel() {} }
			},
			on() {
				return () => {}
			},
		},
	})
}

async function flush() {
	// 微任务冲刷：stub 的 IPC promise 链在几次周转内落定，不用 wall-clock。
	for (let index = 0; index < 10; index++) await Promise.resolve()
}

async function renderDetail(style: StyleShape) {
	stubNovelive(style)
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
	return view
}

describe('StyleDetailPage 确认入库前置门槛', () => {
	it('disables the confirm button with a visible hint when no sample is confirmed', async () => {
		const view = await renderDetail(makeStyle([makeSample('s1', 'pending')]))
		const button = view.host.querySelector(
			'[data-testid="style-confirm-library"]',
		) as HTMLButtonElement | null
		expect(button).toBeTruthy()
		expect(button?.disabled).toBe(true)
		// 常驻提示行可见，指向样本区——创作者不靠撞错误发现前置。
		const hint = view.host.querySelector('[data-testid="style-confirm-hint"]')
		expect(hint).toBeTruthy()
		expect(hint?.textContent).toContain('样本')
	})

	it('enables the confirm button and drops the hint once a sample is confirmed', async () => {
		const view = await renderDetail(makeStyle([makeSample('s1', 'confirmed')]))
		const button = view.host.querySelector(
			'[data-testid="style-confirm-library"]',
		) as HTMLButtonElement | null
		expect(button).toBeTruthy()
		expect(button?.disabled).toBe(false)
		expect(
			view.host.querySelector('[data-testid="style-confirm-hint"]'),
		).toBeNull()
	})

	it('disables the confirm button with a visible hint in originals mode without confirmed samples', async () => {
		for (const references of [[], [makeSample('s1', 'pending')]]) {
			const style = makeStyle(references)
			style.referenceMode = 'originals'
			const view = await renderDetail(style)
			const button = view.host.querySelector(
				'[data-testid="style-confirm-library"]',
			) as HTMLButtonElement | null
			expect(button).toBeTruthy()
			expect(button?.disabled).toBe(true)
			const hint = view.host.querySelector('[data-testid="style-confirm-hint"]')
			expect(hint).toBeTruthy()
			expect(hint?.textContent).toContain('样本')
			expect(hint?.textContent).not.toContain('模式')
		}
	})

	it('enables the confirm button in originals mode once a sample is confirmed and all steps are done', async () => {
		const style = makeStyle([makeSample('s1', 'confirmed')])
		style.referenceMode = 'originals'
		const view = await renderDetail(style)
		const button = view.host.querySelector(
			'[data-testid="style-confirm-library"]',
		) as HTMLButtonElement | null
		expect(button).toBeTruthy()
		expect(button?.disabled).toBe(false)
		expect(
			view.host.querySelector('[data-testid="style-confirm-hint"]'),
		).toBeNull()
	})

	it('mentions the unfinished analysis when steps are not all done', async () => {
		// review 态但 samples 步未完成：分析门槛报「分析还没有跑完」。
		const style = makeStyle([makeSample('s1', 'confirmed')])
		style.steps.samples = { state: 'pending' }
		const view = await renderDetail(style)
		const button = view.host.querySelector(
			'[data-testid="style-confirm-library"]',
		) as HTMLButtonElement | null
		expect(button?.disabled).toBe(true)
		expect(
			view.host.querySelector('[data-testid="style-confirm-hint"]')
				?.textContent,
		).toContain('分析还没有跑完')
	})

	it('calls styleLibrary.confirm even when trials is empty', async () => {
		const calls: { command: string; input: unknown }[] = []
		const style = makeStyle([makeSample('s1', 'confirmed')])
		Object.assign(window, {
			novelive: {
				call(command: string, input: unknown) {
					calls.push({ command, input })
					if (command === 'styleLibrary.list')
						return {
							promise: Promise.resolve({ styles: [style] }),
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
					return { promise: Promise.resolve(style), cancel() {} }
				},
				on() {
					return () => {}
				},
			},
		})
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
		const button = view.host.querySelector<HTMLButtonElement>(
			'[data-testid="style-confirm-library"]',
		)
		expect(button?.disabled).toBe(false)
		await act(async () => {
			button?.click()
			await flush()
		})
		const confirmCall = calls.find(
			(entry) => entry.command === 'styleLibrary.confirm',
		)
		expect(confirmCall?.input).toEqual({ styleId: 'style-1' })
	})
})
