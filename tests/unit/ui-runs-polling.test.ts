import type { ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
// 注入最小 DOM（见 fixtures/mini-dom.ts）；必须在任何 React 求值之前。
import '../fixtures/mini-dom'

// DOM 全局就绪之后再加载 React：静态 import 会在 DOM 注入之前求值
// react-dom（canUseDOM 在模块加载时固定），因此这里用 top-level await 动态加载。
const { act, createElement, useEffect } = await import('react')
const { createRoot } = await import('react-dom/client')
const { useRunsFallbackPoll, useWorkflowDetail, useWorkflowList } =
	await import('../../packages/ui/src/pages/runs/useWorkflows')

type NoveliveEvent = 'creator.ready' | 'creator.down' | 'event' | 'package.open'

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

function workflowSummary(
	workflowKey: string,
	status: 'running' | 'done' | 'attention' | 'stopped',
) {
	return {
		workflowKey,
		kind: 'chapter' as const,
		subject: {
			chapterId: 'ch1',
			sceneId: null,
			assetId: null,
			sessionId: null,
			names: [],
			sourcePath: null,
			ordinal: null,
		},
		attempt: 1,
		status,
		startedAt: 1_000,
		endedAt: status === 'running' ? null : 2_000,
		activeMs: 1_000,
		usage: null,
		images: 0,
		runCount: 1,
		steps: [],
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

function callsOf(bridge: ReturnType<typeof installNovelive>, command: string) {
	return bridge.calls.filter((call) => call.command === command).length
}

describe('runs page polling', () => {
	let bridge: ReturnType<typeof installNovelive>
	beforeEach(() => {
		bridge = installNovelive()
	})

	function ListProbe({
		workId,
		onState,
	}: {
		workId: string
		onState(state: { hasRunning: boolean; loaded: boolean }): void
	}) {
		const state = useWorkflowList({ workId })
		useRunsFallbackPoll(state.hasRunning, state.refresh)
		useEffect(() => {
			onState(state)
		})
		return null
	}

	it('polls while a run is in-flight and stops the interval once idle', async () => {
		vi.useFakeTimers()
		let running = true
		bridge.respond(async (command) => {
			if (command === 'agentTrace.workflows')
				return {
					workflows: [workflowSummary('wf1', running ? 'running' : 'done')],
				}
			throw { code: 'unsupported', message: command }
		})
		await mount(createElement(ListProbe, { workId: 'w1', onState: () => {} }))
		await bridge.flush()
		const baseline = callsOf(bridge, 'agentTrace.workflows')
		expect(baseline).toBe(1)

		// 进行中：4 秒兜底轮询逐个 tick 重取。
		await act(async () => {
			await vi.advanceTimersByTimeAsync(4_000)
		})
		await bridge.flush()
		expect(callsOf(bridge, 'agentTrace.workflows')).toBe(baseline + 1)
		await act(async () => {
			await vi.advanceTimersByTimeAsync(4_000)
		})
		await bridge.flush()
		expect(callsOf(bridge, 'agentTrace.workflows')).toBe(baseline + 2)

		// 落定：事件推送的刷新把 running 翻成 done，兜底轮询立即停——
		// 再推进多少个 4 秒窗口都不再发出请求。
		running = false
		bridge.emit('event', {
			scope: 'work',
			scopeId: 'w1',
			event: { type: 'production.snapshot', payload: {} },
		})
		await act(async () => {
			await vi.advanceTimersByTimeAsync(400)
		})
		await bridge.flush()
		const settled = callsOf(bridge, 'agentTrace.workflows')
		expect(settled).toBeGreaterThan(baseline + 2)
		await act(async () => {
			await vi.advanceTimersByTimeAsync(16_000)
		})
		await bridge.flush()
		expect(callsOf(bridge, 'agentTrace.workflows')).toBe(settled)
	})

	it('never starts polling when nothing is running', async () => {
		vi.useFakeTimers()
		bridge.respond(async (command) => {
			if (command === 'agentTrace.workflows')
				return { workflows: [workflowSummary('wf1', 'done')] }
			throw { code: 'unsupported', message: command }
		})
		await mount(createElement(ListProbe, { workId: 'w1', onState: () => {} }))
		await bridge.flush()
		const baseline = callsOf(bridge, 'agentTrace.workflows')
		await act(async () => {
			await vi.advanceTimersByTimeAsync(20_000)
		})
		await bridge.flush()
		expect(callsOf(bridge, 'agentTrace.workflows')).toBe(baseline)
	})

	it('refreshes the list via work events without any interval tick', async () => {
		vi.useFakeTimers()
		bridge.respond(async (command) => {
			if (command === 'agentTrace.workflows')
				return { workflows: [workflowSummary('wf1', 'done')] }
			throw { code: 'unsupported', message: command }
		})
		await mount(createElement(ListProbe, { workId: 'w1', onState: () => {} }))
		await bridge.flush()
		const baseline = callsOf(bridge, 'agentTrace.workflows')

		// 制作快照事件经 300ms 尾沿合并后重取——没有轮询也新鲜。
		bridge.emit('event', {
			scope: 'work',
			scopeId: 'w1',
			event: { type: 'production.snapshot', payload: {} },
		})
		bridge.emit('event', {
			scope: 'work',
			scopeId: 'w1',
			event: { type: 'production.chapterRecord', payload: {} },
		})
		await act(async () => {
			await vi.advanceTimersByTimeAsync(400)
		})
		await bridge.flush()
		expect(callsOf(bridge, 'agentTrace.workflows')).toBe(baseline + 1)

		// agent 工作流的 chat.job 事件同样驱动刷新。
		bridge.emit('event', {
			scope: 'work',
			scopeId: 'w1',
			event: { type: 'chat.job', payload: {} },
		})
		await act(async () => {
			await vi.advanceTimersByTimeAsync(400)
		})
		await bridge.flush()
		expect(callsOf(bridge, 'agentTrace.workflows')).toBe(baseline + 2)

		// 其他工程的事件不触发本列表刷新。
		bridge.emit('event', {
			scope: 'work',
			scopeId: 'other-work',
			event: { type: 'production.snapshot', payload: {} },
		})
		await act(async () => {
			await vi.advanceTimersByTimeAsync(400)
		})
		await bridge.flush()
		expect(callsOf(bridge, 'agentTrace.workflows')).toBe(baseline + 2)
	})

	function DetailProbe({
		workId,
		workflowKey,
	}: {
		workId: string
		workflowKey: string
	}) {
		useWorkflowDetail(workId, workflowKey)
		return null
	}

	it('drives the workflow detail refresh from events instead of its own poll', async () => {
		vi.useFakeTimers()
		bridge.respond(async (command) => {
			if (command === 'agentTrace.workflow')
				return {
					found: true as const,
					summary: workflowSummary('wf1', 'running'),
					steps: [],
				}
			throw { code: 'unsupported', message: command }
		})
		await mount(
			createElement(DetailProbe, { workId: 'w1', workflowKey: 'wf1' }),
		)
		await bridge.flush()
		const baseline = callsOf(bridge, 'agentTrace.workflow')
		expect(baseline).toBe(1)

		// 详情自身不再挂 4 秒 interval（兜底轮询收敛在 RunsPage 一处）。
		await act(async () => {
			await vi.advanceTimersByTimeAsync(12_000)
		})
		await bridge.flush()
		expect(callsOf(bridge, 'agentTrace.workflow')).toBe(baseline)

		// 事件到达即重取。
		bridge.emit('event', {
			scope: 'work',
			scopeId: 'w1',
			event: { type: 'production.snapshot', payload: {} },
		})
		await act(async () => {
			await vi.advanceTimersByTimeAsync(400)
		})
		await bridge.flush()
		expect(callsOf(bridge, 'agentTrace.workflow')).toBe(baseline + 1)
	})

	it('useRunsFallbackPoll stops refreshing immediately when running flips false', async () => {
		vi.useFakeTimers()
		let ticks = 0
		function PollProbe({ running }: { running: boolean }) {
			useRunsFallbackPoll(running, () => {
				ticks += 1
			})
			return null
		}
		const host = document.createElement('div')
		document.body.appendChild(host)
		const root: Root = createRoot(host)
		await act(async () => {
			root.render(createElement(PollProbe, { running: true }))
		})
		await act(async () => {
			await vi.advanceTimersByTimeAsync(4_000)
		})
		expect(ticks).toBe(1)

		// running 翻 false 的重渲染之后，计时器已清除：不再有任何 tick。
		await act(async () => {
			root.render(createElement(PollProbe, { running: false }))
		})
		await act(async () => {
			await vi.advanceTimersByTimeAsync(16_000)
		})
		expect(ticks).toBe(1)
		await act(async () => {
			root.unmount()
		})
		host.remove()
	})
})
