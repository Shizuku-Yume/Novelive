import type { ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '../fixtures/mini-dom'

// mini-dom sets window/document globals before react-dom freezes canUseDOM at module load.

const { act, createElement: h } = await import('react')
const { createRoot } = await import('react-dom/client')
const { MemoryRouter, Outlet, Route, Routes } = await import('react-router-dom')
const { ToastProvider } = await import('../../packages/ui/src/components/Toast')
const { WorkCover, coverImageUrl } = await import(
	'../../packages/ui/src/components/WorkCover'
)
const { LibraryPage } = await import(
	'../../packages/ui/src/pages/library/LibraryPage'
)
const { WorkPage } = await import('../../packages/ui/src/pages/work/WorkPage')
const { WorkProduction } = await import(
	'../../packages/ui/src/pages/work/WorkProduction'
)
const { AppShell } = await import('../../packages/ui/src/shell/AppShell')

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
		async render(next: ReactNode) {
			await act(async () => {
				root.render(next)
			})
		},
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

async function flush(times = 6) {
	for (let i = 0; i < times; i++) {
		await act(async () => {
			await Promise.resolve()
		})
	}
}

function installStorage() {
	const data = new Map<string, string>()
	Object.defineProperty(globalThis, 'localStorage', {
		value: {
			getItem: (key: string) => data.get(key) ?? null,
			setItem: (key: string, value: string) =>
				void data.set(key, String(value)),
			removeItem: (key: string) => void data.delete(key),
			clear: () => data.clear(),
		},
		configurable: true,
		writable: true,
	})
}

type BridgeEvent = {
	scope: string
	scopeId: string
	seq: number
	at: string
	event: { type: string; payload: unknown }
}

function installBridge({
	works = [],
	installedPackages = [],
	productionGet,
}: {
	works?: unknown[]
	installedPackages?: unknown[]
	productionGet?: (workId: string) => unknown
}) {
	const handlers = new Map<string, Set<(payload: unknown) => void>>()
	let currentWorks = works
	let currentPackages = installedPackages
	const novelive = {
		resourceUrl: (path: string) =>
			`novelive://cache/${path.split('/').map(encodeURIComponent).join('/')}`,
		call: (command: string, payload: { workId?: string }) => {
			if (command === 'library.list')
				return {
					promise: Promise.resolve({ works: currentWorks, unreadable: [] }),
					cancel() {},
				}
			if (command === 'production.get' && productionGet)
				return {
					promise: Promise.resolve(productionGet(payload.workId ?? '')),
					cancel() {},
				}
			if (command === 'production.getQueue')
				return {
					promise: Promise.resolve({
						active: null,
						queued: [],
						inactive: [],
					}),
					cancel() {},
				}
			if (command === 'config.get')
				return {
					promise: Promise.resolve({
						configError: 'not-needed-in-test',
					}),
					cancel() {},
				}
			return { promise: Promise.resolve({}), cancel() {} }
		},
		on(event: string, handler: (payload: unknown) => void) {
			let set = handlers.get(event)
			if (!set) {
				set = new Set()
				handlers.set(event, set)
			}
			set.add(handler)
			return () => set?.delete(handler)
		},
		host: {
			appState: async () => ({
				creator: 'ready' as const,
				generation: 1,
				breakerOpen: false,
				logDir: '/tmp',
				homeDir: '/tmp',
			}),
			homeDir: async () => '/tmp',
			installed: { list: async () => currentPackages },
			progress: { load: async () => null },
		},
	}
	Object.defineProperty(window, 'novelive', {
		configurable: true,
		writable: true,
		value: novelive,
	})
	return {
		setWorks(next: unknown[]) {
			currentWorks = next
		},
		setPackages(next: unknown[]) {
			currentPackages = next
		},
		emit(envelope: BridgeEvent) {
			for (const handler of handlers.get('event') ?? []) handler(envelope)
		},
	}
}

beforeEach(() => {
	installStorage()
	Object.defineProperty(window, 'matchMedia', {
		value: () => ({
			matches: false,
			addEventListener() {},
			removeEventListener() {},
		}),
		configurable: true,
		writable: true,
	})
	const proto = (window as unknown as { HTMLElement: { prototype: object } })
		.HTMLElement.prototype as Record<string, unknown>
	if (!proto.scrollTo) proto.scrollTo = () => {}
})

afterEach(async () => {
	vi.useRealTimers()
	while (mountedViews.length) {
		await mountedViews.pop()?.unmount()
	}
	document.body.innerHTML = ''
	delete (window as unknown as { novelive?: unknown }).novelive
})

describe('WorkCover shared component & coverImageUrl', () => {
	it('builds versioned resourceUrl, falls back on error/missing, and resets failure on version or src change', async () => {
		installBridge({})
		expect(coverImageUrl(undefined)).toBeUndefined()
		expect(coverImageUrl({ src: 'production/mv.webp', version: 42 })).toBe(
			'novelive://cache/production/mv.webp?v=42',
		)

		const view = await mount(
			h(WorkCover, {
				seed: 'work-1',
				mainVisual: { src: 'production/mv.webp', version: 1 },
				surface: 'hero',
				testId: 'test-cover-img',
			}),
		)

		const img1 = view.host.querySelector('[data-testid="test-cover-img"]')
		expect(img1?.getAttribute('src')).toBe(
			'novelive://cache/production/mv.webp?v=1',
		)
		expect(img1?.getAttribute('data-work-cover')).toBe('image')
		expect(img1?.getAttribute('data-cover-surface')).toBe('hero')
		expect(view.host.querySelector('[data-palette]')).toBeNull()

		// Image fails to load -> falls back to GradientCover
		await act(async () => {
			img1?.dispatchEvent(new Event('error'))
		})
		expect(view.host.querySelector('[data-testid="test-cover-img"]')).toBeNull()
		expect(view.host.querySelector('[data-palette]')).not.toBeNull()

		// Version bumps -> clears failure immediately and renders new URL
		await view.render(
			h(WorkCover, {
				seed: 'work-1',
				mainVisual: { src: 'production/mv.webp', version: 2 },
				surface: 'hero',
				testId: 'test-cover-img',
			}),
		)
		const img2 = view.host.querySelector('[data-testid="test-cover-img"]')
		expect(img2?.getAttribute('src')).toBe(
			'novelive://cache/production/mv.webp?v=2',
		)
		expect(view.host.querySelector('[data-palette]')).toBeNull()

		// Error again -> cleared to undefined -> re-supplied with same src+version resets error state
		await act(async () => {
			img2?.dispatchEvent(new Event('error'))
		})
		expect(view.host.querySelector('[data-palette]')).not.toBeNull()

		await view.render(
			h(WorkCover, {
				seed: 'work-1',
				mainVisual: undefined,
				surface: 'hero',
				testId: 'test-cover-img',
			}),
		)
		await view.render(
			h(WorkCover, {
				seed: 'work-1',
				mainVisual: { src: 'production/mv.webp', version: 2 },
				surface: 'hero',
				testId: 'test-cover-img',
			}),
		)
		expect(
			view.host
				.querySelector('[data-testid="test-cover-img"]')
				?.getAttribute('src'),
		).toBe('novelive://cache/production/mv.webp?v=2')

		// Error on URL A -> switch to URL B -> switch back to URL A retries rendering <img>
		await view.render(
			h(WorkCover, {
				seed: 'work-1',
				mainVisual: { src: 'production/a.webp', version: 1 },
				surface: 'hero',
				testId: 'test-cover-img',
			}),
		)
		const imgA = view.host.querySelector('[data-testid="test-cover-img"]')
		await act(async () => {
			imgA?.dispatchEvent(new Event('error'))
		})
		expect(view.host.querySelector('[data-testid="test-cover-img"]')).toBeNull()

		await view.render(
			h(WorkCover, {
				seed: 'work-2',
				mainVisual: { src: 'production/b.webp', version: 1 },
				surface: 'hero',
				testId: 'test-cover-img',
			}),
		)
		expect(
			view.host
				.querySelector('[data-testid="test-cover-img"]')
				?.getAttribute('src'),
		).toBe('novelive://cache/production/b.webp?v=1')

		await view.render(
			h(WorkCover, {
				seed: 'work-1',
				mainVisual: { src: 'production/a.webp', version: 1 },
				surface: 'hero',
				testId: 'test-cover-img',
			}),
		)
		expect(
			view.host
				.querySelector('[data-testid="test-cover-img"]')
				?.getAttribute('src'),
		).toBe('novelive://cache/production/a.webp?v=1')
	})
})

describe('WorkPage HeroCard mainVisual surface', () => {
	it('renders library mainVisual, updates immediately on snapshot redraw, and falls back when absent', async () => {
		const workWithVisual = '11111111-1111-4111-8111-111111111111'
		const zeroSpend = {
			inputTokens: 0,
			outputTokens: 0,
			images: 0,
			referenceCostUsd: null,
		}
		const baseChapters = [
			{ chapterId: 'ch0001', status: 'published', priority: false },
		]
		const bridge = installBridge({
			works: [
				{
					workId: workWithVisual,
					title: '风铃记',
					published: 1,
					chapters: 2,
					reviewPending: false,
					imported: false,
					lastActivityAt: 10,
					mainVisual: { src: 'production/hero-v1.webp', version: 100 },
					project: {
						directory: '/tmp/proj',
						seriesId: 's1',
						seriesTitle: '系列',
						volumeId: 'v0001',
						volumeTitle: '卷一',
						volumeIndex: 1,
					},
				},
			],
			productionGet: (workId) => ({
				workId,
				title: '风铃记',
				phase: 'done',
				status: 'idle',
				chapters: baseChapters,
				visual: null,
				spend: zeroSpend,
			}),
		})

		let libraryWorks: {
			workId: string
			title: string
			published: number
			chapters: number
			reviewPending: boolean
			imported: boolean
			lastActivityAt: number
			mainVisual?: { src: string; version: number }
		}[] = [
			{
				workId: workWithVisual,
				title: '风铃记',
				published: 1,
				chapters: 2,
				reviewPending: false,
				imported: false,
				lastActivityAt: 10,
				mainVisual: { src: 'production/hero-v1.webp', version: 100 },
			},
		]

		function ShellOutlet() {
			return h(Outlet, {
				context: {
					library: {
						status: 'ready',
						works: libraryWorks,
						unreadable: [],
						error: null,
						refresh: async () => {},
					},
				},
			})
		}

		const app = (entry: string) =>
			h(
				ToastProvider,
				null,
				h(
					MemoryRouter,
					{ initialEntries: [entry] },
					h(
						Routes,
						null,
						h(
							Route,
							{ element: h(ShellOutlet) },
							h(
								Route,
								{ path: '/work/:id', element: h(WorkProduction) },
								h(Route, { index: true, element: h(WorkPage) }),
							),
						),
					),
				),
			)

		const view = await mount(app(`/work/${workWithVisual}`))
		await flush()

		const heroWrap = view.host.querySelector('[data-testid="work-hero-cover"]')
		const heroImg = heroWrap?.querySelector(
			'[data-testid="work-hero-cover-image"]',
		)
		expect(heroImg?.getAttribute('src')).toBe(
			'novelive://cache/production/hero-v1.webp?v=100',
		)
		expect(heroWrap?.querySelector('[data-palette]')).toBeNull()

		// Snapshot update with newer mainVisual updates HeroCard immediately without waiting for library refresh
		await act(async () => {
			bridge.emit({
				scope: 'work',
				scopeId: workWithVisual,
				seq: 1,
				at: new Date().toISOString(),
				event: {
					type: 'production.snapshot',
					payload: {
						workId: workWithVisual,
						title: '风铃记',
						phase: 'done',
						status: 'idle',
						chapters: baseChapters,
						spend: zeroSpend,
						visual: {
							cards: [],
							gates: { styleFinal: true, firstChapterReady: true },
							style: { sourceKind: 'sample', reason: '' },
							groups: [],
							notes: [],
							mainVisual: {
								cachePath: 'production/hero-v2.webp',
								createdAt: 200,
							},
						},
					},
				},
			})
		})
		await flush()

		expect(
			heroWrap
				?.querySelector('[data-testid="work-hero-cover-image"]')
				?.getAttribute('src'),
		).toBe('novelive://cache/production/hero-v2.webp?v=200')

		// Snapshot update with equal version but newer src wins over libraryMainVisual
		libraryWorks = [
			{
				...libraryWorks[0],
				mainVisual: { src: 'production/hero-v2.webp', version: 200 },
			},
		]
		await act(async () => {
			bridge.emit({
				scope: 'work',
				scopeId: workWithVisual,
				seq: 1.5,
				at: new Date().toISOString(),
				event: {
					type: 'production.snapshot',
					payload: {
						workId: workWithVisual,
						title: '风铃记',
						phase: 'done',
						status: 'idle',
						chapters: baseChapters,
						spend: zeroSpend,
						visual: {
							cards: [],
							gates: { styleFinal: true, firstChapterReady: true },
							style: { sourceKind: 'sample', reason: '' },
							groups: [],
							notes: [],
							mainVisual: {
								cachePath: 'production/hero-v2-same-sec.webp',
								createdAt: 200,
							},
						},
					},
				},
			})
		})
		await flush()
		expect(
			heroWrap
				?.querySelector('[data-testid="work-hero-cover-image"]')
				?.getAttribute('src'),
		).toBe('novelive://cache/production/hero-v2-same-sec.webp?v=200')

		// Removing mainVisual from both falls back to GradientCover
		libraryWorks = [
			{
				...libraryWorks[0],
				mainVisual: undefined,
			},
		]
		await act(async () => {
			bridge.emit({
				scope: 'work',
				scopeId: workWithVisual,
				seq: 2,
				at: new Date().toISOString(),
				event: {
					type: 'production.snapshot',
					payload: {
						workId: workWithVisual,
						title: '风铃记',
						phase: 'done',
						status: 'idle',
						chapters: baseChapters,
						spend: zeroSpend,
						visual: null,
					},
				},
			})
		})
		await view.render(app(`/work/${workWithVisual}`))
		await flush()
		expect(
			view.host.querySelector('[data-testid="work-hero-cover-image"]'),
		).toBeNull()
		expect(
			view.host.querySelector('[data-testid="work-hero-cover"] [data-palette]'),
		).not.toBeNull()
	})
})

describe('AppShell sidebar & LibraryPage imported package mainVisual surfaces', () => {
	it('renders mainVisual in sidebar current-work thumbnail and updates on library refresh', async () => {
		vi.useFakeTimers()
		const workId = 'work-sidebar'
		const bridge = installBridge({
			works: [
				{
					workId,
					title: '侧栏作品',
					published: 1,
					chapters: 1,
					reviewPending: false,
					imported: false,
					lastActivityAt: 10,
					mainVisual: { src: 'production/side-v1.webp', version: 11 },
				},
			],
		})
		localStorage.setItem('novelive.recentWork', workId)

		const view = await mount(
			h(
				ToastProvider,
				null,
				h(
					MemoryRouter,
					{ initialEntries: ['/'] },
					h(
						Routes,
						null,
						h(
							Route,
							{ element: h(AppShell) },
							h(Route, { path: '/', element: h('div') }),
						),
					),
				),
			),
		)
		await flush()

		const sideImg = view.host.querySelector(
			'[data-testid="sidebar-work-cover-image"]',
		)
		expect(sideImg?.getAttribute('src')).toBe(
			'novelive://cache/production/side-v1.webp?v=11',
		)
		expect(
			view.host.querySelector(
				'[data-testid="sidebar-work-cover"] [data-palette]',
			),
		).toBeNull()

		// Main visual redrawn -> production.snapshot triggers debounced library.list refresh
		bridge.setWorks([
			{
				workId,
				title: '侧栏作品',
				published: 1,
				chapters: 1,
				reviewPending: false,
				imported: false,
				lastActivityAt: 20,
				mainVisual: { src: 'production/side-v2.webp', version: 22 },
			},
		])
		await act(async () => {
			bridge.emit({
				scope: 'work',
				scopeId: workId,
				seq: 1,
				at: new Date().toISOString(),
				event: {
					type: 'production.snapshot',
					payload: { workId, chapters: [] },
				},
			})
			await vi.advanceTimersByTimeAsync(500)
		})
		await flush()

		expect(
			view.host
				.querySelector('[data-testid="sidebar-work-cover-image"]')
				?.getAttribute('src'),
		).toBe('novelive://cache/production/side-v2.webp?v=22')
	})

	it('renders mainVisual and fallback in sidebar package thumbnail and LibraryPage PackageWorkCard', async () => {
		const pkgWithVisual = {
			workId: 'pkg-with-mv',
			title: '带封面作品包',
			version: 2,
			chapters: 3,
			published: 3,
			mainVisual: { src: 'installed/pkg-1/main-visual.webp', version: 2 },
		}
		const pkgWithoutVisual = {
			workId: 'pkg-plain',
			title: '无封面作品包',
			version: 1,
			chapters: 2,
			published: 2,
		}
		const bridge = installBridge({
			works: [],
			installedPackages: [pkgWithVisual, pkgWithoutVisual],
		})
		localStorage.setItem('novelive.recentWork', 'package:pkg-with-mv:2')

		const view = await mount(
			h(
				ToastProvider,
				null,
				h(
					MemoryRouter,
					{ initialEntries: ['/?tab=imported'] },
					h(
						Routes,
						null,
						h(
							Route,
							{ element: h(AppShell) },
							h(Route, { path: '/', element: h(LibraryPage) }),
						),
					),
				),
			),
		)
		await flush()

		// Sidebar package thumbnail
		const sidePkgImg = view.host.querySelector(
			'[data-testid="sidebar-package-cover-image"]',
		)
		expect(sidePkgImg?.getAttribute('src')).toBe(
			'novelive://cache/installed/pkg-1/main-visual.webp?v=2',
		)

		// Library imported-works tab cards
		const importedImgs = view.host.querySelectorAll(
			'[data-testid="imported-cover"] [data-testid="library-cover-image"]',
		)
		expect(importedImgs).toHaveLength(1)
		expect(importedImgs[0].getAttribute('src')).toBe(
			'novelive://cache/installed/pkg-1/main-visual.webp?v=2',
		)
		const importedFallbacks = view.host.querySelectorAll(
			'[data-testid="imported-cover"] [data-palette]',
		)
		expect(importedFallbacks).toHaveLength(1)

		// Error on imported cover image -> falls back to GradientCover
		await act(async () => {
			importedImgs[0].dispatchEvent(new Event('error'))
		})
		expect(
			view.host.querySelectorAll(
				'[data-testid="imported-cover"] [data-testid="library-cover-image"]',
			),
		).toHaveLength(0)
		expect(
			view.host.querySelectorAll(
				'[data-testid="imported-cover"] [data-palette]',
			),
		).toHaveLength(2)

		// library.changed refreshes AppShell sidebar package thumbnail and version in place
		bridge.setPackages([
			{
				...pkgWithVisual,
				version: 3,
				mainVisual: { src: 'installed/pkg-2/main-visual.webp', version: 3 },
			},
			pkgWithoutVisual,
		])
		await act(async () => {
			bridge.emit({
				scope: 'app',
				scopeId: 'library',
				seq: 1,
				at: new Date().toISOString(),
				event: { type: 'library.changed', payload: { workId: 'pkg-with-mv' } },
			})
		})
		await flush()
		expect(
			view.host
				.querySelector('[data-testid="sidebar-package-cover-image"]')
				?.getAttribute('src'),
		).toBe('novelive://cache/installed/pkg-2/main-visual.webp?v=3')
		expect(view.host.textContent).toContain('v3')
	})
})
