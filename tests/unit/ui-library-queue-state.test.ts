import { describe, expect, it } from 'vitest'
import type { CommandOutput } from '../../packages/creator/src/contract'
import { queueState } from '../../packages/ui/src/pages/library/LibraryPage'

type Queue = CommandOutput<'production.getQueue'>

const link = (workId: string) => ({
	workId,
	volumeId: 'v0001',
	seriesId: 'series',
})

function queue(partial: Partial<Queue>): Queue {
	return { active: null, queued: [], inactive: [], ...partial } as Queue
}

const preparingWork = (
	workId: string,
	status: 'running' | 'stopped' | 'failed' | 'blocked',
	activeStage?: {
		id: 'preview' | 'synthesis' | 'screening' | 'candidates'
		done: number
		total: number
	},
) => ({
	link: link(workId),
	projectDir: '/tmp/project',
	title: '作品',
	status: 'preparing' as const,
	preparation: { status, activeStage, done: 3, total: 9 },
})

const pausedWork = (
	workId: string,
	reason: 'stopped' | 'crashed' | 'chapter_failed',
) => ({
	link: link(workId),
	projectDir: '/tmp/project',
	title: '作品',
	status: 'paused' as const,
	reason,
})

const visualPendingWork = (
	workId: string,
	status: 'running' | 'stopped' | 'failed' | 'blocked',
) => ({
	link: link(workId),
	projectDir: '/tmp/project',
	title: '作品',
	status: 'preparing' as const,
	visualPending: true as const,
	preparation: { status, done: 3, total: 9 },
})

const pausedVisualPendingWork = (workId: string) => ({
	link: link(workId),
	projectDir: '/tmp/project',
	title: '作品',
	status: 'paused' as const,
	reason: 'stopped' as const,
	visualPending: true as const,
})

describe('library queueState (LIB-3/PRD-6 shared state words)', () => {
	it('surfaces a running preparation as preparing with its stage detail', () => {
		const activeStage = { id: 'preview' as const, done: 3, total: 9 }
		const state = queueState(
			queue({ inactive: [preparingWork('w1', 'running', activeStage)] }),
			'w1',
		)
		expect(state).toEqual({
			kind: 'preparing',
			activeStage,
			stopped: false,
		})
	})

	it('marks stopped/failed/blocked preparations as stopped for the attention copy', () => {
		for (const status of ['stopped', 'failed', 'blocked'] as const) {
			const state = queueState(
				queue({ inactive: [preparingWork('w1', status)] }),
				'w1',
			)
			expect(state?.kind).toBe('preparing')
			if (state?.kind === 'preparing') expect(state.stopped).toBe(true)
		}
	})

	it('keeps stopped and crashed works visible instead of dropping them', () => {
		const stopped = queueState(
			queue({ inactive: [pausedWork('w1', 'stopped')] }),
			'w1',
		)
		expect(stopped).toEqual({ kind: 'stopped', crashed: false })
		const crashed = queueState(
			queue({ inactive: [pausedWork('w1', 'crashed')] }),
			'w1',
		)
		expect(crashed).toEqual({ kind: 'stopped', crashed: true })
	})

	it('still treats chapter_failed pauses as attention, not stopped', () => {
		const state = queueState(
			queue({ inactive: [pausedWork('w1', 'chapter_failed')] }),
			'w1',
		)
		expect(state).toEqual({ kind: 'attention' })
	})

	it('prefers active/queued over inactive entries of the same work', () => {
		const state = queueState(
			queue({
				queued: [
					{
						link: link('w1'),
						projectDir: '/tmp/p',
						title: '作品',
						status: 'queued' as const,
					},
				],
			}),
			'w1',
		)
		expect(state).toEqual({ kind: 'producing' })
	})

	it('surfaces a visual-pending preparation as visual-pending regardless of preparation status', () => {
		// task 06 契约修订 fx-ui §2：confirm_visual 相位已死，等待定稿的作品
		// 由队列行的 visualPending 持久投影透出——准备 done 后停在草稿卡的
		// 作品在书库必须亮「视觉设定等你定稿」，而不是光秃秃的「准备已停止」。
		for (const status of ['running', 'stopped', 'failed', 'blocked'] as const) {
			const state = queueState(
				queue({ inactive: [visualPendingWork('w1', status)] }),
				'w1',
			)
			expect(state).toEqual({ kind: 'visual-pending' })
		}
	})

	it('surfaces a visual-pending paused work as visual-pending, not stopped', () => {
		const state = queueState(
			queue({ inactive: [pausedVisualPendingWork('w1')] }),
			'w1',
		)
		expect(state).toEqual({ kind: 'visual-pending' })
	})

	it('keeps the preparing state word when the gate has opened (visualPending absent)', () => {
		// 放行门成立后 visualPending 不再透出，准备中的作品回到普通状态词。
		const state = queueState(
			queue({ inactive: [preparingWork('w1', 'stopped')] }),
			'w1',
		)
		expect(state?.kind).toBe('preparing')
	})

	it('returns null for works the queue does not know', () => {
		expect(queueState(queue({}), 'w1')).toBeNull()
		expect(queueState(undefined, 'w1')).toBeNull()
	})
})
