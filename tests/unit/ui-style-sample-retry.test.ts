import type { ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
// 注入最小 DOM（见 fixtures/mini-dom.ts）；必须在任何 React 求值之前。
import '../fixtures/mini-dom'

const { act, createElement: h } = await import('react')
const { createRoot } = await import('react-dom/client')
const { MemoryRouter } = await import('react-router-dom')

const drawSamples = vi.fn<() => Promise<object>>(() =>
	Promise.resolve({ visual: null }),
)
const redraw = vi.fn<(input: unknown) => Promise<object>>(() =>
	Promise.resolve({ visual: null }),
)
const restore = vi.fn<(input: unknown) => Promise<object>>(() =>
	Promise.resolve({ visual: null }),
)
const scrollIntoView = vi.fn()

vi.mock('../../packages/ui/src/pages/visual/useVisualCommands', () => ({
	useVisualCommands: () => ({
		finalize: vi.fn(),
		reopen: vi.fn(),
		redraw,
		restore,
		drawSamples,
		busy: false,
	}),
}))
vi.mock('../../packages/ui/src/pages/work/WorkProduction', () => ({
	useWorkProduction: () => ({
		run: vi.fn(() => Promise.resolve(false)),
		pending: () => false,
		project: undefined,
		actionError: undefined,
		clearActionError: vi.fn(),
	}),
}))

const { ToastProvider } = await import('../../packages/ui/src/components/Toast')
const { StyleCard } = await import(
	'../../packages/ui/src/pages/visual/StyleCard'
)

import type {
	Visual,
	VisualCard,
	VisualGroup,
} from '../../packages/ui/src/pages/visual/types'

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
	drawSamples.mockClear()
	redraw.mockClear()
	restore.mockClear()
	scrollIntoView.mockClear()
	delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView
	delete (window as unknown as { novelive?: unknown }).novelive
})

function styleCardVisual(sampleGroup?: Partial<VisualGroup>): {
	visual: Visual
	card: VisualCard
} {
	const card: VisualCard = {
		cardId: 'style',
		kind: 'style',
		status: 'draft',
		firstChapter: false,
	}
	const groups: VisualGroup[] = sampleGroup
		? [
				{
					cardId: 'style',
					costumeId: 'sample',
					versions: [],
					...sampleGroup,
				} as VisualGroup,
			]
		: []
	const visual: Visual = {
		cards: [card],
		gates: { styleFinal: false, firstChapterReady: false },
		style: {
			sourceKind: 'none',
			noReferenceImage: true,
			reason: '没有参考图，画风会偏 AI 默认',
		},
		groups,
		notes: [],
	}
	return { visual, card }
}

async function mountStyleCard(
	sampleGroup?: Partial<VisualGroup>,
	final = false,
) {
	;(HTMLElement.prototype as { scrollIntoView?: () => void }).scrollIntoView =
		scrollIntoView
	;(window as unknown as { novelive: unknown }).novelive = {
		resourceUrl: (path: string) => `novelive://cache/${path}`,
		call: () => ({ promise: Promise.resolve(null), cancel() {} }),
		on: () => () => {},
	}
	const { visual, card } = styleCardVisual(sampleGroup)
	if (final) card.status = 'final'
	return mount(
		h(
			ToastProvider,
			null,
			h(MemoryRouter, null, h(StyleCard, { workId: 'w1', visual, card })),
		),
	)
}

describe('StyleCard 画风样张永久失败与手动重画（task 18）', () => {
	it('空样张组带 autoRetryGivenUp 时展示失败原因、停试提示与失败张数，点重画或顶部样张按钮均调用 drawSamples', async () => {
		const view = await mountStyleCard({
			failed: 2,
			versions: [],
			autoRetryGivenUp: {
				reason: 'unsupported',
				message: 'transparent background unsupported by model',
			},
		})

		const card = view.host.querySelector('[data-testid="style-card"]')
		expect(card?.textContent).toContain('2 张失败')

		const status = view.host.querySelector('[data-testid="style-sample-empty"]')
		expect(status).not.toBeNull()
		expect(status?.textContent).toContain(
			'当前图像模型不支持画风样张的出图要求',
		)
		expect(status?.textContent).toContain('已停止自动重试')
		expect(status?.textContent).toContain('更换图像模型后会重新自动出图')
		expect(status?.textContent).not.toContain(
			'transparent background unsupported',
		)

		const detailToggle = view.host.querySelector<HTMLButtonElement>(
			'[data-testid="style-sample-given-up-detail"]',
		)
		expect(detailToggle?.getAttribute('aria-expanded')).toBe('false')
		expect(card?.textContent).toContain(
			'transparent background unsupported by model',
		)

		const retry = view.host.querySelector<HTMLButtonElement>(
			'[data-testid="style-sample-retry"]',
		)
		expect(retry).not.toBeNull()
		await act(async () => {
			retry?.click()
		})
		expect(drawSamples).toHaveBeenCalledTimes(1)

		const bannerDraw = view.host.querySelector<HTMLButtonElement>(
			'[data-testid="style-draw-samples"]',
		)
		expect(bannerDraw).not.toBeNull()
		await act(async () => {
			bannerDraw?.click()
		})
		expect(drawSamples).toHaveBeenCalledTimes(2)
		expect(scrollIntoView).not.toHaveBeenCalled()
	})

	it('已有样张候选但仍带 autoRetryGivenUp 且无 error / 非绘制中时：展示停试提示并给手动重画入口，顶部按钮滚动定位而非重发', async () => {
		const view = await mountStyleCard({
			failed: 1,
			versions: [
				{
					version: 1,
					createdAt: 1000,
					candidates: [
						{
							candidateIndex: 1,
							cachePath: 'cache/sample-1.webp',
							source: 'batch',
						},
					],
				},
			],
			autoRetryGivenUp: {
				reason: 'content_policy',
				message: '样张触发审核规则',
			},
		})

		const status = view.host.querySelector(
			'[data-testid="style-sample-given-up"]',
		)
		expect(status?.textContent).toContain('内容审核拒绝了画风样张的出图请求')
		expect(status?.textContent).toContain('已停止自动重试')
		expect(status?.textContent).toContain('样张触发审核规则')
		expect(
			view.host.querySelector('[data-testid="style-sample-given-up-detail"]'),
		).toBeNull()

		const retry = view.host.querySelector<HTMLButtonElement>(
			'[data-testid="style-sample-retry"]',
		)
		expect(retry).not.toBeNull()
		await act(async () => {
			retry?.click()
		})
		expect(drawSamples).toHaveBeenCalledTimes(1)

		const bannerDraw = view.host.querySelector<HTMLButtonElement>(
			'[data-testid="style-draw-samples"]',
		)
		await act(async () => {
			bannerDraw?.click()
		})
		expect(drawSamples).toHaveBeenCalledTimes(1)
		expect(scrollIntoView).toHaveBeenCalledTimes(1)
	})

	it('空样张组绘制中（drawing: true）：顶部按钮不重复发 drawSamples，区段显示正在重画', async () => {
		const view = await mountStyleCard({
			failed: 2,
			drawing: true,
			versions: [],
			autoRetryGivenUp: {
				reason: 'unsupported',
				message: 'transparent background unsupported',
			},
		})

		const card = view.host.querySelector('[data-testid="style-card"]')
		expect(card?.textContent).toContain('正在重画…')
		expect(
			view.host.querySelector('[data-testid="style-sample-retry"]'),
		).toBeNull()
		expect(
			view.host.querySelector('[data-testid="style-sample-given-up-detail"]'),
		).toBeNull()

		const bannerDraw = view.host.querySelector<HTMLButtonElement>(
			'[data-testid="style-draw-samples"]',
		)
		expect(bannerDraw?.disabled).toBe(true)
	})
})
