import type { CommandOutput } from '@novelive/creator/contract'
import type { Root } from 'react-dom/client'
import { describe, expect, it } from 'vitest'
// 注入最小 DOM（见 fixtures/mini-dom.ts）；必须在任何 React 求值之前。
import '../fixtures/mini-dom'
import type {
	ChatJob,
	Message,
	Snapshot,
} from '../../packages/ui/src/panels/agent/session'
import {
	branchPath,
	mergeMessage,
} from '../../packages/ui/src/panels/agent/session'

/*
 * 流式引用恒等（task 04）：mergeMessage 的合并只允许活跃消息拿新引用，
 * 已落定行与数组前半段保持原引用；React.memo 化的行内核据此在每一块
 * token 到达时跳过重渲。渲染侧的探针是图片部件的 src 求值——MessageParts
 * 每次真正渲染都会重调 window.novelive.resourceUrl，memo 跳过的行不重调：
 * 十块流式增量过去，落定行的解析次数不变，活跃行逐块递增。
 */

// DOM 全局就绪之后再加载 React：静态 import 会在 DOM 注入之前求值
// react-dom（canUseDOM 在模块加载时固定），因此这里用 top-level await 动态加载。
const { act, createElement, useMemo, useRef } = await import('react')
const { createRoot } = await import('react-dom/client')
const { MessageBubble } = await import(
	'../../packages/ui/src/panels/agent/MessageView'
)
const { MemoryRouter } = await import('react-router-dom')

function message(
	id: string,
	parentId: string | null,
	role: 'user' | 'assistant',
	text = id,
): Message {
	return {
		kind: 'message',
		id,
		parentId,
		role,
		parts: [{ type: 'text', text }],
		at: '2026-12-05T00:00:00.000Z',
	} as Message
}

function snapshot(
	entries: Snapshot['entries'],
	headId: string | null,
	status: Snapshot['status'] = 'idle',
): Snapshot {
	return {
		session: {
			workId: 'w',
			sessionId: 's',
			title: 't',
			updatedAt: '',
		},
		entries,
		headId,
		headIds: entries.map((entry) => entry.id),
		status,
	} as unknown as Snapshot
}

function chunkEvent(
	entry: Message,
	headId: string,
	status: 'streaming' | 'done' = 'streaming',
) {
	return {
		workId: 'w',
		sessionId: 's',
		headId,
		message: entry,
		status,
	} as Parameters<typeof mergeMessage>[1]
}

describe('mergeMessage reference identity', () => {
	it('keeps settled entries identical across a streaming chunk sequence', () => {
		const user = message('u1', null, 'user')
		const base = snapshot([user], 'u1')
		// 首个流式事件：助手行进数组，用户行原引用保留。
		const first = mergeMessage(
			base,
			chunkEvent(message('a1', 'u1', 'assistant', '你'), 'a1'),
		)
		expect(first.entries[0]).toBe(user)
		// 连续十块增量（每块内容确实增长）：用户行引用不变，数组前半段逐项共享。
		let previous = first
		for (let index = 0; index < 10; index++) {
			const text = `你好世界，这是一段逐渐变长的回复 ${index}`
			const next = mergeMessage(
				previous,
				chunkEvent(message('a1', 'u1', 'assistant', text), 'a1'),
			)
			expect(next.entries[0]).toBe(user)
			// 活跃消息是末端：前半段数组逐项原引用。
			for (const [entryIndex, entry] of next.entries.slice(0, -1).entries())
				expect(entry).toBe(previous.entries[entryIndex])
			// 活跃消息本身每块都是新引用（内容确实变了）。
			expect(next.entries.at(-1)).not.toBe(previous.entries.at(-1))
			previous = next
		}
		// 更长分支链：早期回合的行（用户与助手）同样原引用直通。
		const user2 = message('u2', 'a1', 'user')
		const assistant2 = message('a2', 'u2', 'assistant', '第二回合')
		const withSecondTurn = snapshot(
			[...previous.entries, user2, assistant2],
			'a2',
		)
		const streamingThird = mergeMessage(
			{ ...withSecondTurn, status: 'streaming' },
			chunkEvent(message('a3', 'u2', 'assistant', '第三'), 'a3'),
		)
		expect(streamingThird.entries[0]).toBe(user)
		expect(streamingThird.entries[2]).toBe(user2)
		expect(streamingThird.entries[3]).toBe(assistant2)
	})

	it('keeps byte-identical repeated user rows on the original reference', () => {
		const user = message('u1', null, 'user')
		const assistant = message('a1', 'u1', 'assistant', '稳定内容')
		const base = snapshot([user, assistant], 'a1', 'idle')
		// 后台注入回合的用户行随每个事件重复携带（字节相同的新对象）：
		// 状态位翻转（idle → streaming）只影响活跃行，用户行保留原引用。
		const repeated = mergeMessage(base, {
			...chunkEvent(
				message('a2', 'u1', 'assistant', '汇报中'),
				'a2',
				'streaming',
			),
			user: message('u1', null, 'user'),
		})
		expect(repeated.entries[0]).toBe(user)
		// 内容逐字节相同的助手行重复到达且状态位不变：行引用原样保留。
		const streamingBase = snapshot(
			[user, assistant, message('a2', 'u1', 'assistant', '汇报中')],
			'a2',
			'streaming',
		)
		const merged = mergeMessage(
			streamingBase,
			chunkEvent(message('a2', 'u1', 'assistant', '汇报中'), 'a2'),
		)
		expect(merged.entries[2]).toBe(streamingBase.entries[2])
	})

	it('replaces only the affected entry when an earlier row is updated', () => {
		const user = message('u1', null, 'user')
		const assistant = message('a1', 'u1', 'assistant', '旧')
		const user2 = message('u2', 'a1', 'user')
		const base = snapshot([user, assistant, user2], 'u2')
		// 中间行被重写（流式重放补齐）：只有该行拿新引用。
		const merged = mergeMessage(
			base,
			chunkEvent(message('a1', 'u1', 'assistant', '新'), 'u2'),
		)
		expect(merged.entries[0]).toBe(user)
		expect(merged.entries[1]).not.toBe(assistant)
		expect(merged.entries[2]).toBe(user2)
	})
})

/* ---- 渲染侧：memo 化的行内核在流式增量下不重渲落定行 ---- */

const actionsStub = {
	chapterTitles: {},
	entryNames: {},
	resolve: () => Promise.reject(new Error('not used')),
}

/** window.novelive 的最小替身：图片部件的 resourceUrl 直出占位串。 */
;(window as unknown as { novelive: unknown }).novelive = {
	resourceUrl: (path: string) => `novelive://${path}`,
	call: () => ({ promise: new Promise(() => {}), cancel() {} }),
	on: () => () => {},
}

describe('settled rows do not re-render during streaming', () => {
	it('only the active streaming message re-renders per chunk', async () => {
		// 诚实的渲染探针：图片部件的 src 在 MessageParts 每次真正渲染时都会
		// 重新调用 window.novelive.resourceUrl（JSX 内联求值，无任何缓存）。
		// memo 跳过的行不会再调用它；若有人拆掉 memo，每块 token 都会让
		// 落定行重算一遍——计数立刻露馅。
		const resourceCalls = new Map<string, number>()
		const novelive = (
			window as unknown as { novelive: { resourceUrl(p: string): string } }
		).novelive
		novelive.resourceUrl = (path: string) => {
			resourceCalls.set(path, (resourceCalls.get(path) ?? 0) + 1)
			return `novelive://${path}`
		}

		const imagePart = (id: string) => ({
			type: 'image' as const,
			attachment: {
				id: `att-${id}`,
				name: `${id}.png`,
				mimeType: 'image/png' as const,
				cachePath: `cache/${id}.png`,
			},
		})
		const row = (
			id: string,
			parentId: string | null,
			role: 'user' | 'assistant',
			text: string,
		): Message =>
			({
				kind: 'message',
				id,
				parentId,
				role,
				parts: [{ type: 'text', text }, imagePart(id)],
				at: '2026-12-05T00:00:00.000Z',
			}) as Message

		function RowHarness({ snapshot: snap }: { snapshot: Snapshot }) {
			// 与 AgentPanel 同款的稳定 action 面：引用逐渲染不变。
			const stableActions = useMemo(() => actionsStub, [])
			const onPreview = useMemo(() => () => {}, [])
			const path = branchPath(snap.entries, snap.headId)
			const last = path.at(-1)
			return createElement(
				MemoryRouter,
				null,
				...path.flatMap((entry) => {
					if (entry.kind !== 'message') return []
					return [
						createElement(MessageBubble, {
							key: entry.id,
							entry,
							activity:
								snap.status === 'streaming' && entry.id === last?.id
									? ('streaming' as const)
									: ('idle' as const),
							actions: stableActions,
							onPreview,
						}),
					]
				}),
			)
		}

		// 初始：一轮已完成对话 + 第二条用户消息，助手行即将开始流式。
		const user1 = row('u1', null, 'user', '第一句')
		const assistant1 = row('a1', 'u1', 'assistant', '第一回合完整回复')
		const user2 = row('u2', 'a1', 'user', '第二句')
		let snap = snapshot([user1, assistant1, user2], 'u2', 'idle')

		const host = document.createElement('div')
		document.body.appendChild(host)
		const root: Root = createRoot(host)
		await act(async () => {
			root.render(createElement(RowHarness, { snapshot: snap }))
		})
		// 挂载即每行各渲染一次：三行的图片各解析一次。
		expect(resourceCalls.get('cache/u1.png')).toBe(1)
		expect(resourceCalls.get('cache/a1.png')).toBe(1)
		expect(resourceCalls.get('cache/u2.png')).toBe(1)

		// 首块：助手行（带图片部件）进分支，快照转 streaming。
		const streamRow = (text: string): Message =>
			({
				kind: 'message',
				id: 'a2',
				parentId: 'u2',
				role: 'assistant',
				parts: [{ type: 'text', text }, imagePart('a2')],
				at: '2026-12-05T00:00:00.000Z',
			}) as Message
		snap = mergeMessage(snap, chunkEvent(streamRow('你'), 'a2'))
		await act(async () => {
			root.render(createElement(RowHarness, { snapshot: snap }))
		})
		const settledAfterFirst = {
			u1: resourceCalls.get('cache/u1.png'),
			a1: resourceCalls.get('cache/a1.png'),
			u2: resourceCalls.get('cache/u2.png'),
		}
		expect(resourceCalls.get('cache/a2.png')).toBe(1)

		// 十块流式增量（每块内容确实增长）逐块驱动。
		for (let index = 0; index < 10; index++) {
			snap = mergeMessage(
				snap,
				chunkEvent(
					streamRow(`你好世界，这是一段逐渐变长的回复 ${index}`),
					'a2',
				),
			)
			await act(async () => {
				root.render(createElement(RowHarness, { snapshot: snap }))
			})
		}

		// 落定行自始至终没有重渲：它们的图片解析次数保持在首轮之后。
		expect(resourceCalls.get('cache/u1.png')).toBe(settledAfterFirst.u1)
		expect(resourceCalls.get('cache/a1.png')).toBe(settledAfterFirst.a1)
		expect(resourceCalls.get('cache/u2.png')).toBe(settledAfterFirst.u2)
		// 活跃行逐块重渲：首块 + 十块增量，每次都重算图片 src。
		expect(resourceCalls.get('cache/a2.png') ?? 0).toBeGreaterThanOrEqual(11)

		await act(async () => {
			root.unmount()
		})
		host.remove()
	})
})

/* ---- 制作快照风暴：落定行不重渲，依赖章节进度的 redoChapter 卡按行精准重渲 ----
 * 与 AgentPanel 同款接线：productionChapter 经 ref 镜像读取（actions 引用
 * 在所有快照间稳定），快照经 reconcileDeep 结构相等合并（未变章节行引用
 * 不变），逐行用 productionTickOf 现算版本号——只有依赖那一章的行在进度
 * 推进时重渲。探针照旧是图片部件的 src 求值次数。 */

// 动态 import 与文件头同一原因：mini-dom 必须先于任何 React 求值注入全局。
const { productionTickOf } = await import(
	'../../packages/ui/src/panels/agent/proposal-types'
)
const { reconcileDeep } = await import(
	'../../packages/ui/src/pages/work/WorkProduction'
)

type Production = CommandOutput<'production.get'>

function productionSnapshot(step: string, otherStep: string): Production {
	// 后端每次重新序列化整棵对象树：测试同样每次全新构造，引用复用只能
	// 来自 reconcileDeep 合并，不能来自拼数据时的手滑。
	return {
		workId: 'w',
		phase: 'producing',
		status: 'producing',
		chapters: [
			{ chapterId: 'c1', status: 'producing', step, priority: false },
			{
				chapterId: 'c2',
				status: 'producing',
				step: otherStep,
				priority: false,
			},
		],
		visual: null,
		spend: { inputTokens: 0, outputTokens: 0, images: 0, referenceCostUsd: 0 },
	} as unknown as Production
}

describe('production snapshot storms do not re-render settled rows', () => {
	it('only the redoChapter row depending on a changed chapter re-renders', async () => {
		const resourceCalls = new Map<string, number>()
		const novelive = (
			window as unknown as { novelive: { resourceUrl(p: string): string } }
		).novelive
		novelive.resourceUrl = (path: string) => {
			resourceCalls.set(path, (resourceCalls.get(path) ?? 0) + 1)
			return `novelive://${path}`
		}

		const imagePart = (id: string) => ({
			type: 'image' as const,
			attachment: {
				id: `att-${id}`,
				name: `${id}.png`,
				mimeType: 'image/png' as const,
				cachePath: `cache/${id}.png`,
			},
		})
		const redoProposal = {
			workId: 'w',
			id: 'p1',
			sessionId: 's',
			prompt: '重做第一章',
			chapterIds: ['c1'],
			payload: { kind: 'redoChapter', chapterId: 'c1', expectedRevision: 1 },
			status: 'approved',
		}
		const jobPending: ChatJob = {
			proposalId: 'p1',
			sessionId: 's',
			jobId: 'j1',
			startedAt: '2026-12-05T00:00:00.000Z',
			status: 'pending',
		}
		const row = (
			id: string,
			parentId: string | null,
			role: 'user' | 'assistant',
			text: string,
			extraParts: object[] = [],
		): Message =>
			({
				kind: 'message',
				id,
				parentId,
				role,
				parts: [{ type: 'text', text }, imagePart(id), ...extraParts],
				at: '2026-12-05T00:00:00.000Z',
			}) as Message

		function ProductionHarness({
			snapshot: snap,
			production,
		}: {
			snapshot: Snapshot
			production: Production
		}) {
			// 与 AgentPanel 同款的接线：查找经 ref 镜像读最新快照，
			// actions 引用在所有快照间稳定；tick 逐行现算。
			const productionRef = useRef(production)
			productionRef.current = production
			const stableActions = useMemo(
				() => ({
					chapterTitles: {},
					entryNames: {},
					jobs: { p1: jobPending },
					productionChapter: (chapterId: string) =>
						productionRef.current?.chapters.find(
							(chapter) => chapter.chapterId === chapterId,
						),
					resolve: () => Promise.reject(new Error('not used')),
				}),
				[],
			)
			const onPreview = useMemo(() => () => {}, [])
			const path = branchPath(snap.entries, snap.headId)
			const last = path.at(-1)
			return createElement(
				MemoryRouter,
				null,
				...path.flatMap((entry) => {
					if (entry.kind !== 'message') return []
					return [
						createElement(MessageBubble, {
							key: entry.id,
							entry,
							activity:
								snap.status === 'streaming' && entry.id === last?.id
									? ('streaming' as const)
									: ('idle' as const),
							actions: stableActions,
							productionTick: productionTickOf(
								entry.parts,
								stableActions.jobs,
								production,
							),
							onPreview,
						}),
					]
				}),
			)
		}

		const proposalPart = { type: 'proposal', proposal: redoProposal }
		const user1 = row('u1', null, 'user', '第一句')
		const assistant1 = row('a1', 'u1', 'assistant', '好的，重做这一章', [
			proposalPart,
		])
		const user2 = row('u2', 'a1', 'user', '另一个问题')
		const snap = snapshot([user1, assistant1, user2], 'u2', 'idle')

		const host = document.createElement('div')
		document.body.appendChild(host)
		const root: Root = createRoot(host)
		let production = productionSnapshot('write', 'write')
		await act(async () => {
			root.render(
				createElement(ProductionHarness, { snapshot: snap, production }),
			)
		})
		expect(resourceCalls.get('cache/u1.png')).toBe(1)
		expect(resourceCalls.get('cache/a1.png')).toBe(1)
		expect(resourceCalls.get('cache/u2.png')).toBe(1)
		expect(host.textContent).toContain('写剧本')

		// 快照风暴一：c1 的进度推进（write → review），c2 行逐字段相同。
		// reconcileDeep 后 c2 行引用不变，c1 行是新对象——redoChapter 行
		// 重渲并读到新步骤，其余落定行一个也不多渲。
		production = reconcileDeep(
			production,
			productionSnapshot('review', 'write'),
		)
		await act(async () => {
			root.render(
				createElement(ProductionHarness, { snapshot: snap, production }),
			)
		})
		expect(host.textContent).toContain('审稿')
		expect(resourceCalls.get('cache/a1.png')).toBe(2)
		expect(resourceCalls.get('cache/u1.png')).toBe(1)
		expect(resourceCalls.get('cache/u2.png')).toBe(1)

		// 快照风暴二：只有无关章节 c2 推进。c1 行 reconcile 后引用不变、
		// 版本号不动——redoChapter 行也按兵不动（不因别的章节白重渲）。
		production = reconcileDeep(production, productionSnapshot('review', 'draw'))
		await act(async () => {
			root.render(
				createElement(ProductionHarness, { snapshot: snap, production }),
			)
		})
		expect(resourceCalls.get('cache/a1.png')).toBe(2)
		expect(resourceCalls.get('cache/u1.png')).toBe(1)
		expect(resourceCalls.get('cache/u2.png')).toBe(1)

		// 快照风暴三：逐字节相同的快照——reconcileDeep 根引用直通，
		// 但即便父级因别的原因重渲，所有行的 props 逐项不变。
		production = reconcileDeep(production, productionSnapshot('review', 'draw'))
		await act(async () => {
			root.render(
				createElement(ProductionHarness, { snapshot: snap, production }),
			)
		})
		expect(resourceCalls.get('cache/a1.png')).toBe(2)
		expect(resourceCalls.get('cache/u1.png')).toBe(1)
		expect(resourceCalls.get('cache/u2.png')).toBe(1)

		await act(async () => {
			root.unmount()
		})
		host.remove()
	})
})
