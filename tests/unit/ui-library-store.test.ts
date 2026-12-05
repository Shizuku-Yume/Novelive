import type { ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LibraryStore as Store } from '../../packages/ui/src/shell/library-store'
// 注入最小 DOM（见 fixtures/mini-dom.ts）；必须在任何 React 求值之前。
import '../fixtures/mini-dom'

// DOM 全局就绪之后再加载 React：静态 import 会在 DOM 注入之前求值
// react-dom（canUseDOM 在模块加载时固定），因此这里用 top-level await 动态加载。
const { act, createElement, useEffect } = await import('react')
const { createRoot } = await import('react-dom/client')
const { useLibraryStore } = await import(
	'../../packages/ui/src/shell/library-store'
)

type NoveliveEvent = 'creator.ready' | 'creator.down' | 'event' | 'package.open'

function libraryResult(
	works: {
		workId: string
		title: string
		published: number
		chapters: number
	}[],
) {
	return {
		works: works.map((work) => ({
			reviewPending: false,
			imported: false,
			lastActivityAt: 0,
			...work,
		})),
		unreadable: [],
	}
}

/** window.novelive 的最小可控替身：call 排队应答，事件手动派发。 */
function installNovelive() {
	const handlers = new Map<NoveliveEvent, Set<(payload: unknown) => void>>()
	const calls: { command: string; payload: unknown }[] = []
	let responder: (command: string) => Promise<unknown> = async () => {
		throw { code: 'internal', message: 'no responder installed' }
	}
	const novelive = {
		call(command: string, payload: unknown) {
			calls.push({ command, payload })
			const promise = Promise.resolve().then(() => responder(command))
			return {
				promise,
				cancel() {},
			}
		},
		on(event: NoveliveEvent, handler: (payload: unknown) => void) {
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
		},
	}
	;(window as unknown as { novelive: unknown }).novelive = novelive
	return {
		calls,
		respond(fn: (command: string) => Promise<unknown>) {
			responder = fn
		},
		emit(event: NoveliveEvent, payload: unknown) {
			for (const handler of handlers.get(event) ?? []) handler(payload)
		},
		async flush() {
			await act(async () => {
				await Promise.resolve()
				await Promise.resolve()
			})
		},
	}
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
	vi.useRealTimers()
})

function Probe({ onStore }: { onStore: (store: Store) => void }) {
	const store = useLibraryStore()
	useEffect(() => {
		onStore(store)
	})
	return null
}

describe('useLibraryStore', () => {
	let bridge: ReturnType<typeof installNovelive>
	beforeEach(() => {
		bridge = installNovelive()
	})

	it('loads the library once ready and exposes works', async () => {
		bridge.respond(async (command) => {
			if (command === 'library.list')
				return libraryResult([
					{ workId: 'w1', title: '夜航', published: 1, chapters: 3 },
				])
			throw { code: 'unsupported', message: command }
		})
		let latest: Store | undefined
		await mount(
			createElement(Probe, {
				onStore: (store) => {
					latest = store
				},
			}),
		)
		await bridge.flush()
		expect(latest?.status).toBe('ready')
		expect(latest?.works.map((work) => work.title)).toEqual(['夜航'])
		expect(latest?.error).toBeNull()
		expect(
			bridge.calls.filter((call) => call.command === 'library.list').length,
		).toBeGreaterThan(0)
	})

	it('preserves works array identity on an unchanged refetch', async () => {
		// 事件驱动的防抖重读逐字节返回同样的作品记录时，works 数组本身
		// 不换引用——书库卡片墙与侧边栏挂在引用相等上跳过重渲染。
		bridge.respond(async (command) => {
			if (command === 'library.list')
				return libraryResult([
					{ workId: 'w1', title: '夜航', published: 1, chapters: 3 },
					{ workId: 'w2', title: '远星', published: 2, chapters: 5 },
				])
			throw { code: 'unsupported', message: command }
		})
		let latest: Store | undefined
		await mount(
			createElement(Probe, {
				onStore: (store) => {
					latest = store
				},
			}),
		)
		await bridge.flush()
		expect(latest?.status).toBe('ready')
		const firstWorks = latest?.works
		const firstRows = latest?.works.map((work) => work)
		expect(firstWorks).toBeDefined()

		await act(async () => {
			await latest?.refresh()
		})
		expect(latest?.works).toBe(firstWorks)
		expect(latest?.works[0]).toBe(firstRows?.[0])
		expect(latest?.works[1]).toBe(firstRows?.[1])
	})

	it('keeps surviving row references when a work is added or removed', async () => {
		// 长度变化时按 workId 对齐：新增一部作品不连带既有行的引用，
		// 书库只渲染新加的那张卡。
		let includeSecond = false
		bridge.respond(async (command) => {
			if (command === 'library.list')
				return libraryResult([
					{ workId: 'w1', title: '夜航', published: 1, chapters: 3 },
					...(includeSecond
						? [{ workId: 'w2', title: '远星', published: 2, chapters: 5 }]
						: []),
				])
			throw { code: 'unsupported', message: command }
		})
		let latest: Store | undefined
		await mount(
			createElement(Probe, {
				onStore: (store) => {
					latest = store
				},
			}),
		)
		await bridge.flush()
		const surviving = latest?.works[0]
		includeSecond = true
		await act(async () => {
			await latest?.refresh()
		})
		expect(latest?.works).toHaveLength(2)
		expect(latest?.works[0]).toBe(surviving)

		// 移除同样不连带：回到单条时 w1 的引用依旧。
		includeSecond = false
		await act(async () => {
			await latest?.refresh()
		})
		expect(latest?.works).toHaveLength(1)
		expect(latest?.works[0]).toBe(surviving)
	})

	it('replaces only the changed work row, keeping untouched rows referentially stable', async () => {
		// 制作推进只改一行的 published/chapters：那一条换新对象，
		// 其余行保留旧引用，变了行的卡片重渲染、没变的整张跳过。
		let published = 1
		bridge.respond(async (command) => {
			if (command === 'library.list')
				return libraryResult([
					{ workId: 'w1', title: '夜航', published, chapters: 3 },
					{ workId: 'w2', title: '远星', published: 2, chapters: 5 },
				])
			throw { code: 'unsupported', message: command }
		})
		let latest: Store | undefined
		await mount(
			createElement(Probe, {
				onStore: (store) => {
					latest = store
				},
			}),
		)
		await bridge.flush()
		const firstWorks = latest?.works
		const unchangedRow = latest?.works[1]
		const changedRow = latest?.works[0]

		published = 2
		await act(async () => {
			await latest?.refresh()
		})
		expect(latest?.works).not.toBe(firstWorks)
		expect(latest?.works[0]).not.toBe(changedRow)
		expect(latest?.works[0]?.published).toBe(2)
		expect(latest?.works[1]).toBe(unchangedRow)
	})

	it('treats reordered project fields as unchanged content', async () => {
		// project 是嵌套对象：后端按同一构造顺序序列化时逐字段相同，
		// 合并必须看透对象身份、按字段值判断相等。
		bridge.respond(async (command) => {
			if (command === 'library.list')
				return {
					works: [
						{
							workId: 'w1',
							title: '夜航',
							published: 1,
							chapters: 3,
							reviewPending: false,
							imported: false,
							lastActivityAt: 0,
							project: {
								directory: '/books/re0',
								seriesId: 're0',
								seriesTitle: 'Re:Zero',
								volumeId: 'v1',
								volumeTitle: '第一卷',
								volumeIndex: 1,
							},
						},
					],
					unreadable: [],
				}
			throw { code: 'unsupported', message: command }
		})
		let latest: Store | undefined
		await mount(
			createElement(Probe, {
				onStore: (store) => {
					latest = store
				},
			}),
		)
		await bridge.flush()
		const firstWorks = latest?.works
		await act(async () => {
			await latest?.refresh()
		})
		expect(latest?.works).toBe(firstWorks)
		expect(latest?.works[0]?.project).toBe(firstWorks?.[0]?.project)
	})

	it('refreshes on library.changed events (relocate/remove/import registration)', async () => {
		// PLY-1/SHR-2：library.relocate/remove 与导入注册路径在创作端（或宿主
		// 代发）广播 library.changed——播放器路由在 AppShell 之外调不到
		// refresh()，共享 store 必须靠这个事件保持新鲜。
		vi.useFakeTimers()
		bridge.respond(async (command) => {
			if (command === 'library.list') return libraryResult([])
			throw { code: 'unsupported', message: command }
		})
		await mount(
			createElement(Probe, {
				onStore: () => {},
			}),
		)
		await bridge.flush()
		const baseline = bridge.calls.filter(
			(call) => call.command === 'library.list',
		).length
		bridge.emit('event', {
			scope: 'app',
			scopeId: 'library',
			event: { type: 'library.changed', payload: { workId: 'w1' } },
		})
		await act(async () => {
			await vi.advanceTimersByTimeAsync(1000)
		})
		await bridge.flush()
		const after = bridge.calls.filter(
			(call) => call.command === 'library.list',
		).length
		expect(after - baseline).toBe(1)
	})

	it('refreshes on production events with debounce, not on every event', async () => {
		vi.useFakeTimers()
		bridge.respond(async (command) => {
			if (command === 'library.list')
				return libraryResult([
					{ workId: 'w1', title: '夜航', published: 1, chapters: 3 },
				])
			throw { code: 'unsupported', message: command }
		})
		await mount(
			createElement(Probe, {
				onStore: () => {},
			}),
		)
		await bridge.flush()
		const baseline = bridge.calls.filter(
			(call) => call.command === 'library.list',
		).length
		// 密集的制作事件（模拟制作中每秒多次快照）只合并成一次额外拉取。
		for (let index = 0; index < 5; index++) {
			bridge.emit('event', {
				scope: 'work',
				scopeId: 'w1',
				event: { type: 'production.snapshot', payload: {} },
			})
		}
		await act(async () => {
			await vi.advanceTimersByTimeAsync(1000)
		})
		await bridge.flush()
		const after = bridge.calls.filter(
			(call) => call.command === 'library.list',
		).length
		expect(after - baseline).toBe(1)
	})

	it('surfaces an error state when the fetch fails', async () => {
		bridge.respond(async () => {
			throw { code: 'internal', message: '读取失败' }
		})
		let latest: Store | undefined
		await mount(
			createElement(Probe, {
				onStore: (store) => {
					latest = store
				},
			}),
		)
		await bridge.flush()
		expect(latest?.status).toBe('error')
		expect(latest?.error).toBeTruthy()
	})

	it('ignores cancelled/creator_down rejections without flipping to error', async () => {
		bridge.respond(async () => {
			throw { code: 'creator_down', message: '创作端已断开' }
		})
		let latest: Store | undefined
		await mount(
			createElement(Probe, {
				onStore: (store) => {
					latest = store
				},
			}),
		)
		await bridge.flush()
		// 创作端断开有专门的中断横幅，书库不进入 error，保留 loading/上次数据。
		expect(latest?.status).not.toBe('error')
		expect(latest?.error).toBeNull()
	})

	it('refresh() triggers an immediate refetch', async () => {
		bridge.respond(async (command) => {
			if (command === 'library.list') return libraryResult([])
			throw { code: 'unsupported', message: command }
		})
		let latest: Store | undefined
		await mount(
			createElement(Probe, {
				onStore: (store) => {
					latest = store
				},
			}),
		)
		await bridge.flush()
		const baseline = bridge.calls.filter(
			(call) => call.command === 'library.list',
		).length
		await act(async () => {
			await latest?.refresh()
		})
		const after = bridge.calls.filter(
			(call) => call.command === 'library.list',
		).length
		expect(after).toBeGreaterThan(baseline)
	})

	it('refresh() behind an in-flight fetch resolves only after the trailing fetch', async () => {
		// mutation 之后紧跟 await refresh() 是 remove/relocate 后的固定动作：
		// 它绝不能落在 mutation 之前就发出的那次拉取上——否则界面把刚删掉的
		// 作品又渲染回来一拍。这里两次拉取都挂在 gate 上逐步放行：
		// refresh() 必须等尾随重读（第二轮、含新数据）落地才兑现，
		// 第一轮（mutation 前发出的旧快照）落地时绝不能提前兑现。
		let round = 0
		const first = Promise.withResolvers<void>()
		const second = Promise.withResolvers<void>()
		bridge.respond(async (command) => {
			if (command !== 'library.list')
				throw { code: 'unsupported', message: command }
			round += 1
			const mine = round
			if (mine === 1) await first.promise
			if (mine === 2) await second.promise
			return libraryResult([
				{
					workId: 'w1',
					title: mine === 1 ? '旧快照' : '新快照',
					published: 1,
					chapters: 3,
				},
			])
		})
		let latest: Store | undefined
		await mount(
			createElement(Probe, {
				onStore: (store) => {
					latest = store
				},
			}),
		)
		await bridge.flush()
		// 首次拉取仍在在途（挂在 gate 上）：此时 refresh() 排尾随。
		expect(
			bridge.calls.filter((call) => call.command === 'library.list').length,
		).toBe(1)
		let refreshed = false
		let refreshPromise: Promise<void> | undefined
		await act(async () => {
			refreshPromise = latest?.refresh().then(() => {
				refreshed = true
			})
		})
		// 放行首次拉取（mutation 前的旧数据）：它落地后尾随重读开始，
		// 但 refresh 此刻绝不能兑现——调用方要的是 mutation 后的数据。
		await act(async () => {
			first.resolve()
		})
		await bridge.flush()
		expect(refreshed).toBe(false)
		expect(
			bridge.calls.filter((call) => call.command === 'library.list').length,
		).toBe(2)
		// 放行尾随重读：refresh 兑现，store 里是尾随读取的新数据。
		await act(async () => {
			second.resolve()
		})
		await act(async () => {
			await refreshPromise
		})
		expect(refreshed).toBe(true)
		expect(latest?.works[0]?.title).toBe('新快照')
	})
})
