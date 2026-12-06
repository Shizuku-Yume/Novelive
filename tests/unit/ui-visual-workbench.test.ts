import type { ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
// 注入最小 DOM（见 fixtures/mini-dom.ts）；必须在任何 React 求值之前。
import '../fixtures/mini-dom'

// DOM 全局就绪之后再加载 React 全家桶（见 ui-import-dropzone 同一约束）。
const { act, createElement: h } = await import('react')
const { createRoot } = await import('react-dom/client')
const { MemoryRouter, Routes, Route, Outlet } = await import('react-router-dom')
const { ConfirmVisualPage } = await import(
	'../../packages/ui/src/pages/confirm/ConfirmVisualPage'
)
const { ToastProvider } = await import('../../packages/ui/src/components/Toast')

/**
 * 视觉设定工作台（取代确认点 1）的界面级行为：卡列表渲染草稿/定稿状态、
 * 定稿与重开走新命令、「在这张基础上改」带修改意见与张数、恢复旧版、
 * 触发开工的定稿弹出去留确认、命令失败经 humanizeError 本地化提示。
 * 快照按 task06 契约 §4 的形状（cards/gates/style/groups/notes）。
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
		phase: 'confirm-visual',
		status: 'confirm',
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
								{
									candidateIndex: 2,
									cachePath: 'cache/v1-2.png',
									source: 'batch',
								},
							],
						},
						{
							version: 2,
							createdAt: 2000,
							note: '表情再柔和一点',
							base: { version: 1, candidateIndex: 1 },
							candidates: [
								{
									candidateIndex: 1,
									cachePath: 'cache/v2-1.png',
									source: 'redraw',
								},
							],
						},
					],
					current: { version: 2, candidateIndex: 1 },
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

async function mountConfirm(
	snapshot: unknown,
	calls: { command: string; payload: unknown }[],
	options?: {
		/** 定稿命令的返回快照（默认 visualSnapshot()——放行门未开） */
		finalizeResult?: unknown
		/** 塞进 outlet context 的 actionError（模拟一次失败的命令） */
		actionError?: { command: string; error: unknown }
	},
) {
	installNovelive(calls)
	// useWorkProduction reads the outlet context — provide exactly the shape
	// the page consumes; run() 记录命令并按成功处理。
	const outletContext = {
		snapshot,
		pending: () => false,
		project: undefined,
		run: (command: string, payload: unknown) => {
			calls.push({ command, payload })
			return Promise.resolve(options?.finalizeResult ?? visualSnapshot())
		},
		actionError: options?.actionError,
		clearActionError: () => {},
	}
	const view = await mount(
		h(
			ToastProvider,
			null,
			h(
				MemoryRouter,
				{ initialEntries: ['/work/w1/confirm/visual'] },
				h(
					Routes,
					null,
					h(
						Route,
						{
							path: '/work/w1/confirm/visual',
							element: h(Outlet, { context: outletContext }),
						},
						h(Route, {
							index: true,
							element: h(ConfirmVisualPage),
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

describe('visual workbench card list (task06 contract)', () => {
	it('renders cards with draft/final status and the style source reason', async () => {
		const calls: { command: string; payload: unknown }[] = []
		await mountConfirm(visualSnapshot(), calls)
		const text = bodyText()
		expect(text).toContain('画风')
		expect(text).toContain('原作彩色插图，创作者没有拒绝。')
		expect(text).toContain('守塔人（第一章主要角色）')
		expect(text).toContain('草稿')
		expect(text).toContain('已定稿')
	})

	it('finalizes a draft card through production.finalizeCard', async () => {
		const calls: { command: string; payload: unknown }[] = []
		await mountConfirm(visualSnapshot(), calls)
		await clickButton('定稿')
		expect(
			calls.some(
				(call) =>
					call.command === 'production.finalizeCard' &&
					(call.payload as { cardId?: string }).cardId === 'keeper',
			),
		).toBe(true)
	})

	it('reopens a final card through production.reopenCard', async () => {
		const calls: { command: string; payload: unknown }[] = []
		await mountConfirm(visualSnapshot(), calls)
		await clickButton('重开')
		expect(
			calls.some(
				(call) =>
					call.command === 'production.reopenCard' &&
					(call.payload as { cardId?: string }).cardId === 'style',
			),
		).toBe(true)
	})

	it('redraws from a candidate with note and count through production.redrawCandidates', async () => {
		const calls: { command: string; payload: unknown }[] = []
		await mountConfirm(visualSnapshot(), calls)
		await clickButton('在这张基础上改')
		const textarea = document.querySelector('textarea')
		expect(textarea).toBeTruthy()
		await act(async () => {
			// mini-dom 的控件是直接赋值的结构化视图（见 ui-work-settings-pump）；
			// React 19 按 input 事件取当前 value，赋值后派发即模拟原生输入。
			;(textarea as unknown as { value: string }).value = '表情再坚定一点'
			textarea?.dispatchEvent(new Event('input', { bubbles: true }))
		})
		await clickButton('重画')
		const redraw = calls.find(
			(call) => call.command === 'production.redrawCandidates',
		)
		expect(redraw).toBeTruthy()
		expect(redraw?.payload).toMatchObject({
			workId: 'w1',
			cardId: 'keeper',
			costumeId: 'coat',
			baseVersion: 2,
			baseCandidateIndex: 1,
			note: '表情再坚定一点',
		})
	})

	it('restores the current candidate of an older version through production.restoreVersion', async () => {
		const calls: { command: string; payload: unknown }[] = []
		await mountConfirm(visualSnapshot(), calls)
		// 最新版 (v2) 的候选已是 current：它不出现「用这张」；版本 1 才有恢复入口。
		// 默认展开最新版，所以先切到版本 1。
		const select = [...document.querySelectorAll('select')].find((el) =>
			[...el.options].some((option) => option.textContent?.includes('版本')),
		)
		expect(select).toBeTruthy()
		await act(async () => {
			;(select as unknown as { value: string }).value = '1'
			select?.dispatchEvent(new Event('change', { bubbles: true }))
		})
		const useButtons = [...document.querySelectorAll('button')].filter((el) =>
			el.textContent?.includes('用这张'),
		)
		expect(useButtons.length).toBeGreaterThan(0)
		await act(async () => {
			useButtons[0]?.click()
		})
		const restore = calls.find(
			(call) => call.command === 'production.restoreVersion',
		)
		expect(restore).toBeTruthy()
		expect(restore?.payload).toMatchObject({
			workId: 'w1',
			cardId: 'keeper',
			costumeId: 'coat',
			version: 1,
			candidateIndex: 1,
		})
	})

	it('prompts stay-or-go when the finalize triggers chapter 1 (spec: 触发开工的那次定稿弹确认)', async () => {
		const calls: { command: string; payload: unknown }[] = []
		// 这次定稿让放行条件首次成立：返回快照里 firstChapterReady 变 true。
		const triggered = {
			...visualSnapshot(),
			visual: {
				...visualSnapshot().visual,
				gates: { styleFinal: true, firstChapterReady: true },
			},
		}
		await mountConfirm(visualSnapshot(), calls, { finalizeResult: triggered })
		await clickButton('定稿')
		// 确认是弹窗不是强制跳转：创作者还在工作台（定稿/重开入口仍在），
		// 弹窗给出去留两个选择——制作不等确认。
		expect(bodyText()).toContain('第一章开始制作')
		expect(bodyText()).toContain('去制作页')
		expect(bodyText()).toContain('留下')
		expect(bodyText()).toContain('画风')
		// 选「留下」：弹窗关闭，仍在工作台。
		await clickButton('留下')
		// Modal 退出动画 180ms 后才卸载（usePresence）：不等墙钟，等结果。
		await vi.waitFor(() => expect(bodyText()).not.toContain('去制作页'), {
			timeout: 5_000,
		})
		expect(bodyText()).toContain('画风')
	})

	it('offers the production page when choosing to leave in the trigger prompt', async () => {
		const calls: { command: string; payload: unknown }[] = []
		const triggered = {
			...visualSnapshot(),
			visual: {
				...visualSnapshot().visual,
				gates: { styleFinal: true, firstChapterReady: true },
			},
		}
		await mountConfirm(visualSnapshot(), calls, { finalizeResult: triggered })
		await clickButton('定稿')
		// 「去制作页」导航离开工作台（MemoryRouter 下路由离开，工作台卸载）。
		await clickButton('去制作页')
		await vi.waitFor(() => expect(bodyText()).not.toContain('在这张基础上改'), {
			timeout: 5_000,
		})
	})

	it('humanizes a failed workbench command into the toast, never the raw English code', async () => {
		const calls: { command: string; payload: unknown }[] = []
		// 后端命令错误是 {code, message} 形状：message 是英文技术原文，
		// humanizeError 必须把 code 映射成本地化文案，原文绝不进正文。
		await mountConfirm(visualSnapshot(), calls, {
			actionError: {
				command: 'production.finalizeCard',
				error: {
					code: 'internal',
					message: 'SQLite constraint failed: FK visual_card',
				},
			},
		})
		await act(async () => {})
		const region = document.body.querySelector('[role="status"]')
		const text = region?.textContent ?? bodyText()
		// 本地化文案（命令口吻的 internal：「无法完成操作，请重试。」）出现；
		// 英文原文与机器码都不进正文。
		expect(text).toContain('无法完成操作')
		expect(text).not.toContain('SQLite constraint failed')
		expect(text).not.toContain('internal')
	})
})
