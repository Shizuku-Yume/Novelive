import type { ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, expect, test, vi } from 'vitest'
// 注入最小 DOM（见 fixtures/mini-dom.ts）；必须在任何 React 求值之前。
import '../fixtures/mini-dom'

const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { MemoryRouter, Route, Routes } = await import('react-router-dom')
const { PlayerPage } = await import(
	'../../packages/ui/src/pages/player/PlayerPage'
)

const mounted: { unmount(): Promise<void> }[] = []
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
	mounted.push(view)
	return view
}
afterEach(async () => {
	while (mounted.length) await mounted.pop()?.unmount()
	document.body.innerHTML = ''
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
})

const workId = '1b4833c0-f854-4ca4-aec8-eea2752f030a'

/**
 * PLY-1 修正后的空态门：「打开本地工程」只面向从未绑定过的作品，
 * 「重新定位工程文件夹」只面向绑定过但文件夹丢失/作品不在其中的作品。
 * 后端跨 IPC 只剩 {code, message}——playerUnboundMessage（请选择本地工程）
 * 是且仅是「没有绑定也没有手动目录」时的抛出文案（contract/errors.ts）。
 */
function installNoveliveOpenFailure(failure: {
	code: string
	message: string
}) {
	const novelive = {
		call(command: string) {
			if (command === 'production.playerChapter')
				return { promise: Promise.reject(failure), cancel() {} }
			if (command === 'library.list')
				return {
					promise: Promise.resolve({ works: [], unreadable: [] }),
					cancel() {},
				}
			return {
				promise: Promise.reject(new Error(`unexpected ${command}`)),
				cancel() {},
			}
		},
		on() {
			return () => {}
		},
		host: {},
		pickFolder: () => Promise.resolve(null),
		resourceUrl: (path: string) => path,
	}
	vi.stubGlobal('novelive', novelive)
	Object.defineProperty(window, 'novelive', {
		value: novelive,
		configurable: true,
		writable: true,
	})
}

async function mountPlayer() {
	const view = await mount(
		createElement(
			MemoryRouter,
			{ initialEntries: [`/work/${workId}/play`] },
			createElement(Routes, null, [
				createElement(Route, {
					path: '/work/:id/play',
					element: createElement(PlayerPage),
				}),
			]),
		),
	)
	// 让初始 loadProject 的拒绝与状态落地全部冲刷完。
	for (let i = 0; i < 12; i++)
		await act(async () => {
			await Promise.resolve()
		})
	return view
}

function gateState(host: HTMLElement) {
	const open = host.querySelector('.nl-player-open')
	const button = open?.querySelector('button')
	return {
		present: open !== null,
		reason: open?.querySelector('.nl-player-open-reason')?.textContent ?? null,
		button: button?.textContent ?? null,
	}
}

test('PLY-1: never-bound player (playerUnboundMessage) offers 打开本地工程', async () => {
	installNoveliveOpenFailure({
		code: 'not_found',
		message: '请选择本地工程',
	})
	const view = await mountPlayer()
	const gate = gateState(view.host as unknown as HTMLElement)
	expect(gate.present).toBe(true)
	expect(gate.button).toBe('打开本地工程')
	expect(gate.button).not.toBe('重新定位工程文件夹')
	expect(gate.reason).toBe('请选择本地工程')
})

test('PLY-1: bound-but-missing project offers 重新定位工程文件夹', async () => {
	installNoveliveOpenFailure({
		code: 'not_found',
		message: '工程中找不到这部作品',
	})
	const view = await mountPlayer()
	const gate = gateState(view.host as unknown as HTMLElement)
	expect(gate.present).toBe(true)
	expect(gate.button).toBe('重新定位工程文件夹')
	expect(gate.reason).toBe(
		'这部作品绑定的工程文件夹找不到了，可能已被移动或重命名。',
	)
})
