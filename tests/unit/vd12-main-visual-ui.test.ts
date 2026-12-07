import type { ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import '../fixtures/mini-dom'
import type { WorkSettings } from '@novelive/format/model'

// mini-dom sets window/document globals before react-dom freezes canUseDOM at module load.
const { act, createElement: h } = await import('react')
const { createRoot } = await import('react-dom/client')
const { MemoryRouter, Outlet, Route, Routes } = await import('react-router-dom')
const { LibraryPage } = await import(
	'../../packages/ui/src/pages/library/LibraryPage'
)
const { WorkSettingsDrawer } = await import(
	'../../packages/ui/src/pages/work/WorkSettings'
)
const { ToastProvider } = await import('../../packages/ui/src/components/Toast')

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
})

async function flush(times = 5) {
	for (let i = 0; i < times; i++) {
		await act(async () => {
			await Promise.resolve()
		})
	}
}

function baseSettings(overrides?: Partial<WorkSettings>): WorkSettings {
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
		...overrides,
	}
}

describe('vd12 main visual library cover and work settings UI', () => {
	it('renders mainVisual cover image with version query, falls back to GradientCover when absent or errored, and updates on version change', async () => {
		const calls: string[] = []
		Object.defineProperty(window, 'novelive', {
			configurable: true,
			writable: true,
			value: {
				resourceUrl: (path: string) =>
					`novelive://cache/${path.split('/').map(encodeURIComponent).join('/')}`,
				call: (command: string) => {
					calls.push(command)
					if (command === 'production.getQueue')
						return {
							promise: Promise.resolve({
								active: null,
								queued: [],
								inactive: [],
							}),
							cancel() {},
						}
					return { promise: Promise.resolve({}), cancel() {} }
				},
				on: () => () => {},
				host: {
					appState: async () => ({
						creator: 'ready' as const,
						generation: 1,
						breakerOpen: false,
						logDir: '/tmp',
						homeDir: '/tmp',
					}),
					homeDir: async () => '/tmp',
					installed: { list: async () => [] },
					progress: { load: async () => null },
				},
			},
		})

		const works = [
			{
				workId: 'w-cover',
				title: '有主视觉的作品',
				published: 1,
				chapters: 2,
				reviewPending: false,
				imported: false,
				lastActivityAt: 10,
				mainVisual: { src: 'production/hash-v1.webp', version: 101 },
				project: {
					directory: '/tmp/proj-a',
					seriesId: 's1',
					seriesTitle: '系列甲',
					volumeId: 'v1',
					volumeTitle: '卷一',
					volumeIndex: 1,
				},
			},
			{
				workId: 'w-plain',
				title: '无主视觉的作品',
				published: 0,
				chapters: 1,
				reviewPending: false,
				imported: false,
				lastActivityAt: 5,
				project: {
					directory: '/tmp/proj-b',
					seriesId: 's2',
					seriesTitle: '系列乙',
					volumeId: 'v1',
					volumeTitle: '卷一',
					volumeIndex: 1,
				},
			},
		]

		let libraryState = {
			status: 'ready' as const,
			works,
			unreadable: [],
			error: null,
		}

		function LibraryHost() {
			return h(Outlet, {
				context: {
					library: libraryState,
					refreshLibrary: async () => {},
					productionBusy: false,
				},
			})
		}

		const appNode = (rev: number) =>
			h(
				ToastProvider,
				null,
				h(
					MemoryRouter,
					{ initialEntries: ['/'], key: rev },
					h(
						Routes,
						null,
						h(
							Route,
							{ element: h(LibraryHost) },
							h(Route, { path: '/', element: h(LibraryPage) }),
						),
					),
				),
			)

		const host = document.createElement('div')
		document.body.appendChild(host)
		const root = createRoot(host)
		mountedViews.push({
			async unmount() {
				await act(async () => {
					root.unmount()
				})
				host.remove()
			},
		})

		await act(async () => {
			root.render(appNode(1))
		})
		await flush()

		const coverImgs = document.querySelectorAll(
			'[data-testid="library-cover-image"]',
		)
		expect(coverImgs).toHaveLength(1)
		expect(coverImgs[0].getAttribute('src')).toBe(
			'novelive://cache/production/hash-v1.webp?v=101',
		)
		const gradientCovers = document.querySelectorAll('[data-palette]')
		expect(gradientCovers).toHaveLength(1)

		// Image load error -> falls back to GradientCover
		await act(async () => {
			coverImgs[0].dispatchEvent(new Event('error'))
		})
		expect(
			document.querySelectorAll('[data-testid="library-cover-image"]'),
		).toHaveLength(0)
		expect(document.querySelectorAll('[data-palette]')).toHaveLength(2)

		// Redraw updates mainVisual src & version -> new cover renders cleanly
		libraryState = {
			...libraryState,
			works: [
				{
					...works[0],
					mainVisual: { src: 'production/hash-v2.webp', version: 202 },
				},
				works[1],
			],
		}
		await act(async () => {
			root.render(appNode(1))
		})
		await flush()
		const updatedImgs = document.querySelectorAll(
			'[data-testid="library-cover-image"]',
		)
		expect(updatedImgs).toHaveLength(1)
		expect(updatedImgs[0].getAttribute('src')).toBe(
			'novelive://cache/production/hash-v2.webp?v=202',
		)
		expect(calls).toContain('production.getQueue')
	})

	it('WorkSettingsDrawer displays derived/manual accent source and invokes work.restoreDerivedAccent', async () => {
		const restoreCalls: unknown[] = []
		let currentSettings = baseSettings({
			accent: '#a03040',
			accentSource: 'manual',
		})
		Object.defineProperty(window, 'novelive', {
			configurable: true,
			writable: true,
			value: {
				call: (command: string, payload: unknown) => {
					if (command === 'editor.snapshot')
						return {
							promise: Promise.resolve({
								chapter: {},
								settings: structuredClone(currentSettings),
								settingsRevision: 'rev-1',
								undoLines: [],
							}),
							cancel() {},
						}
					if (command === 'config.get')
						return {
							promise: Promise.resolve({
								production: { writer: { presets: [] } },
							}),
							cancel() {},
						}
					if (command === 'work.restoreDerivedAccent') {
						restoreCalls.push(payload)
						currentSettings = baseSettings({
							accent: '#3a7ca5',
							accentSource: 'main-visual',
						})
						return {
							promise: Promise.resolve({
								revision: 'rev-2',
								settings: structuredClone(currentSettings),
							}),
							cancel() {},
						}
					}
					return {
						promise: Promise.reject(new Error(`unexpected command ${command}`)),
						cancel() {},
					}
				},
				on: () => () => {},
			},
		})

		const outletCtx = {
			snapshot: {
				workId: 'w1',
				phase: 'producing',
				status: 'producing',
				chapters: [{ chapterId: 'ch0001' }],
				visual: {
					mainVisual: { cachePath: 'production/mv.webp', createdAt: 100 },
				},
			},
			busy: false,
			run: async () => false,
		}

		function ShellOutlet() {
			return h(Outlet, { context: outletCtx })
		}

		await mount(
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
		await flush()

		const sourceEl = document.querySelector('[data-testid="accent-source"]')
		const restoreBtn = document.querySelector(
			'[data-testid="restore-derived-accent"]',
		)
		expect(sourceEl?.getAttribute('data-accent-source')).toBe('manual')
		expect(sourceEl?.textContent).toContain('手动设置')
		expect(restoreBtn).toBeInstanceOf(HTMLButtonElement)
		if (!(restoreBtn instanceof HTMLButtonElement))
			throw new Error('restore button missing')
		expect(restoreBtn.disabled).toBe(false)

		await act(async () => {
			restoreBtn.click()
		})
		await flush()

		expect(restoreCalls).toEqual([{ workId: 'w1' }])
		expect(sourceEl?.getAttribute('data-accent-source')).toBe('main-visual')
		expect(sourceEl?.textContent).toContain('来自主视觉')
		expect(restoreBtn.disabled).toBe(true)
	})

	it('WorkSettingsDrawer does not flip main-visual accent on unchanged blur and enables restore when accent is unset', async () => {
		const saveCalls: unknown[] = []
		const restoreCalls: unknown[] = []
		let currentSettings = baseSettings({
			accent: '#3a7ca5',
			accentSource: 'main-visual',
		})
		Object.defineProperty(window, 'novelive', {
			configurable: true,
			writable: true,
			value: {
				call: (command: string, payload: unknown) => {
					if (command === 'editor.snapshot')
						return {
							promise: Promise.resolve({
								chapter: {},
								settings: structuredClone(currentSettings),
								settingsRevision: 'rev-1',
								undoLines: [],
							}),
							cancel() {},
						}
					if (command === 'config.get')
						return {
							promise: Promise.resolve({
								production: { writer: { presets: [] } },
							}),
							cancel() {},
						}
					if (command === 'work.saveSettings') {
						saveCalls.push(payload)
						const typed = payload as { settings: WorkSettings }
						currentSettings = structuredClone(typed.settings)
						return {
							promise: Promise.resolve({
								revision: 'rev-save',
								settings: structuredClone(currentSettings),
							}),
							cancel() {},
						}
					}
					if (command === 'work.restoreDerivedAccent') {
						restoreCalls.push(payload)
						currentSettings = baseSettings({
							accent: '#3a7ca5',
							accentSource: 'main-visual',
						})
						return {
							promise: Promise.resolve({
								revision: 'rev-restore',
								settings: structuredClone(currentSettings),
							}),
							cancel() {},
						}
					}
					return {
						promise: Promise.reject(new Error(`unexpected command ${command}`)),
						cancel() {},
					}
				},
				on: () => () => {},
			},
		})

		const outletCtx = {
			snapshot: {
				workId: 'w1',
				phase: 'producing',
				status: 'producing',
				chapters: [{ chapterId: 'ch0001' }],
				visual: {
					mainVisual: { cachePath: 'production/mv.webp', createdAt: 100 },
				},
			},
			busy: false,
			run: async () => false,
		}

		function ShellOutlet() {
			return h(Outlet, { context: outletCtx })
		}

		const renderDrawer = () =>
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
			)

		const firstView = await mount(renderDrawer())
		await flush()

		const accentInput = document.querySelector('input[aria-label="作品主色"]')
		if (!(accentInput instanceof HTMLInputElement))
			throw new Error('accent input missing')
		expect(accentInput.value).toBe('#3a7ca5')

		await act(async () => {
			accentInput.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
			accentInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
		})
		await flush()

		expect(saveCalls).toHaveLength(0)
		const sourceEl = document.querySelector('[data-testid="accent-source"]')
		expect(sourceEl?.getAttribute('data-accent-source')).toBe('main-visual')
		expect(sourceEl?.textContent).toContain('来自主视觉')

		// Verify focusout triggers saveSettings when value actually changes
		await act(async () => {
			const setter = Object.getOwnPropertyDescriptor(
				window.HTMLInputElement.prototype,
				'value',
			)?.set
			setter?.call(accentInput, '#112233')
			accentInput.dispatchEvent(new Event('input', { bubbles: true }))
		})
		await act(async () => {
			accentInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
		})
		await flush()
		expect(saveCalls).toHaveLength(1)
		expect(sourceEl?.getAttribute('data-accent-source')).toBe('manual')

		await firstView.unmount()

		// Unset accent with mainVisual present -> restore button is enabled and restores
		currentSettings = baseSettings()
		await mount(renderDrawer())
		await flush()

		const unsetSource = document.querySelector('[data-testid="accent-source"]')
		const restoreBtn = document.querySelector(
			'[data-testid="restore-derived-accent"]',
		)
		expect(unsetSource?.getAttribute('data-accent-source')).toBe('unset')
		expect(unsetSource?.textContent).toContain('未设置')
		expect(restoreBtn).toBeInstanceOf(HTMLButtonElement)
		if (!(restoreBtn instanceof HTMLButtonElement))
			throw new Error('restore button missing')
		expect(restoreBtn.disabled).toBe(false)

		await act(async () => {
			restoreBtn.click()
		})
		await flush()

		expect(restoreCalls).toEqual([{ workId: 'w1' }])
		expect(unsetSource?.getAttribute('data-accent-source')).toBe('main-visual')
		expect(unsetSource?.textContent).toContain('来自主视觉')
		expect(restoreBtn.disabled).toBe(true)
	})
})
