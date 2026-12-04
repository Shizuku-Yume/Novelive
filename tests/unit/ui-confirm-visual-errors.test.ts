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
 * IPC-29 residual (01-H): the confirm-visual banner must never render the
 * backend's raw English screening error verbatim — the humanized copy is the
 * headline and the raw detail hides behind the collapsed 详细信息 disclosure.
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

function candidate(id: string) {
	return { id, cachePath: `cache/${id}.png` }
}

function snapshotWithImported({
	fallback,
	error,
}: {
	fallback: boolean
	error?: string
}) {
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
			mainVisuals: [candidate('visual-1'), candidate('visual-2')],
			supplemental: [],
			characters: [],
			importedIllustrations: {
				fallback,
				...(error ? { error } : {}),
				recommended: [],
				selected: [],
				candidates: [candidate('epub-1')],
			},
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

async function mountConfirm(snapshot: unknown) {
	installNovelive()
	// useWorkProduction reads the outlet context — provide exactly the shape
	// the page consumes; no command ever fires in these tests.
	const outletContext = {
		snapshot,
		pending: () => false,
		project: undefined,
		run: () => Promise.resolve(false),
		clearActionError: () => {},
	}
	const view = await mount(
		h(
			ToastProvider,
			null,
			h(
				MemoryRouter,
				{ initialEntries: ['/work/w1/confirm-visual'] },
				h(
					Routes,
					null,
					h(
						Route,
						{
							path: '/work/w1/confirm-visual',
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

async function clickText(text: string) {
	const button = [...document.querySelectorAll('button')].find(
		(el) => el.textContent?.trim() === text,
	)
	if (!button) throw new Error(`button not found: ${text}`)
	await act(async () => {
		button.click()
	})
}

/** mini-dom 没有 closest()：手动向上找带 inert/aria-hidden 的祖先。 */
function collapsedAncestor(el: Element): Element | null {
	let node = el.parentElement
	while (node) {
		if (
			node.hasAttribute('inert') ||
			node.getAttribute('aria-hidden') === 'true'
		)
			return node
		node = node.parentElement
	}
	return null
}

function detailParagraph(raw: string): Element | undefined {
	return [...document.querySelectorAll('p')].find((el) =>
		(el.textContent ?? '').includes(raw),
	)
}

describe('confirm-visual screening error humanization (IPC-29)', () => {
	it('fallback banner shows humanized copy, never the raw English error', async () => {
		await mountConfirm(
			snapshotWithImported({
				fallback: true,
				error: 'screening blocked by content policy',
			}),
		)
		const text = bodyText()
		expect(text).toContain('未能筛选 EPUB 插图，已显示全部插图，可手动选择。')
		// The raw backend English string must never be the visible banner copy.
		const status = document.querySelector('[role="status"]')
		expect(status?.textContent ?? '').not.toContain(
			'screening blocked by content policy',
		)
		// The humanized generic sentence replaces it (unknown shape → 通用句).
		expect(status?.textContent ?? '').toContain('无法完成操作，请重试。')
	})

	it('fallback banner without a raw error shows only the bare fallback sentence, no retry copy', async () => {
		await mountConfirm(snapshotWithImported({ fallback: true }))
		const status = [...document.querySelectorAll('[role="status"]')].map(
			(el) => el.textContent ?? '',
		)
		expect(
			status.some((text) =>
				text.includes('未能筛选 EPUB 插图，已显示全部插图，可手动选择。'),
			),
		).toBe(true)
		// rawError 缺失：通用句「无法完成操作，请重试。」绝不出现——没有
		// 可重试之事，拼上它反而误导。
		expect(status.some((text) => text.includes('无法完成操作，请重试。'))).toBe(
			false,
		)
	})

	it('keeps the raw backend detail reachable behind the collapsed 详细信息 disclosure', async () => {
		await mountConfirm(
			snapshotWithImported({
				fallback: true,
				error: 'screening blocked by content policy',
			}),
		)
		// Collapsed by default: the disclosure toggle exists and the raw detail
		// region is inert/hidden (Collapse keeps content mounted but inert +
		// aria-hidden — visibility is the e2e layer's assertion).
		const toggle = [...document.querySelectorAll('button')].find(
			(el) => el.textContent?.trim() === '详细信息',
		)
		expect(toggle?.getAttribute('aria-expanded')).toBe('false')
		const detail = detailParagraph('screening blocked by content policy')
		expect(detail, 'raw detail must render inside the disclosure').toBeTruthy()
		expect(
			detail ? collapsedAncestor(detail) : null,
			'raw detail must be collapsed (inert/aria-hidden) until expanded',
		).toBeTruthy()
		await clickText('详细信息')
		expect(toggle?.getAttribute('aria-expanded')).toBe('true')
	})

	it('non-fallback banner is humanized the same way instead of interpolating the raw error', async () => {
		await mountConfirm(
			snapshotWithImported({
				fallback: false,
				error: 'vision model timed out after 30s',
			}),
		)
		const status = [...document.querySelectorAll('[role="status"]')].map(
			(el) => el.textContent ?? '',
		)
		expect(status.some((text) => text.includes('vision model timed out'))).toBe(
			false,
		)
		expect(status.some((text) => text.includes('无法完成操作，请重试。'))).toBe(
			true,
		)
		// Raw detail only inside the collapsed disclosure.
		const detail = detailParagraph('vision model timed out after 30s')
		expect(detail).toBeTruthy()
		expect(detail ? collapsedAncestor(detail) : null).toBeTruthy()
		await clickText('详细信息')
		const expanded = [...document.querySelectorAll('button')].find(
			(el) => el.textContent?.trim() === '详细信息',
		)
		expect(expanded?.getAttribute('aria-expanded')).toBe('true')
	})

	it('omits the disclosure entirely when no raw error detail exists', async () => {
		await mountConfirm(snapshotWithImported({ fallback: true }))
		const text = bodyText()
		expect(text).toContain('未能筛选 EPUB 插图，已显示全部插图，可手动选择。')
		expect(text).not.toContain('详细信息')
	})
})
