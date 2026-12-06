import { describe, expect, it } from 'vitest'
import { reconcileDeep } from '../../packages/ui/src/pages/work/WorkProduction'

/**
 * reconcileDeep 是 WorkProduction 快照合并的核心：快照事件每秒多次
 * 重建整棵对象树，叶子相等就保留旧引用——memo 的 ChapterRow 靠它
 * 在别的章节更新时整行跳过重渲染。
 */
describe('reconcileDeep snapshot merging', () => {
	it('keeps the root reference when nothing changed', () => {
		const previous = {
			workId: 'w1',
			phase: 'producing',
			chapters: [
				{ chapterId: 'c1', status: 'producing', priority: false },
				{ chapterId: 'c2', status: 'waiting', priority: false },
			],
		}
		// 后端每次重新序列化：对象树是新的，叶子值全部相同。
		const next = JSON.parse(JSON.stringify(previous)) as typeof previous
		expect(reconcileDeep(previous, next)).toBe(previous)
	})

	it('preserves unchanged chapter rows while replacing only the changed one', () => {
		const unchanged = { chapterId: 'c2', status: 'waiting', priority: false }
		const changedBefore = {
			chapterId: 'c1',
			status: 'producing',
			priority: false,
			imagesDone: 1,
		}
		const previous = {
			workId: 'w1',
			chapters: [changedBefore, unchanged],
		}
		const next = {
			workId: 'w1',
			chapters: [
				{
					chapterId: 'c1',
					status: 'producing',
					priority: false,
					imagesDone: 2,
				},
				{ chapterId: 'c2', status: 'waiting', priority: false },
			],
		}
		const merged = reconcileDeep(previous, next)
		expect(merged).not.toBe(previous)
		expect(merged.chapters).not.toBe(previous.chapters)
		expect(merged.chapters[0]).not.toBe(changedBefore)
		expect(merged.chapters[1]).toBe(unchanged)
	})

	it('preserves nested objects (chapterTitles, spend) field by field', () => {
		const titles = { c1: '第一章', c2: '第二章' }
		const spend = {
			inputTokens: 100,
			outputTokens: 40,
			images: 2,
			referenceCostUsd: 0.5,
		}
		const previous = { chapterTitles: titles, spend, chapters: [] }
		const next = {
			chapterTitles: { c1: '第一章', c2: '第二章' },
			spend: {
				inputTokens: 100,
				outputTokens: 40,
				images: 2,
				referenceCostUsd: 0.5,
			},
			chapters: [],
		}
		const merged = reconcileDeep(previous, next)
		expect(merged).toBe(previous)
		expect(merged.chapterTitles).toBe(titles)
		expect(merged.spend).toBe(spend)
	})

	it('replaces the array when membership length changes', () => {
		const previous = { chapters: [{ chapterId: 'c1' }] }
		const next = { chapters: [{ chapterId: 'c1' }, { chapterId: 'c2' }] }
		const merged = reconcileDeep(previous, next)
		expect(merged.chapters).toBe(next.chapters)
		expect(merged.chapters).toHaveLength(2)
	})

	it('handles keys appearing or disappearing as a change', () => {
		const previous = { a: 1, blockedChapterId: 'c1' }
		const next = { a: 1 }
		const merged = reconcileDeep(previous, next as unknown as typeof previous)
		expect(merged).not.toBe(previous)
		expect('blockedChapterId' in merged).toBe(false)
	})

	it('treats null-vs-object transitions as changes without crashing', () => {
		const previous = { visual: null as null | { characters: unknown[] } }
		const next = { visual: { characters: [] } }
		const merged = reconcileDeep(previous, next)
		expect(merged.visual).toBe(next.visual)
		const back = reconcileDeep(merged, { visual: null })
		expect(back.visual).toBeNull()
	})

	it('handles preparation stage rows with scalar leaves', () => {
		const stage = {
			id: 'preview',
			status: 'running',
			done: 3,
			total: 9,
			failures: 0,
			startedAt: 1000,
			spend: {
				inputTokens: 10,
				outputTokens: 5,
				images: 0,
				referenceCostUsd: null,
			},
		}
		const previous = {
			preparation: { status: 'running', stages: [stage], updatedAt: 1 },
		}
		const next = JSON.parse(JSON.stringify(previous)) as typeof previous
		const merged = reconcileDeep(previous, next)
		expect(merged).toBe(previous)
		expect(merged.preparation.stages[0]).toBe(stage)
	})

	it('never reuses non-plain instances (Date, class) even when both sides have zero own keys', () => {
		// 两个不同的 Date/class 实例都没有自有可枚举键：没有普通对象守卫时
		// 会被误判「完全相等」而直通旧引用——合并结果必须取新值。
		const before = { at: new Date(1000) }
		const after = { at: new Date(2000) }
		const merged = reconcileDeep(before, after)
		expect(merged.at).toBe(after.at)
		expect(merged.at.getTime()).toBe(2000)
		// 反向：同一引用经 Object.is 短路仍然直通（合法叶子复用）。
		const shared = new Date(3000)
		const keepMerged = reconcileDeep({ at: shared }, { at: shared })
		expect(keepMerged.at).toBe(shared)
		// class 实例同理：零自有键的空实例绝不按「相等」复用。
		class Stamp {}
		const first = new Stamp()
		const second = new Stamp()
		const classMerged = reconcileDeep({ stamp: first }, { stamp: second })
		expect(classMerged.stamp).toBe(second)
	})

	it('compares plain objects with null prototype like ordinary objects', () => {
		// null 原型对象仍是普通对象（JSON 之外的合法数据形状）：
		// 逐字段递归，叶子不变时保留旧引用。
		const bare: Record<string, number> = Object.create(null)
		bare.count = 3
		const previous = { meta: bare }
		const reparsed: Record<string, number> = Object.create(null)
		reparsed.count = 3
		const merged = reconcileDeep(previous, { meta: reparsed })
		expect(merged).toBe(previous)
		expect(merged.meta).toBe(bare)
	})
})
