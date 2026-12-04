import { describe, expect, it } from 'vitest'
import type { Snapshot } from '../../packages/ui/src/panels/agent/session'
import {
	attachmentCountCap,
	attachmentError,
	attachmentSizeCap,
	base64Encode,
	branchPath,
	headWithin,
	mergeMessage,
	siblingsOf,
} from '../../packages/ui/src/panels/agent/session'

/*
 * AG-5/AG-6 纯函数覆盖：附件上限的分块 base64 与大小拒绝；
 * 乐观回显在助手事件到达时按 parentId 换键，分支链保持连续。
 */

function message(
	id: string,
	parentId: string | null,
	role: 'user' | 'assistant',
) {
	return {
		kind: 'message' as const,
		id,
		parentId,
		role,
		parts: [{ type: 'text' as const, text: id }],
		at: new Date().toISOString(),
	}
}

function snapshot(
	entries: Snapshot['entries'],
	headId: string | null,
): Snapshot {
	return {
		session: {
			workId: 'w',
			sessionId: 's',
			title: 't',
			createdAt: '',
			updatedAt: '',
		},
		entries,
		headId,
		headIds: entries.map((entry) => entry.id),
	} as unknown as Snapshot
}

describe('agent attachments', () => {
	it('encodes large binary attachments in chunks without stack overflow', () => {
		// 21MB 全 0xff 字节：String.fromCharCode(...bytes) 直开会栈溢出，
		// 分块实现必须编码出与等长 base64 相同的结果。
		const bytes = new Uint8Array(2 * 1024 * 1024 + 7).fill(255)
		const encoded = base64Encode(bytes)
		expect(encoded.length % 4).toBe(0)
		// 头尾字节校验（255,255,255 → ////）。
		expect(encoded.startsWith('////')).toBe(true)
		// 与节点原生编码一致性（正确性锚点）。
		expect(encoded).toBe(Buffer.from(bytes).toString('base64'))
	})

	it('produces a localized error for oversized attachments', () => {
		expect(attachmentSizeCap).toBe(20 * 1024 * 1024)
		expect(attachmentCountCap).toBe(4)
		const error = attachmentError('图片太大')
		expect(error.message).toBe('图片太大')
		expect((error as { localized?: boolean }).localized).toBe(true)
	})
})

describe('optimistic send reconcile', () => {
	it('rekeys the optimistic user entry to the real id carried by the assistant event', () => {
		const base = snapshot(
			[message('root', null, 'user'), message('optimistic-1', 'root', 'user')],
			'optimistic-1',
		)
		const assistant = {
			...message('a1', 'real-user-id', 'assistant'),
			parts: [{ type: 'text' as const, text: 'reply' }],
		}
		const merged = mergeMessage(base, {
			headId: 'a1',
			message: assistant as never,
			status: 'streaming',
		} as never)
		// 占位消息换键成真实用户 id，不再是 optimistic-。
		expect(merged.entries.some((entry) => entry.id === 'optimistic-1')).toBe(
			false,
		)
		expect(merged.entries.some((entry) => entry.id === 'real-user-id')).toBe(
			true,
		)
		// 分支链连续：root → real-user-id → a1 一路走到头。
		const chain = branchPath(merged.entries, merged.headId)
		expect(chain.map((entry) => entry.id)).toEqual([
			'root',
			'real-user-id',
			'a1',
		])
	})

	it('leaves entries untouched when the real user message already arrived', () => {
		const base = snapshot(
			[
				message('root', null, 'user'),
				message('real-user-id', 'root', 'user'),
				message('optimistic-1', 'root', 'user'),
			],
			'real-user-id',
		)
		const assistant = {
			...message('a1', 'real-user-id', 'assistant'),
			parts: [{ type: 'text' as const, text: 'reply' }],
		}
		const merged = mergeMessage(base, {
			headId: 'a1',
			message: assistant as never,
			status: 'streaming',
		} as never)
		// 真实行已在：不换键（乐观残留由快照 settle 清掉），分支链不受影响。
		expect(merged.entries.some((entry) => entry.id === 'optimistic-1')).toBe(
			true,
		)
		const chain = branchPath(merged.entries, merged.headId)
		expect(chain.map((entry) => entry.id)).toContain('real-user-id')
	})

	describe('job-result report turns', () => {
		// AG-2：工作流结局注入的用户行（<job-result …>）不经过任何常规通道——
		// 没有乐观回显、没有发送后的快照读回。chat.message 事件携带的 user
		// 投影是它到达面板的唯一路径；父行缺失时分支链断在缺口处，整轮汇报
		// 流式不可见（作曲烧 token 而创作者什么都看不到）。
		it('makes an injected job-result turn visible without a reload', () => {
			const base = snapshot(
				[message('root', null, 'user'), message('a0', 'root', 'assistant')],
				'a0',
			)
			const user = {
				...message('ju1', 'a0', 'user'),
				parts: [
					{
						type: 'text' as const,
						text: '<job-result job="redoChapter" status="done">Finished</job-result>',
					},
				],
			}
			const assistant = {
				...message('ja1', 'ju1', 'assistant'),
				parts: [{ type: 'text' as const, text: '第二章已重做完成。' }],
			}
			const merged = mergeMessage(base, {
				headId: 'ja1',
				message: assistant as never,
				user: user as never,
				status: 'streaming',
			} as never)
			// 用户行与助手行都在，分支链从旧头一路走到新头。
			const chain = branchPath(merged.entries, merged.headId)
			expect(chain.map((entry) => entry.id)).toEqual([
				'root',
				'a0',
				'ju1',
				'ja1',
			])
			expect(merged.headId).toBe('ja1')
		})

		it('keeps the head when the parent row is missing and nothing carries it', () => {
			// 无 user 投影且本地没有父行：head 不前进（保持现状，由缺口重读兜底），
			// 但事件消息仍并入本地条目——绝不能丢内容。
			const base = snapshot(
				[message('root', null, 'user'), message('a0', 'root', 'assistant')],
				'a0',
			)
			const assistant = {
				...message('ja1', 'ju1-missing', 'assistant'),
				parts: [{ type: 'text' as const, text: '第二章已重做完成。' }],
			}
			const merged = mergeMessage(base, {
				headId: 'ja1',
				message: assistant as never,
				status: 'streaming',
			} as never)
			expect(merged.entries.some((entry) => entry.id === 'ja1')).toBe(true)
			expect(merged.headId).toBe('a0')
		})

		it('replaces the optimistic placeholder with the real user row when carried', () => {
			// 常规发送路径也携带用户行时：占位被真实行替换（同位置、同分支链），
			// headIds 里的占位 id 一并换掉，不留幽灵条目。
			const base = snapshot(
				[
					message('root', null, 'user'),
					message('optimistic-1', 'root', 'user'),
				],
				'optimistic-1',
			)
			const user = {
				...message('real-user-id', 'root', 'user'),
				parts: [{ type: 'text' as const, text: '真实内容' }],
			}
			const assistant = {
				...message('a1', 'real-user-id', 'assistant'),
				parts: [{ type: 'text' as const, text: 'reply' }],
			}
			const merged = mergeMessage(base, {
				headId: 'a1',
				message: assistant as never,
				user: user as never,
				status: 'streaming',
			} as never)
			expect(merged.entries.some((entry) => entry.id === 'optimistic-1')).toBe(
				false,
			)
			const chain = branchPath(merged.entries, merged.headId)
			expect(chain.map((entry) => entry.id)).toEqual([
				'root',
				'real-user-id',
				'a1',
			])
			// 真实行的内容是后端投影，不是占位的乐观文本。
			const userEntry = merged.entries.find(
				(entry) => entry.id === 'real-user-id',
			)
			expect(userEntry?.kind === 'message' && userEntry.parts[0]).toMatchObject(
				{
					type: 'text',
					text: '真实内容',
				},
			)
		})
	})
})

describe('branch navigation helpers', () => {
	// 分支导航（AG-1 rework 后保留的用户旅程）：siblingsOf 决定「分支」
	// 导航是否渲染（>1 条兄弟才出现），headWithin 决定切换后落在哪条
	// 末端——切到某条兄弟时必须落在包含它的最新末端，否则面板什么也
	// 不显示。
	it('finds sibling messages sharing one parent and excludes other branches', () => {
		const entries = [
			message('u1', null, 'user'),
			message('a1', 'u1', 'assistant'),
			message('a2', 'u1', 'assistant'),
			message('u1b', null, 'user'),
			message('a1b', 'u1b', 'assistant'),
		]
		const siblings = siblingsOf(entries, entries[1])
		expect(siblings.map((entry) => entry.id)).toEqual(['a1', 'a2'])
		// 只有一条兄弟（自己）时导航不渲染——首轮分支各自的链内消息都是独子。
		expect(siblingsOf(entries, entries[4]).map((entry) => entry.id)).toEqual([
			'a1b',
		])
		expect(siblingsOf(entries, entries[0]).map((entry) => entry.id)).toEqual([
			'u1',
			'u1b',
		])
	})

	it('headWithin lands on the most recent head containing the sibling', () => {
		const entries = [
			message('u1', null, 'user'),
			message('a1', 'u1', 'assistant'),
			message('u2', 'a1', 'user'),
			message('a2deep', 'u2', 'assistant'),
			message('a2', 'u1', 'assistant'),
		]
		const snap = snapshot(entries, 'a2deep')
		// a1 在 a2deep 这条更深的末端链上：切回 a1 落在 a2deep，而不是 a1 本身。
		expect(headWithin(snap, 'a1')).toBe('a2deep')
		// a2 自己是末端：headWithin 找到的就是它。
		expect(headWithin(snap, 'a2')).toBe('a2')
		// headIds 里没有任何链包含目标时兜底落在目标本身（不丢消息）。
		expect(headWithin({ ...snap, headIds: ['a2deep'] }, 'a2')).toBe('a2')
	})
})
