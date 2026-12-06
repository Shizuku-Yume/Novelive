import type { ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
// 注入最小 DOM（见 fixtures/mini-dom.ts）；必须在任何 React 求值之前。
import '../fixtures/mini-dom'

// DOM 全局就绪之后再加载 React 全家桶（见 ui-visual-workbench 同一约束）。
const { act, createElement: h } = await import('react')
const { createRoot } = await import('react-dom/client')
const { MemoryRouter, Routes, Route, Outlet } = await import('react-router-dom')
const { CardHeader } = await import(
	'../../packages/ui/src/pages/visual/CardHeader'
)
const { ToastProvider } = await import('../../packages/ui/src/components/Toast')

/**
 * 视觉工作台命令错误的本地化映射（取代 ui-confirm-visual-errors 在确认点 1
 * 上的覆盖——确认点 1 已废止，错误收口从页面 banner 变成卡头命令 toast）：
 * 类型化错误码（visual_style_not_final / visual_busy）按工作台语境本地化、
 * 后端已本地化的 message 原样采用、通用命令错误走 humanizeError——机器码
 * 与英文原文绝不进正文。快照按 task06 契约 §4 的形状。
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

function installNovelive() {
	const novelive = {
		call() {
			return {
				promise: Promise.reject(new Error('unexpected command')),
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

async function mountCardHeader(options: {
	actionError?: { command: string; error: unknown }
	/** 卡定稿状态（默认 draft keeper——定稿按钮出现）。 */
	status?: 'draft' | 'final'
}) {
	installNovelive()
	const snapshot = visualSnapshot()
	const card = snapshot.visual.cards[1]
	if (!card) throw new Error('fixture must define the character card')
	if (options.status) card.status = options.status
	// useWorkProduction 读 outlet context——按页面消费的精确形状提供；
	// 命令不会真的发出（finalize 走 context.run 的假实现）。
	const outletContext = {
		snapshot,
		pending: () => false,
		project: undefined,
		run: () => Promise.resolve(false),
		actionError: options.actionError,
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
							element: h(CardHeader, {
								workId: 'w1',
								visual: snapshot.visual as never,
								card: card as never,
								title: '守塔人',
							}),
						}),
					),
				),
			),
		),
	)
	await act(async () => {})
	return view
}

function toastText(): string {
	// Toast 渲染在 role="status" 区域（ToastProvider 的 live region）。
	const region = document.body.querySelector('[role="status"]')
	return region?.textContent ?? ''
}

describe('visual workbench command error mapping (task06 contract)', () => {
	it('localizes visual_style_not_final with workbench-context copy, never the raw English', async () => {
		await mountCardHeader({
			actionError: {
				command: 'production.redrawCandidates',
				error: {
					code: 'visual_style_not_final',
					message: 'style card is not final',
				},
			},
		})
		await act(async () => {})
		const text = toastText()
		expect(text).toContain('画风定稿后才能画造型候选，先去定稿画风。')
		expect(text).not.toContain('style card is not final')
		expect(text).not.toContain('visual_style_not_final')
	})

	it('localizes visual_busy without leaking the machine code', async () => {
		await mountCardHeader({
			actionError: {
				command: 'production.redrawCandidates',
				error: { code: 'visual_busy', message: 'redraw in flight' },
			},
		})
		await act(async () => {})
		const text = toastText()
		expect(text).toContain('这张卡正在重画，等这次完成。')
		expect(text).not.toContain('redraw in flight')
		expect(text).not.toContain('visual_busy')
	})

	it('adopts an already-localized backend message verbatim (it beats the code mapping)', async () => {
		// 契约 Revision (s1) §2：后端按场景写好中文 message（「候选正在重画，
		// 请等这次完成」）——它比通用码映射具体，直接进正文。
		await mountCardHeader({
			actionError: {
				command: 'production.redrawCandidates',
				error: {
					code: 'invalid_config',
					message: '候选正在重画，请等这次完成',
				},
			},
		})
		await act(async () => {})
		const text = toastText()
		expect(text).toContain('候选正在重画，请等这次完成')
		// 通用 invalid_config 文案（模型配置口吻）绝不能顶替它。
		expect(text).not.toContain('模型请求的配置无效')
	})

	it('humanizes a generic command error, never the raw English detail', async () => {
		await mountCardHeader({
			actionError: {
				command: 'production.finalizeCard',
				error: {
					code: 'internal',
					message: 'SQLite constraint failed: FK visual_card',
				},
			},
		})
		await act(async () => {})
		const text = toastText()
		expect(text).toContain('无法完成操作')
		expect(text).not.toContain('SQLite constraint failed')
		expect(text).not.toContain('internal')
	})

	it('invalid_config with an English technical message never shows the raw message', async () => {
		// 角色卡定稿门禁（「还有造型没有候选」）之外的后端英文原文只进 detail——
		// toast 正文是本地化文案（后端 message 是英文时不满足 localizedMessage
		// 的中文判定，退回码映射）。
		await mountCardHeader({
			actionError: {
				command: 'production.finalizeCard',
				error: {
					code: 'invalid_config',
					message: 'costume raincoat has no candidates',
				},
			},
		})
		await act(async () => {})
		const text = toastText()
		expect(text).not.toContain('costume raincoat has no candidates')
		expect(text).not.toContain('invalid_config')
	})
})
