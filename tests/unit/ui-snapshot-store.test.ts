import type { ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
// 注入最小 DOM（见 fixtures/mini-dom.ts）；必须在任何 React 求值之前。
import '../fixtures/mini-dom'

// DOM 全局就绪之后再加载 React：静态 import 会在 DOM 注入之前求值
// react-dom（canUseDOM 在模块加载时固定），因此这里用 top-level await 动态加载。
const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const {
	createSnapshotPublishedStore,
	publishedCountFromSnapshot,
	useSnapshotPublishedCount,
	buildShellOutletContext,
} = await import('../../packages/ui/src/shell/snapshot-store')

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

describe('createSnapshotPublishedStore（外部存储）', () => {
	it('observe 记录发布后订阅者收到通知，getSnapshot 返回新计数', () => {
		const store = createSnapshotPublishedStore()
		const seen: number[] = []
		store.subscribe(() => {
			seen.push(store.getSnapshot().get('w1') ?? -1)
		})
		store.observe('w1', 2)
		expect(store.getSnapshot().get('w1')).toBe(2)
		expect(seen).toEqual([2])
	})

	it('计数只增不减：回退与重复 observe 不通知订阅者', () => {
		const store = createSnapshotPublishedStore()
		store.observe('w1', 3)
		let notifications = 0
		const firstSnapshot = store.getSnapshot()
		store.subscribe(() => {
			notifications += 1
		})
		store.observe('w1', 1)
		store.observe('w1', 3)
		expect(notifications).toBe(0)
		expect(store.getSnapshot().get('w1')).toBe(3)
		// 无变化时 map 身份稳定：useSyncExternalStore 不会因引用变化空转
		expect(store.getSnapshot()).toBe(firstSnapshot)
	})

	it('退订后不再接收通知', () => {
		const store = createSnapshotPublishedStore()
		let notifications = 0
		const unsubscribe = store.subscribe(() => {
			notifications += 1
		})
		store.observe('w1', 1)
		unsubscribe()
		store.observe('w1', 2)
		expect(notifications).toBe(1)
	})

	it('多部作品的计数互相隔离', () => {
		const store = createSnapshotPublishedStore()
		store.observe('w1', 2)
		store.observe('w2', 5)
		expect(store.getSnapshot().get('w1')).toBe(2)
		expect(store.getSnapshot().get('w2')).toBe(5)
		expect(store.getSnapshot().get('w3')).toBeUndefined()
	})
})

describe('publishedCountFromSnapshot（纯提取）', () => {
	it('只数 published 章节', () => {
		const result = publishedCountFromSnapshot({
			workId: 'w1',
			chapters: [
				{ status: 'published' },
				{ status: 'draft' },
				{ status: 'published' },
				{ status: 'waiting' },
			],
		})
		expect(result).toEqual({ workId: 'w1', count: 2 })
	})

	it('零发布时返回 0（observe 据此不产生条目）', () => {
		const result = publishedCountFromSnapshot({
			workId: 'w1',
			chapters: [{ status: 'draft' }],
		})
		expect(result.count).toBe(0)
	})
})

describe('useSnapshotPublishedCount（订阅隔离）', () => {
	it('订阅组件随计数重渲染；无关作品的快照不触发重渲染', async () => {
		const store = createSnapshotPublishedStore()
		let renders = 0
		function Probe() {
			renders += 1
			const count = useSnapshotPublishedCount(store, 'w1')
			return createElement('output', null, String(count ?? 'none'))
		}
		const view = await mount(createElement(Probe))
		expect(view.host.textContent).toBe('none')

		// 无关作品的快照事件：渲染粒度精确到单作品——observe(w2) 虽会通知
		// 存储的监听者，但 useSyncExternalStore 的快照值是 w1 的计数原语，
		// Object.is 比较未变即不重渲染（这是高频快照不级联的关键保证）
		const baseline = renders
		await act(async () => {
			store.observe('w2', 4)
		})
		expect(renders).toBe(baseline)
		expect(view.host.textContent).toBe('none')
		// w1 计数变化：必须重渲染并读到新值
		await act(async () => {
			store.observe('w1', 2)
		})
		expect(renders).toBeGreaterThan(baseline)
		expect(view.host.textContent).toBe('2')
		await view.unmount()
	})

	it('workId 未定时读取为 undefined', async () => {
		const store = createSnapshotPublishedStore()
		store.observe('w1', 3)
		function Probe() {
			const count = useSnapshotPublishedCount(store, undefined)
			return createElement('output', null, String(count ?? 'none'))
		}
		const view = await mount(createElement(Probe))
		expect(view.host.textContent).toBe('none')
		await view.unmount()
	})
})

describe('buildShellOutletContext（纯构建器）', () => {
	it('按键透传输入，输出是新对象（useMemo 语义的可测核心）', () => {
		const input = { agentOpen: false, library: { works: [] }, extra: 1 }
		const output = buildShellOutletContext(input)
		expect(output).toEqual(input)
		expect(output).not.toBe(input)
		// 同输入重复构建互不影响身份：记忆化由调用侧 useMemo 负责
		const again = buildShellOutletContext(input)
		expect(again).not.toBe(output)
	})
})
