import type { ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
// 注入最小 DOM（见 fixtures/mini-dom.ts）；必须在任何 React 求值之前。
import '../fixtures/mini-dom'

// 同一求值顺序约束（ui-control-kit.test.ts）：react-dom 与组件依赖链必须
// 在 DOM 注入之后动态加载。
const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')

// 组件两个外部钩子全部 mock 掉：本测试覆盖的是 CostumeSection 自身的
// 空组渲染契约（W2-04 界面侧）——重试入口可见、失败计数透出、点击把
// 空 note 的首批语义输入发进 redrawCandidates。命令执行链（run → 契约 →
// 后端）由 visual-workbench-state / production-reopen-gate 的集成测试覆盖，
// 不在这里重复。
const redraw = vi.fn<(input: unknown) => Promise<object>>(() =>
	Promise.resolve({ visual: null }),
)
vi.mock('../../packages/ui/src/pages/visual/useVisualCommands', () => ({
	useVisualCommands: () => ({
		finalize: vi.fn(),
		reopen: vi.fn(),
		redraw,
		restore: vi.fn(),
		drawSamples: vi.fn(),
		busy: false,
	}),
}))
vi.mock('../../packages/ui/src/pages/work/WorkProduction', () => ({
	useWorkProduction: () => ({
		run: vi.fn(() => Promise.resolve(false)),
		pending: () => false,
		actionError: undefined,
		clearActionError: vi.fn(),
	}),
}))

const { CostumeSection } = await import(
	'../../packages/ui/src/pages/visual/CostumeSection'
)

import type { VisualGroup } from '../../packages/ui/src/pages/visual/types'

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
	Reflect.deleteProperty(window, 'novelive')
	redraw.mockClear()
})

function emptyGroup(overrides: Partial<VisualGroup> = {}): VisualGroup {
	return {
		cardId: 'traveler',
		characterName: '旅人',
		costumeId: 'default',
		costumeName: '常服',
		versions: [],
		failed: 0,
		...overrides,
	} as VisualGroup
}

describe('CostumeSection 空组重试入口（W2-04）', () => {
	it('空组渲染可见的重试按钮与空态文案，而非整块消失', async () => {
		const view = await mount(
			createElement(CostumeSection, {
				workId: 'w1',
				group: emptyGroup(),
				readonly: false,
			}),
		)
		const retry = view.host.querySelector(
			'[data-testid="costume-retry-default"]',
		)
		expect(retry, '重试按钮必须渲染').not.toBeNull()
		const empty = view.host.querySelector(
			'[data-testid="costume-empty-default"]',
		)
		expect(empty?.textContent).toContain('这套造型还没有画出来的候选')
	})

	it('失败计数透出行首徽标', async () => {
		const view = await mount(
			createElement(CostumeSection, {
				workId: 'w1',
				group: emptyGroup({ failed: 3 }),
				readonly: false,
			}),
		)
		const fieldset = view.host.querySelector(
			'[data-testid="costume-block-default"]',
		)
		expect(fieldset?.textContent).toContain('3 张失败')
	})

	it('点击重试发出首批语义输入：空 note、count 数字化、cardId/costumeId 成对', async () => {
		const view = await mount(
			createElement(CostumeSection, {
				workId: 'w1',
				group: emptyGroup({ failed: 2 }),
				readonly: false,
			}),
		)
		const retry = view.host.querySelector<HTMLElement>(
			'[data-testid="costume-retry-default"]',
		)
		expect(retry).not.toBeNull()
		await act(async () => {
			retry?.click()
		})
		expect(redraw).toHaveBeenCalledTimes(1)
		const input = redraw.mock.calls[0]?.[0] as {
			cardId: string
			costumeId: string
			note: string
			count: number
		}
		expect(input.cardId).toBe('traveler')
		expect(input.costumeId).toBe('default')
		// 空组重试没有修改意见可写：note 留空，后端按首批语义起批并代写
		// 默认意见（prepareRedraw 的空组放行——UI 绝不代写模型指令）。
		expect(input.note).toBe('')
		expect(input.count).toBe(2)
	})

	it('定稿态隐藏重试入口（编辑锁定），空态事实仍渲染', async () => {
		const view = await mount(
			createElement(CostumeSection, {
				workId: 'w1',
				group: emptyGroup(),
				readonly: true,
			}),
		)
		expect(
			view.host.querySelector('[data-testid="costume-retry-default"]'),
		).toBeNull()
		expect(
			view.host.querySelector('[data-testid="costume-empty-default"]'),
		).not.toBeNull()
	})

	it('绘制进行中：文案换「正在画」且不给重试入口（避免重复起批）', async () => {
		const view = await mount(
			createElement(CostumeSection, {
				workId: 'w1',
				group: emptyGroup({ drawing: true }),
				readonly: false,
			}),
		)
		const empty = view.host.querySelector(
			'[data-testid="costume-empty-default"]',
		)
		expect(empty?.textContent).toContain('这套造型的候选正在画')
		expect(
			view.host.querySelector('[data-testid="costume-retry-default"]'),
		).toBeNull()
	})
})

describe('CostumeSection 永久失败放弃自动重试（task 18）', () => {
	it('unsupported 空组：展示模型不支持原因与停试提示，英文原错进折叠详情，保留手动重画入口', async () => {
		const view = await mount(
			createElement(CostumeSection, {
				workId: 'w1',
				group: emptyGroup({
					failed: 3,
					autoRetryGivenUp: {
						reason: 'unsupported',
						message: 'transparent background unsupported by model',
					},
				}),
				readonly: false,
			}),
		)
		const fieldset = view.host.querySelector(
			'[data-testid="costume-block-default"]',
		)
		expect(fieldset?.textContent).toContain('3 张失败')
		const status = view.host.querySelector(
			'[data-testid="costume-empty-default"]',
		)
		expect(status?.textContent).toContain('当前图像模型不支持该造型的出图要求')
		expect(status?.textContent).toContain('已停止自动重试')
		expect(status?.textContent).toContain('更换图像模型后会重新自动出图')
		expect(status?.textContent).not.toContain(
			'transparent background unsupported',
		)

		const detailToggle = view.host.querySelector<HTMLButtonElement>(
			'[data-testid="costume-given-up-detail-default"]',
		)
		expect(detailToggle?.getAttribute('aria-expanded')).toBe('false')
		expect(fieldset?.textContent).toContain(
			'transparent background unsupported by model',
		)

		const retry = view.host.querySelector<HTMLElement>(
			'[data-testid="costume-retry-default"]',
		)
		expect(retry).not.toBeNull()
		await act(async () => {
			retry?.click()
		})
		expect(redraw).toHaveBeenCalledTimes(1)
		expect(redraw.mock.calls[0]?.[0]).toMatchObject({
			cardId: 'traveler',
			costumeId: 'default',
			note: '',
			count: 2,
		})
	})

	it('content_policy 空组：展示审核拒绝原因与停试提示，已本地化中文附在正文，不重复折叠详情', async () => {
		const view = await mount(
			createElement(CostumeSection, {
				workId: 'w1',
				group: emptyGroup({
					failed: 2,
					autoRetryGivenUp: {
						reason: 'content_policy',
						message: '内容触及审核规则',
					},
				}),
				readonly: false,
			}),
		)
		const status = view.host.querySelector(
			'[data-testid="costume-empty-default"]',
		)
		expect(status?.textContent).toContain('内容审核拒绝了该造型的出图请求')
		expect(status?.textContent).toContain('已停止自动重试')
		expect(status?.textContent).toContain('内容触及审核规则')
		expect(
			view.host.querySelector(
				'[data-testid="costume-given-up-detail-default"]',
			),
		).toBeNull()
		expect(
			view.host.querySelector('[data-testid="costume-retry-default"]'),
		).not.toBeNull()
	})

	it('普通失败空组保持原空态文案，不显示停止自动重试', async () => {
		const view = await mount(
			createElement(CostumeSection, {
				workId: 'w1',
				group: emptyGroup({ failed: 2 }),
				readonly: false,
			}),
		)
		const status = view.host.querySelector(
			'[data-testid="costume-empty-default"]',
		)
		expect(status?.textContent).toContain('这套造型还没有画出来的候选')
		expect(status?.textContent).not.toContain('已停止自动重试')
		expect(
			view.host.querySelector('[data-testid="costume-retry-default"]'),
		).not.toBeNull()
	})

	it('手动重画进行中：即使仍带 autoRetryGivenUp 也切回正在画并隐藏重试按钮与详情', async () => {
		const view = await mount(
			createElement(CostumeSection, {
				workId: 'w1',
				group: emptyGroup({
					failed: 2,
					drawing: true,
					autoRetryGivenUp: {
						reason: 'unsupported',
						message: 'transparent background unsupported',
					},
				}),
				readonly: false,
			}),
		)
		const status = view.host.querySelector(
			'[data-testid="costume-empty-default"]',
		)
		expect(status?.textContent).toContain('这套造型的候选正在画')
		expect(
			view.host.querySelector('[data-testid="costume-retry-default"]'),
		).toBeNull()
		expect(
			view.host.querySelector(
				'[data-testid="costume-given-up-detail-default"]',
			),
		).toBeNull()
	})

	it('已有造型版本但仍带 autoRetryGivenUp 时：展示停试原因，填写修改意见前重画禁用，填后可调用 redraw', async () => {
		Reflect.set(window, 'novelive', {
			resourceUrl: (path: string) => `novelive://cache/${path}`,
		})
		const view = await mount(
			createElement(CostumeSection, {
				workId: 'w1',
				group: emptyGroup({
					failed: 1,
					versions: [
						{
							version: 1,
							createdAt: 1000,
							candidates: [
								{
									candidateIndex: 1,
									cachePath: 'cache/costume-1.webp',
									source: 'batch',
								},
							],
						},
					],
					autoRetryGivenUp: {
						reason: 'content_policy',
						message: '造型触发审核规则',
					},
				}),
				readonly: false,
			}),
		)

		const status = view.host.querySelector(
			'[data-testid="costume-given-up-default"]',
		)
		expect(status?.textContent).toContain('内容审核拒绝了该造型的出图请求')
		expect(status?.textContent).toContain('已停止自动重试')
		expect(status?.textContent).toContain('造型触发审核规则')
		expect(
			view.host.querySelector(
				'[data-testid="costume-given-up-detail-default"]',
			),
		).toBeNull()

		const submit = view.host.querySelector<HTMLButtonElement>(
			'[data-testid="costume-redraw-submit-default"]',
		)
		expect(submit).not.toBeNull()
		expect(submit?.disabled).toBe(true)
		await act(async () => {
			submit?.click()
		})
		expect(redraw).not.toHaveBeenCalled()

		const noteInput = view.host.querySelector<HTMLTextAreaElement>(
			'[data-testid="costume-redraw-note-default"]',
		)
		expect(noteInput).not.toBeNull()
		await act(async () => {
			if (!noteInput) return
			noteInput.value = '领口改成浅蓝色'
			noteInput.dispatchEvent(new Event('input', { bubbles: true }))
		})

		expect(submit?.disabled).toBe(false)
		await act(async () => {
			submit?.click()
		})
		expect(redraw).toHaveBeenCalledTimes(1)
		expect(redraw.mock.calls[0]?.[0]).toMatchObject({
			cardId: 'traveler',
			costumeId: 'default',
			baseVersion: 1,
			baseCandidateIndex: 1,
			note: '领口改成浅蓝色',
			count: 2,
		})
	})
})
