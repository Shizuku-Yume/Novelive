import type { ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
// 注入最小 DOM（见 fixtures/mini-dom.ts）；必须在任何 React 求值之前。
import '../fixtures/mini-dom'

// DOM 全局就绪之后再加载 React 全家桶（见 ui-import-dropzone 同一约束）。
const { act, createElement: h } = await import('react')
const { createRoot } = await import('react-dom/client')
const { MemoryRouter, Routes, Route, Outlet } = await import('react-router-dom')
const { CardHeader } = await import(
	'../../packages/ui/src/pages/visual/CardHeader'
)
const { FinalizeAllButton } = await import(
	'../../packages/ui/src/pages/visual/FinalizeAllButton'
)
const { ToastProvider } = await import('../../packages/ui/src/components/Toast')

/**
 * 视觉设定工作台卡头行为（task06 契约 §4 快照形状）：草稿/定稿状态渲染、
 * 定稿与重开走 production.finalizeCard / reopenCard、触发开工的那次定稿
 * 弹出去留确认（只是提示不是闸门）、改回草稿前弹过期说明、「全部定稿」
 * 列出会被定稿的卡。覆盖确认点 1 废止后卡头层保留的契约行为——候选层的
 * 「在这张基础上改」与恢复旧版由卡组件（s2/s3）与 e2e 覆盖。
 */

const mountedViews: { unmount(): Promise<void> }[] = []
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
	mountedViews.push(view)
	return view
}
afterEach(async () => {
	while (mountedViews.length) await mountedViews.pop()?.unmount()
	document.body.innerHTML = ''
	vi.restoreAllMocks()
	delete (window as unknown as { novelive?: unknown }).novelive
})

function visualSnapshot() {
	return {
		workId: 'w1',
		title: '灯塔卷',
		phase: 'active',
		status: 'active',
		chapters: [{ chapterId: 'ch1', status: 'waiting' }],
		chapterTitles: { ch1: '第一章' },
		spend: {
			inputTokens: 0,
			outputTokens: 0,
			images: 0,
			referenceCostUsd: null,
		},
		visual: {
			cards: [
				{
					cardId: 'style',
					kind: 'style',
					status: 'final',
					firstChapter: false,
				},
				{
					cardId: 'keeper',
					kind: 'character',
					status: 'draft',
					firstChapter: true,
				},
			],
			gates: { styleFinal: true, firstChapterReady: false },
			style: {
				sourceKind: 'illustration',
				reason: '原作彩色插图，创作者没有拒绝。',
			},
			groups: [
				{
					cardId: 'keeper',
					costumeId: 'coat',
					costumeName: '旧外套',
					characterName: '守塔人',
					versions: [
						{
							version: 1,
							createdAt: 1000,
							candidates: [
								{
									candidateIndex: 1,
									cachePath: 'cache/v1-1.png',
									source: 'batch',
								},
							],
						},
					],
					current: { version: 1, candidateIndex: 1 },
				},
			],
			notes: [],
		},
	}
}

function installNovelive(calls: { command: string; payload: unknown }[]) {
	const novelive = {
		call(command: string, payload: unknown) {
			calls.push({ command, payload })
			return {
				promise: Promise.resolve(visualSnapshot()),
				cancel() {},
			}
		},
		on() {
			return () => {}
		},
		resourceUrl: (path: string) => `novelive://cache/${path}`,
	}
	;(window as unknown as { novelive: unknown }).novelive = novelive
}

type Calls = { command: string; payload: unknown }[]

async function mountWorkbench(
	calls: Calls,
	options?: {
		/** 定稿命令的返回快照（默认 visualSnapshot()——放行门未开）。 */
		finalizeResult?: unknown
		/** 渲染哪张卡的卡头（默认 draft 角色卡 keeper）。 */
		cardId?: string
		/** 额外渲染页头的「全部定稿」按钮。 */
		withFinalizeAll?: boolean
	},
) {
	installNovelive(calls)
	const snapshot = visualSnapshot()
	const cardId = options?.cardId ?? 'keeper'
	const card = snapshot.visual.cards.find((entry) => entry.cardId === cardId)
	if (!card) throw new Error(`fixture must define card ${cardId}`)
	const outletContext = {
		snapshot,
		pending: () => false,
		project: undefined,
		run: (command: string, payload: unknown) => {
			calls.push({ command, payload })
			return Promise.resolve(options?.finalizeResult ?? visualSnapshot())
		},
		clearActionError: () => {},
	}
	const view = await mount(
		h(
			ToastProvider,
			null,
			h(
				MemoryRouter,
				{ initialEntries: ['/work/w1/visual'] },
				h(
					Routes,
					null,
					h(
						Route,
						{
							path: '/work/w1/visual',
							element: h(Outlet, { context: outletContext }),
						},
						h(Route, {
							index: true,
							element: h(
								'div',
								null,
								h(CardHeader, {
									workId: 'w1',
									visual: snapshot.visual as never,
									card: card as never,
									title: '守塔人',
								}),
								options?.withFinalizeAll
									? h(FinalizeAllButton, {
											workId: 'w1',
											visual: snapshot.visual as never,
										})
									: null,
							),
						}),
					),
				),
			),
		),
	)
	await act(async () => {})
	return view
}

function bodyText(): string {
	return document.body.textContent ?? ''
}

async function clickButton(text: string) {
	const button = [...document.querySelectorAll('button')].find(
		(el) => el.textContent?.trim() === text,
	)
	if (!button) throw new Error(`button not found: ${text}`)
	await act(async () => {
		button.click()
	})
}

function testId(id: string): Element | null {
	return document.querySelector(`[data-testid="${id}"]`)
}

describe('visual workbench card header (task06 contract)', () => {
	it('renders draft/final status and the finalize entry on a draft card', async () => {
		const calls: Calls = []
		await mountWorkbench(calls)
		expect(testId('card-header')).toBeTruthy()
		expect(testId('card-status')?.textContent).toContain('草稿')
		expect(testId('card-finalize')).toBeTruthy()
		expect(testId('card-ask-agent')).toBeTruthy()
	})

	it('renders 已定稿 with a lock on a final card and no finalize button', async () => {
		const calls: Calls = []
		await mountWorkbench(calls, { cardId: 'style' })
		expect(testId('card-status')?.textContent).toContain('已定稿')
		expect(testId('card-finalize')).toBeNull()
	})

	it('finalizes a draft card through production.finalizeCard', async () => {
		const calls: Calls = []
		await mountWorkbench(calls)
		const finalize = testId('card-finalize')
		expect(finalize).toBeTruthy()
		await act(async () => {
			;(finalize as HTMLButtonElement).click()
		})
		expect(
			calls.some(
				(call) =>
					call.command === 'production.finalizeCard' &&
					(call.payload as { cardId?: string }).cardId === 'keeper',
			),
		).toBe(true)
	})

	it('reopens a final card through production.reopenCard after the stale warning', async () => {
		const calls: Calls = []
		await mountWorkbench(calls, { cardId: 'style' })
		// 「改回草稿」收在 ⋯ 菜单里：先点开菜单（trigger 只有图标，
		// aria-label 是「更多」），菜单项按钮带透传的 testId。
		const trigger = [...document.querySelectorAll('button')].find(
			(el) => el.getAttribute('aria-label') === '更多',
		)
		expect(trigger).toBeTruthy()
		await act(async () => {
			;(trigger as HTMLButtonElement).click()
		})
		const reopenItem = document.querySelector('[data-testid="card-reopen"]')
		expect(reopenItem).toBeTruthy()
		await act(async () => {
			;(reopenItem as HTMLButtonElement).click()
		})
		// 先弹过期说明确认（reopen-warning），确认后才发命令。
		expect(testId('reopen-warning')).toBeTruthy()
		expect(calls.some((call) => call.command === 'production.reopenCard')).toBe(
			false,
		)
		const confirm = testId('reopen-confirm')
		expect(confirm).toBeTruthy()
		await act(async () => {
			;(confirm as HTMLButtonElement).click()
		})
		expect(
			calls.some(
				(call) =>
					call.command === 'production.reopenCard' &&
					(call.payload as { cardId?: string }).cardId === 'style',
			),
		).toBe(true)
	})

	it('shows the real stale count in the reopen warning when the card carries one', async () => {
		const calls: Calls = []
		installNovelive(calls)
		const snapshot = visualSnapshot()
		// 快照逐卡透出计数（契约 visual.cards[].staleCount）：画风卡 3 张
		// 已画好的图会随重开翻过期——确认对话框必须说出这个数字。
		const styled = {
			...snapshot,
			visual: {
				...snapshot.visual,
				cards: snapshot.visual.cards.map((card) =>
					card.cardId === 'style' ? { ...card, staleCount: 3 } : card,
				),
			},
		}
		const card = styled.visual.cards.find((entry) => entry.cardId === 'style')
		if (!card) throw new Error('fixture must define style card')
		const outletContext = {
			snapshot: styled,
			pending: () => false,
			project: undefined,
			run: (command: string, payload: unknown) => {
				calls.push({ command, payload })
				return Promise.resolve(styled)
			},
			clearActionError: () => {},
		}
		await mount(
			h(
				ToastProvider,
				null,
				h(
					MemoryRouter,
					{ initialEntries: ['/work/w1/visual'] },
					h(
						Routes,
						null,
						h(
							Route,
							{
								path: '/work/w1/visual',
								element: h(Outlet, { context: outletContext }),
							},
							h(Route, {
								index: true,
								element: h(CardHeader, {
									workId: 'w1',
									visual: styled.visual as never,
									card: card as never,
									title: '画风',
								}),
							}),
						),
					),
				),
			),
		)
		const trigger = [...document.querySelectorAll('button')].find(
			(el) => el.getAttribute('aria-label') === '更多',
		)
		await act(async () => {
			;(trigger as HTMLButtonElement).click()
		})
		const reopenItem = document.querySelector('[data-testid="card-reopen"]')
		await act(async () => {
			;(reopenItem as HTMLButtonElement).click()
		})
		// 计数分支：「已用它画好的 3 张图会标为过期」。
		expect(testId('reopen-warning')?.textContent).toContain('3')
		expect(testId('reopen-warning')?.textContent).toContain('过期')
	})

	it('prompts stay-or-go when the finalize triggers chapter 1 (spec: 触发开工的那次定稿弹确认)', async () => {
		const calls: Calls = []
		// 这次定稿让放行条件首次成立：返回快照里 firstChapterReady 变 true。
		const triggered = {
			...visualSnapshot(),
			visual: {
				...visualSnapshot().visual,
				gates: { styleFinal: true, firstChapterReady: true },
			},
		}
		await mountWorkbench(calls, { finalizeResult: triggered })
		const finalize = testId('card-finalize')
		await act(async () => {
			;(finalize as HTMLButtonElement).click()
		})
		// 确认是弹窗不是强制跳转：创作者还在工作台（卡头仍在），弹窗给出
		// 去留两个选择——制作不等确认。
		expect(testId('start-confirm-dialog')).toBeTruthy()
		expect(bodyText()).toContain('第一章开始制作')
		expect(bodyText()).toContain('去制作页')
		expect(bodyText()).toContain('留下')
		expect(testId('card-header')).toBeTruthy()
		// 选「留下」：弹窗关闭，仍在工作台。
		await clickButton('留下')
		await vi.waitFor(() => expect(bodyText()).not.toContain('去制作页'), {
			timeout: 5_000,
		})
		expect(testId('card-header')).toBeTruthy()
	})

	it('navigates to the production page when choosing to leave in the trigger prompt', async () => {
		const calls: Calls = []
		const triggered = {
			...visualSnapshot(),
			visual: {
				...visualSnapshot().visual,
				gates: { styleFinal: true, firstChapterReady: true },
			},
		}
		await mountWorkbench(calls, { finalizeResult: triggered })
		const finalize = testId('card-finalize')
		await act(async () => {
			;(finalize as HTMLButtonElement).click()
		})
		// 「去制作页」导航离开工作台（MemoryRouter 下路由离开，卡头卸载）。
		await clickButton('去制作页')
		await vi.waitFor(() => expect(testId('card-header')).toBeNull(), {
			timeout: 5_000,
		})
	})

	it('does not prompt when the finalize does not flip the gate (silent finalize)', async () => {
		const calls: Calls = []
		// 返回快照放行门仍未开——其他定稿是安静的（规格「其余定稿静默」）。
		await mountWorkbench(calls)
		const finalize = testId('card-finalize')
		await act(async () => {
			;(finalize as HTMLButtonElement).click()
		})
		expect(testId('start-confirm-dialog')).toBeNull()
	})
})

describe('finalize-all flow', () => {
	it('lists the draft cards to be finalized in the confirm dialog', async () => {
		const calls: Calls = []
		await mountWorkbench(calls, { withFinalizeAll: true })
		const button = testId('finalize-all')
		expect(button).toBeTruthy()
		await act(async () => {
			;(button as HTMLButtonElement).click()
		})
		const confirm = testId('finalize-all-confirm')
		expect(confirm).toBeTruthy()
		// 草稿卡只有 keeper——名单里有它（角色名取自候选组），已定的画风不在。
		expect(confirm?.textContent).toContain('守塔人')
		expect(confirm?.textContent).not.toContain('画风')
	})

	it('finalizes every draft card in order through production.finalizeCard', async () => {
		const calls: Calls = []
		await mountWorkbench(calls, { withFinalizeAll: true })
		await act(async () => {
			;(testId('finalize-all') as HTMLButtonElement).click()
		})
		// 确认弹窗里的主按钮（与页头按钮同文案——取弹窗内那个）。
		const confirmButton = [...document.querySelectorAll('button')].filter(
			(el) => el.textContent?.trim() === '全部定稿',
		)
		expect(confirmButton.length).toBeGreaterThan(1)
		await act(async () => {
			confirmButton[confirmButton.length - 1]?.click()
		})
		await vi.waitFor(
			() =>
				expect(
					calls.some(
						(call) =>
							call.command === 'production.finalizeCard' &&
							(call.payload as { cardId?: string }).cardId === 'keeper',
					),
				).toBe(true),
			{ timeout: 5_000 },
		)
		// 已定的画风卡不重复定稿（幂等也不该再发——它不在草稿名单里）。
		expect(
			calls.some(
				(call) =>
					call.command === 'production.finalizeCard' &&
					(call.payload as { cardId?: string }).cardId === 'style',
			),
		).toBe(false)
	})
})
