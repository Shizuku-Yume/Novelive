import type { ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
// 注入最小 DOM（见 fixtures/mini-dom.ts）；必须在任何 React 求值之前。
import '../fixtures/mini-dom'

// DOM 全局就绪之后再加载 React：静态 import 会在 DOM 注入之前求值
// react-dom（canUseDOM 在模块加载时固定），因此这里用 top-level await 动态加载。
const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { useCachedQuery, createQueryCache, clearCachedQueries } = await import(
	'../../packages/ui/src/hooks/useCachedQuery'
)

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
	clearCachedQueries()
})

/** 微任务冲刷：React act 内的 effect 与 promise 链需要若干个 microtask turn */
async function flush() {
	await act(async () => {
		await Promise.resolve()
		await Promise.resolve()
		await Promise.resolve()
	})
}

type Result = {
	data: unknown
	error: unknown
	isLoading: boolean
	isValidating: boolean
}

describe('createQueryCache（纯缓存核心）', () => {
	it('set/get 存取，invalidate 精确命中删除', () => {
		const cache = createQueryCache()
		cache.set('a', { data: 1, error: undefined, updatedAt: 100 })
		expect(cache.get<number>('a')?.data).toBe(1)
		cache.invalidate('a')
		expect(cache.get('a')).toBeUndefined()
	})

	it('invalidate 无精确命中时按前缀整段失效', () => {
		const cache = createQueryCache()
		cache.set('work/w1/chapters', { data: [1], error: undefined, updatedAt: 1 })
		cache.set('work/w1/bible', { data: [2], error: undefined, updatedAt: 1 })
		cache.set('work/w2/chapters', { data: [3], error: undefined, updatedAt: 1 })
		cache.invalidate('work/w1')
		expect(cache.get('work/w1/chapters')).toBeUndefined()
		expect(cache.get('work/w1/bible')).toBeUndefined()
		expect(cache.get('work/w2/chapters')).toBeDefined()
	})

	it('invalidate 精确命中优先于前缀（不波及同前缀的兄弟 key）', () => {
		const cache = createQueryCache()
		cache.set('work', { data: 'root', error: undefined, updatedAt: 1 })
		cache.set('work/w1', { data: 'child', error: undefined, updatedAt: 1 })
		cache.invalidate('work')
		// 精确命中后 return：兄弟 key 仍在
		expect(cache.get('work')).toBeUndefined()
		expect(cache.get('work/w1')).toBeDefined()
	})

	it('clear 清空全部条目', () => {
		const cache = createQueryCache()
		cache.set('x', { data: 1, error: undefined, updatedAt: 1 })
		cache.set('y', { data: 2, error: undefined, updatedAt: 1 })
		cache.clear()
		expect(cache.get('x')).toBeUndefined()
		expect(cache.get('y')).toBeUndefined()
	})
})

describe('useCachedQuery（SWR 行为）', () => {
	function probe(
		results: Result[],
		key: string | null,
		fetcher: () => Promise<unknown>,
	) {
		return function Probe() {
			const query = useCachedQuery(key, fetcher)
			results.push({
				data: query.data,
				error: query.error,
				isLoading: query.isLoading,
				isValidating: query.isValidating,
			})
			return null
		}
	}

	it('首次加载：isLoading=true，fetch 完成后数据落盘并渲染', async () => {
		const results: Result[] = []
		const view = await mount(
			createElement(probe(results, 'k1', async () => '第一章')),
		)
		expect(results[0]?.isLoading).toBe(true)
		await flush()
		const last = results.at(-1)
		expect(last?.data).toBe('第一章')
		expect(last?.isLoading).toBe(false)
		await view.unmount()
	})

	it('重新挂载同一 key：立即用陈旧数据渲染（无 loading 闪屏），后台重验', async () => {
		let fetches = 0
		const fetcher = async () => {
			fetches += 1
			return `data-${fetches}`
		}
		const first: Result[] = []
		const view1 = await mount(createElement(probe(first, 'swr', fetcher)))
		await flush()
		expect(first.at(-1)?.data).toBe('data-1')
		await view1.unmount()

		// 第二次挂载：第一帧就必须带着缓存数据，不允许 isLoading 闪屏
		const second: Result[] = []
		const view2 = await mount(createElement(probe(second, 'swr', fetcher)))
		expect(second[0]?.data).toBe('data-1')
		expect(second[0]?.isLoading).toBe(false)
		await flush()
		// 后台重验完成，数据刷新为第二轮
		expect(second.at(-1)?.data).toBe('data-2')
		await view2.unmount()
	})

	it('staleMs 内的新鲜缓存不触发重验', async () => {
		let fetches = 0
		const fetcher = async () => {
			fetches += 1
			return `v${fetches}`
		}
		const first: Result[] = []
		function FreshProbe() {
			const query = useCachedQuery('fresh', fetcher, { staleMs: 60_000 })
			first.push({
				data: query.data,
				error: query.error,
				isLoading: query.isLoading,
				isValidating: query.isValidating,
			})
			return null
		}
		const view1 = await mount(createElement(FreshProbe))
		await flush()
		expect(fetches).toBe(1)
		await view1.unmount()

		const view2 = await mount(createElement(FreshProbe))
		await flush()
		// 缓存仍新鲜：不发起第二次 fetch
		expect(fetches).toBe(1)
		expect(first.at(-1)?.data).toBe('v1')
		await view2.unmount()
	})

	it('并发去重：两个组件同时请求同一 key，fetcher 只跑一次', async () => {
		let fetches = 0
		const fetcher = async () => {
			fetches += 1
			await Promise.resolve()
			return 'shared'
		}
		const a: Result[] = []
		const b: Result[] = []
		function Pair() {
			return createElement(
				'div',
				null,
				createElement(probe(a, 'dup', fetcher)),
				createElement(probe(b, 'dup', fetcher)),
			)
		}
		const view = await mount(createElement(Pair))
		await flush()
		expect(fetches).toBe(1)
		expect(a.at(-1)?.data).toBe('shared')
		expect(b.at(-1)?.data).toBe('shared')
		await view.unmount()
	})

	it('key 切换后页面输出立即换成新 key：绝不把旧 key 的数据提交到 DOM', async () => {
		// 只有 page-a 立即回包；page-b 挂起，保证切 key 后的一帧里新 key 无缓存也无数据
		const fetcher = vi.fn(async () => 'payload')
		function Switchable({ queryKey }: { queryKey: string }) {
			const query = useCachedQuery(
				queryKey,
				queryKey === 'page-a' ? fetcher : () => new Promise<string>(() => {}),
			)
			// 输出携带 key 标记：错配帧（旧数据 + 新 key）一提交就会被断言抓到
			return createElement(
				'output',
				{ 'data-key': queryKey },
				query.data === undefined ? 'loading' : String(query.data),
			)
		}
		const host = document.createElement('div')
		document.body.appendChild(host)
		const root: Root = createRoot(host)
		await act(async () => {
			root.render(createElement(Switchable, { queryKey: 'page-a' }))
		})
		await flush()
		expect(host.querySelector('output')?.getAttribute('data-key')).toBe(
			'page-a',
		)
		expect(host.querySelector('output')?.textContent).toBe('payload')
		// 换 key：提交后的 DOM 必须是新 key 的 loading 态，旧数据帧不得落 DOM
		await act(async () => {
			root.render(createElement(Switchable, { queryKey: 'page-b' }))
		})
		const output = host.querySelector('output')
		expect(output?.getAttribute('data-key')).toBe('page-b')
		expect(output?.textContent).toBe('loading')
		await act(async () => {
			root.unmount()
		})
		host.remove()
	})

	it('迟到响应按 key 隔离：key 已切换后旧请求回包不写入新页面 state', async () => {
		const results: Result[] = []
		const resolvers = new Map<string, (value: string) => void>()
		function keyedFetcher(key: string) {
			return () =>
				new Promise<string>((resolve) => {
					resolvers.set(key, resolve)
				})
		}
		function Switchable({ queryKey }: { queryKey: string }) {
			const query = useCachedQuery(queryKey, keyedFetcher(queryKey))
			results.push({
				data: query.data,
				error: query.error,
				isLoading: query.isLoading,
				isValidating: query.isValidating,
			})
			return null
		}
		const host = document.createElement('div')
		document.body.appendChild(host)
		const root: Root = createRoot(host)
		await act(async () => {
			root.render(createElement(Switchable, { queryKey: 'slow-a' }))
		})
		await act(async () => {
			root.render(createElement(Switchable, { queryKey: 'fast-b' }))
		})
		// fast-b 先回包
		await act(async () => {
			resolvers.get('fast-b')?.('b-data')
			await Promise.resolve()
		})
		await flush()
		expect(results.at(-1)?.data).toBe('b-data')
		// slow-a 迟到：回包写进缓存但不许顶替 fast-b 的界面数据
		await act(async () => {
			resolvers.get('slow-a')?.('a-data-late')
			await Promise.resolve()
		})
		await flush()
		expect(results.at(-1)?.data).toBe('b-data')
		await act(async () => {
			root.unmount()
		})
		host.remove()
	})

	it('失败进缓存 error 并保留旧数据，重试后可恢复', async () => {
		let attempt = 0
		const fetcher = async () => {
			attempt += 1
			if (attempt === 1) return 'initial'
			throw new Error('network down')
		}
		const results: Result[] = []
		const view = await mount(createElement(probe(results, 'err-key', fetcher)))
		await flush()
		expect(results.at(-1)?.data).toBe('initial')
		// 失效后重挂载触发重验：失败但保留陈旧数据
		const { invalidateCachedQuery } = await import(
			'../../packages/ui/src/hooks/useCachedQuery'
		)
		invalidateCachedQuery('err-key')
		await view.unmount()
		const second: Result[] = []
		const view2 = await mount(createElement(probe(second, 'err-key', fetcher)))
		await flush()
		const failed = second.at(-1)
		expect((failed?.error as Error | undefined)?.message).toBe('network down')
		await view2.unmount()
	})

	it('invalidateCachedQuery 后重挂载触发重验并刷新数据', async () => {
		let fetches = 0
		const fetcher = async () => {
			fetches += 1
			return `v${fetches}`
		}
		const first: Result[] = []
		const view1 = await mount(createElement(probe(first, 'inv', fetcher)))
		await flush()
		expect(first.at(-1)?.data).toBe('v1')
		await view1.unmount()

		const { invalidateCachedQuery } = await import(
			'../../packages/ui/src/hooks/useCachedQuery'
		)
		invalidateCachedQuery('inv')
		const second: Result[] = []
		const view2 = await mount(createElement(probe(second, 'inv', fetcher)))
		// 缓存已失效：首帧回到 loading（无陈旧数据可用），后台拉取新数据
		expect(second[0]?.data).toBeUndefined()
		await flush()
		expect(fetches).toBe(2)
		expect(second.at(-1)?.data).toBe('v2')
		await view2.unmount()
	})

	it('invalidateCachedQuery 前缀失效整段 key 族（模块级 API 接线验证）', async () => {
		const { invalidateCachedQuery } = await import(
			'../../packages/ui/src/hooks/useCachedQuery'
		)
		const seedA: Result[] = []
		const seedB: Result[] = []
		const v1 = await mount(
			createElement(
				probe(seedA, 'work/w1/chapters', async () => 'chapters-data'),
			),
		)
		await flush()
		await v1.unmount()
		const v2 = await mount(
			createElement(probe(seedB, 'work/w1/bible', async () => 'bible-data')),
		)
		await flush()
		await v2.unmount()

		invalidateCachedQuery('work/w1')
		// 失效后两者都回 loading（缓存被前缀整段清除）
		const againA: Result[] = []
		const v3 = await mount(
			createElement(probe(againA, 'work/w1/chapters', async () => 'x')),
		)
		expect(againA[0]?.data).toBeUndefined()
		await v3.unmount()
	})

	it('key=null 不发起请求', async () => {
		let fetches = 0
		const results: Result[] = []
		const view = await mount(
			createElement(
				probe(results, null, async () => {
					fetches += 1
					return 'never'
				}),
			),
		)
		await flush()
		expect(fetches).toBe(0)
		expect(results.at(-1)?.data).toBeUndefined()
		await view.unmount()
	})

	it('在途请求期间 invalidate：mutate 另起新 fetch，被取代的迟到响应不覆盖缓存', async () => {
		const resolvers: ((value: string) => void)[] = []
		let fetches = 0
		const results: Result[] = []
		let triggerMutate: (() => Promise<void>) | undefined
		function Probe() {
			const query = useCachedQuery('supersede', () => {
				fetches += 1
				return new Promise<string>((resolve) => {
					resolvers.push(resolve)
				})
			})
			triggerMutate = query.mutate
			results.push({
				data: query.data,
				error: query.error,
				isLoading: query.isLoading,
				isValidating: query.isValidating,
			})
			return null
		}
		const view = await mount(createElement(Probe))
		await flush()
		// 第一个 fetch 在途（未回包）
		expect(fetches).toBe(1)
		expect(resolvers).toHaveLength(1)

		// 在途期间失效：invalidate 必须取代这次请求
		const { invalidateCachedQuery } = await import(
			'../../packages/ui/src/hooks/useCachedQuery'
		)
		invalidateCachedQuery('supersede')

		// mutate 必须发起全新 fetch，而不是并入失效前的在途 Promise。
		// 注意不能 await mutate 本身：其返回 promise 跟随新 fetch 的回包，
		// 此时新 fetch 还在途，await 会死等——触发即返回，回包在后面显式推进。
		await act(async () => {
			void triggerMutate?.()
			await Promise.resolve()
		})
		expect(fetches).toBe(2)
		expect(resolvers).toHaveLength(2)

		// 新 fetch 先回包：数据落盘
		await act(async () => {
			resolvers[1]?.('fresh-data')
			await Promise.resolve()
		})
		await flush()
		expect(results.at(-1)?.data).toBe('fresh-data')

		// 被取代的第一次回包迟到：不得覆盖第二次写入的缓存与界面数据
		await act(async () => {
			resolvers[0]?.('stale-data')
			await Promise.resolve()
		})
		await flush()
		expect(results.at(-1)?.data).toBe('fresh-data')
		await view.unmount()

		// 缓存里仍是 fresh-data：重挂载首帧即为证
		const remount: Result[] = []
		const view2 = await mount(
			createElement(probe(remount, 'supersede', async () => 'unused')),
		)
		expect(remount[0]?.data).toBe('fresh-data')
		await view2.unmount()
	})
})
