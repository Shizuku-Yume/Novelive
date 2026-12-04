import type { ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
// 注入最小 DOM（见 fixtures/mini-dom.ts）；必须在任何 React 求值之前。
import '../fixtures/mini-dom'

const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { ChapterRecords } = await import(
	'../../packages/ui/src/pages/production/ChapterRecords'
)

/**
 * IPC-09 drawer merge coverage: the chapter records drawer must show
 * journal-persisted records (which survive a creator restart) merged with the
 * live event stream — no duplicates for the same run, correct ordering, and
 * live updates landing while the drawer is open.
 */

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
	delete (window as unknown as { novelive?: unknown }).novelive
})

const workId = '1b4833c0-f854-4ca4-aec8-eea2752f030a'
const chapterId = 'ch1'

type JournalRecord = {
	step: 'write' | 'review' | 'stage'
	status: 'running' | 'done' | 'failed' | 'cancelled'
	detail?: string
	runId: string
	seq: number
	at: string
}

type RecordEventPayload = {
	workId: string
	chapterId: string
	step: 'write' | 'review' | 'stage' | 'draw'
	status: 'running' | 'done' | 'failed' | 'cancelled'
	errorKind?: string
	detail?: string
	/** 步骤级运行身份（IPC-09）：写/审稿/演出事件带，draw 缺省。 */
	runId?: string
}

function installNovelive({
	journal,
	buffered = [],
	gap = false,
}: {
	journal: JournalRecord[]
	buffered?: { seq: number; at: string; payload: RecordEventPayload }[]
	gap?: boolean
}) {
	const listeners = new Set<(envelope: unknown) => void>()
	const calls: string[] = []
	const novelive = {
		call(command: string) {
			calls.push(command)
			if (command === 'agentTrace.chapterRecords')
				return { promise: Promise.resolve({ records: journal }), cancel() {} }
			if (command === 'events.list') {
				const events = buffered.map(({ seq, at, payload }) => ({
					seq,
					scope: 'work',
					scopeId: workId,
					at,
					event: { type: 'production.chapterRecord', payload },
				}))
				return {
					promise: Promise.resolve({ events, gap, snapshot: null }),
					cancel() {},
				}
			}
			return {
				promise: Promise.reject(new Error('unexpected command')),
				cancel() {},
			}
		},
		on(channel: string, listener: (envelope: unknown) => void) {
			if (channel === 'event') listeners.add(listener)
			return () => listeners.delete(listener)
		},
	}
	;(window as unknown as { novelive: unknown }).novelive = novelive
	return {
		calls,
		emit(seq: number, payload: RecordEventPayload, at?: number) {
			const envelope = {
				seq,
				scope: 'work',
				scopeId: workId,
				// 真实事件信封：seq 是宿主级小计数器（每次发射 ++），at 是步骤
				// 落定/开始的诚实毫秒——两条轴绝不混用（IPC-09 修复前的 bug
				// 就是把 epoch 毫秒的 journal seq 和小计数器的事件 seq 当同轴）。
				at: new Date(at ?? seq).toISOString(),
				event: { type: 'production.chapterRecord', payload },
			}
			for (const listener of listeners) listener(envelope)
		},
	}
}

function chapter(status: string) {
	return {
		chapterId,
		status,
	} as never
}

function drawerRoot(): HTMLElement {
	// Drawer portals onto document.body.
	const dialog = document.body.querySelector('[role="dialog"]')
	if (!dialog) throw new Error('drawer dialog not rendered')
	return dialog as HTMLElement
}

async function mountDrawer() {
	const view = await mount(
		createElement(ChapterRecords, {
			workId,
			chapter: chapter('published'),
			title: '第一章',
			open: true,
			onClose: () => {},
		}),
	)
	// Flush both command promises (journal + events.list) and the state updates.
	await act(async () => {})
	return view
}

function recordTexts(root: HTMLElement): string[] {
	return [...root.querySelectorAll('li')]
		.map((item) => item.textContent ?? '')
		.filter((text) => text.includes('·'))
}

describe('ChapterRecords drawer journal merge (IPC-09)', () => {
	it('renders journal-persisted records even when the event buffer is empty (post-restart shape)', async () => {
		installNovelive({
			journal: [
				{
					step: 'write',
					status: 'failed',
					detail: '审稿校验耗尽',
					runId: 'step-write-1',
					seq: 1_764_800_000_000,
					at: new Date(1_764_800_090_000).toISOString(),
				},
				{
					step: 'write',
					status: 'done',
					runId: 'step-write-2',
					seq: 1_764_800_100_000,
					at: new Date(1_764_800_190_000).toISOString(),
				},
				{
					step: 'review',
					status: 'done',
					runId: 'step-review-1',
					seq: 1_764_800_200_000,
					at: new Date(1_764_800_260_000).toISOString(),
				},
			],
		})
		await mountDrawer()
		const root = drawerRoot()
		const texts = recordTexts(root)
		expect(texts.some((text) => text.includes('写剧本 · 失败'))).toBe(true)
		expect(texts.some((text) => text.includes('写剧本 · 完成'))).toBe(true)
		expect(texts.some((text) => text.includes('审稿 · 完成'))).toBe(true)
		// The failed journal record carries its human-readable reason into the
		// collapsible detail (the journal stores no errorKind — the raw reason
		// must still be reachable behind 详细信息).
		expect(root.textContent).toContain('审稿校验耗尽')
	})

	it('merges event-buffer records with journal records without duplicating the same run', async () => {
		// 真实坐标系（IPC-09）：journal seq 是 epoch 毫秒（1.7 万亿级），
		// 事件信封 seq 是宿主级小计数器（个位数起）——两轴永不重合；同一次
		// 写步骤尝试的身份由共享 runId 承担（journal workflow_id =
		// run_step.step_id = 事件 runId）。
		installNovelive({
			journal: [
				{
					step: 'write',
					status: 'done',
					runId: 'step-write-1',
					seq: 1_764_800_000_000,
					at: new Date(1_764_800_120_000).toISOString(),
				},
			],
			buffered: [
				{
					seq: 4,
					at: new Date(1_764_800_120_000).toISOString(),
					payload: {
						workId,
						chapterId,
						step: 'write',
						status: 'done',
						runId: 'step-write-1',
					},
				},
				{
					seq: 5,
					at: new Date(1_764_800_300_000).toISOString(),
					payload: {
						workId,
						chapterId,
						step: 'draw',
						status: 'failed',
						errorKind: 'network',
						detail: '[network] Model connection interrupted',
					},
				},
			],
		})
		await mountDrawer()
		const root = drawerRoot()
		const texts = recordTexts(root)
		// The dedupe contract: exactly one write card even though both sources
		// report the run — keyed by the shared runId, not the incomparable seqs.
		expect(texts.filter((text) => text.includes('写剧本'))).toHaveLength(1)
		// The draw record exists only in the event stream (journal has no
		// chapter attribution for image runs) and must still render, with its
		// humanized errorKind copy rather than the raw English detail.
		expect(texts.some((text) => text.includes('出图'))).toBe(true)
		expect(root.textContent).toContain('无法连接模型服务，请检查网络后重试。')
		expect(root.textContent).not.toContain('写剧本 · 完成写剧本 · 完成')
	})

	it('applies live events to the open drawer and keeps chronological ordering', async () => {
		const fixture = installNovelive({
			journal: [
				{
					step: 'write',
					status: 'done',
					runId: 'step-write-1',
					seq: 1_764_800_000_000,
					at: new Date(1_764_800_120_000).toISOString(),
				},
			],
		})
		await mountDrawer()
		const root = drawerRoot()
		expect(recordTexts(root)).toHaveLength(1)
		// A retry starts live: a new write run record arrives while the drawer
		// is open and must append after the older one — chronology comes from
		// the honest `at` axis, not the incomparable seq axes.
		await act(async () => {
			fixture.emit(
				7,
				{
					workId,
					chapterId,
					step: 'write',
					status: 'running',
					runId: 'step-write-2',
				},
				1_764_800_400_000,
			)
		})
		const texts = recordTexts(root)
		expect(texts).toHaveLength(2)
		const done = texts.findIndex((text) => text.includes('写剧本 · 完成'))
		const running = texts.findIndex((text) => text.includes('写剧本 · 进行中'))
		expect(done).toBeGreaterThanOrEqual(0)
		expect(running).toBeGreaterThan(done)
	})

	it('a live event for the same run upgrades the journal record instead of duplicating it', async () => {
		// Journal says the write step attempt finished; the drawer is open when
		// the same attempt's live record event arrives (same runId, small
		// counter seq — the axes never coincide).
		const fixture = installNovelive({
			journal: [
				{
					step: 'write',
					status: 'failed',
					detail: '审稿校验耗尽',
					runId: 'step-write-1',
					seq: 1_764_800_000_000,
					at: new Date(1_764_800_120_000).toISOString(),
				},
			],
		})
		await mountDrawer()
		const root = drawerRoot()
		await act(async () => {
			fixture.emit(
				9,
				{
					workId,
					chapterId,
					step: 'write',
					status: 'failed',
					errorKind: 'network',
					detail: '[network] Model connection interrupted',
					runId: 'step-write-1',
				},
				1_764_800_120_000,
			)
		})
		const texts = recordTexts(root)
		// Same runId identity: one card, not two — and the event's typed
		// errorKind wins the headline while the journal reason survives in detail.
		expect(texts.filter((text) => text.includes('写剧本'))).toHaveLength(1)
		expect(texts[0]).toContain('无法连接模型服务，请检查网络后重试。')
		expect(root.textContent).toContain('[network] Model connection interrupted')
	})

	it('orders interleaved journal and event records by real chronology, not by source or seq axis', async () => {
		// 两次写尝试分跨两个来源：第一次只在 journal（重启前跑的，缓冲已
		// 蒸发），第二次只在事件缓冲（重启后跑的，journal 行由下一次
		// agentTrace 读取才补齐——抽屉打开时还没落 journal）。时间轴上
		// 第二次更晚，必须排后；修复前 epoch 毫秒 seq 与小计数器 seq 混轴
		// 排序，先后会颠倒。
		installNovelive({
			journal: [
				{
					step: 'write',
					status: 'cancelled',
					runId: 'step-write-1',
					seq: 1_764_800_000_000,
					at: new Date(1_764_800_060_000).toISOString(),
				},
			],
			buffered: [
				{
					seq: 3,
					at: new Date(1_764_800_500_000).toISOString(),
					payload: {
						workId,
						chapterId,
						step: 'write',
						status: 'done',
						runId: 'step-write-2',
					},
				},
			],
		})
		await mountDrawer()
		const root = drawerRoot()
		const texts = recordTexts(root).filter((text) => text.includes('写剧本'))
		expect(texts).toHaveLength(2)
		expect(texts[0]).toContain('已取消')
		expect(texts[1]).toContain('完成')
	})

	it('shows the empty state when neither journal nor events have records', async () => {
		installNovelive({ journal: [] })
		await mountDrawer()
		const root = drawerRoot()
		expect(root.textContent).toContain('尚未开始制作')
	})

	it('queries both the journal and the event buffer for the chapter', async () => {
		const fixture = installNovelive({ journal: [] })
		await mountDrawer()
		expect(fixture.calls).toContain('agentTrace.chapterRecords')
		expect(fixture.calls).toContain('events.list')
	})
})
