import { describe, expect, it } from 'vitest'
import type {
	PreparationSnapshot,
	PreparationStage,
} from '../../packages/creator/src/contract/production'
import {
	pendingBegin,
	pendingEnd,
	productionPrimaryAction,
	retryAllSummary,
	stopConfirmCopy,
	stopResultCopy,
} from '../../packages/ui/src/pages/production/actions'
import {
	drawProgressText,
	stepProgress,
} from '../../packages/ui/src/pages/production/ChapterState'
import {
	blockedCopy,
	formatSpend,
	preparationNotice,
	totalSpend,
} from '../../packages/ui/src/pages/production/PreparationPanel'

function spend(
	inputTokens: number,
	outputTokens: number,
	images: number,
	referenceCostUsd: number | null,
) {
	return { inputTokens, outputTokens, images, referenceCostUsd }
}

function stage(
	partial: Partial<PreparationStage> & { id: PreparationStage['id'] },
): PreparationStage {
	return {
		status: 'pending',
		done: 0,
		total: 0,
		failures: 0,
		spend: spend(0, 0, 0, null),
		...partial,
	}
}

describe('preparation spend formatting', () => {
	it('joins tokens, images and reference cost without inventing zero prices', () => {
		const text = formatSpend(spend(1200, 300, 0, null))
		expect(text).toContain('输入')
		expect(text).toContain('输出')
		expect(text).not.toContain('参考')
		expect(text).not.toContain('张图')
	})

	it('shows image counts and priced cost when present', () => {
		const text = formatSpend(spend(0, 0, 4, 0.42))
		expect(text).toContain('4')
		expect(text).toContain('参考')
		expect(text).not.toContain('输入')
	})

	it('returns empty text when nothing was spent', () => {
		expect(formatSpend(spend(0, 0, 0, null))).toBe('')
	})
})

describe('preparation total spend aggregation', () => {
	it('sums stages and treats unpriced stages as absent, not zero', () => {
		const total = totalSpend([
			stage({ id: 'preview', spend: spend(100, 50, 0, null) }),
			stage({ id: 'candidates', spend: spend(0, 0, 3, 0.1) }),
		])
		expect(total?.inputTokens).toBe(100)
		expect(total?.images).toBe(3)
		expect(total?.referenceCostUsd).toBeCloseTo(0.1)
	})

	it('is undefined when no stage spent anything', () => {
		expect(
			totalSpend([stage({ id: 'preview' }), stage({ id: 'synthesis' })]),
		).toBeUndefined()
	})
})

describe('preparation notice copy per stop reason', () => {
	function preparation(
		status: PreparationSnapshot['status'],
		stopReason?: 'user' | 'crashed',
	): PreparationSnapshot {
		return {
			status,
			stages: [],
			updatedAt: 1,
			...(stopReason ? { stopReason } : {}),
		}
	}

	it('distinguishes a crash stop from a user stop', () => {
		expect(preparationNotice(preparation('stopped', 'crashed'))).toContain(
			'异常退出',
		)
		const userStop = preparationNotice(preparation('stopped', 'user'))
		expect(userStop).toBeTruthy()
		expect(userStop).not.toContain('异常退出')
	})

	it('stays silent while running or done', () => {
		expect(preparationNotice(preparation('running'))).toBeUndefined()
		expect(preparationNotice(preparation('done'))).toBeUndefined()
		expect(preparationNotice(preparation('failed'))).toBeUndefined()
	})
})

describe('chapter draw progress', () => {
	const producing = {
		chapterId: 'c1',
		priority: false,
		status: 'producing' as const,
		step: 'draw' as const,
	}

	it('renders real image counts while drawing', () => {
		const text = drawProgressText({
			...producing,
			imagesDone: 5,
			imagesTotal: 23,
		})
		expect(text).toContain('5')
		expect(text).toContain('23')
	})

	it('stays silent for single-run steps and missing counters', () => {
		expect(
			drawProgressText({ ...producing, step: 'write' as const }),
		).toBeUndefined()
		expect(drawProgressText(producing)).toBeUndefined()
	})

	it('moves the progress bar by real counts instead of a fixed half step', () => {
		const empty = stepProgress({ ...producing, imagesDone: 0, imagesTotal: 10 })
		const half = stepProgress({ ...producing, imagesDone: 5, imagesTotal: 10 })
		const full = stepProgress({ ...producing, imagesDone: 10, imagesTotal: 10 })
		expect(half).toBeGreaterThan(empty)
		expect(full).toBeGreaterThan(half)
		// 出图是四步中的最后一步：全部完成时进度恰好走完。
		expect(full).toBeCloseTo(1)
	})

	it('never fabricates progress inside write/review/stage', () => {
		const write = stepProgress({ ...producing, step: 'write' as const })
		const stageStep = stepProgress({ ...producing, step: 'stage' as const })
		expect(write).toBe(0)
		expect(stageStep).toBeCloseTo(2 / 4)
	})
})

describe('production primary action matrix', () => {
	const base = {
		phase: 'preview' as const,
		status: 'stopped' as const,
		blockedChapterId: undefined,
	}
	const prep = (
		status: PreparationSnapshot['status'],
	): PreparationSnapshot => ({
		status,
		stages: [],
		updatedAt: 1,
	})

	it('idle (no preparation field) in preview yields 开始制作', () => {
		expect(
			productionPrimaryAction({ ...base, preparation: undefined }).id,
		).toBe('start')
	})

	it('running preparation yields the one stop control', () => {
		expect(
			productionPrimaryAction({ ...base, preparation: prep('running') }).id,
		).toBe('stop')
	})

	it('running chapters yield the one stop control', () => {
		expect(
			productionPrimaryAction({
				...base,
				status: 'producing',
				preparation: undefined,
			}).id,
		).toBe('stop')
	})

	it('preparation and chapters both running still yield exactly one stop', () => {
		const action = productionPrimaryAction({
			...base,
			status: 'producing',
			preparation: prep('running'),
		})
		expect(action.id).toBe('stop')
	})

	it.each(['stopped', 'failed', 'blocked'] as const)(
		'preparation %s yields 继续准备',
		(status) => {
			expect(
				productionPrimaryAction({ ...base, preparation: prep(status) }).id,
			).toBe('continuePreparation')
		},
	)

	it('done preparation with stopped chapters yields 继续制作', () => {
		expect(
			productionPrimaryAction({
				...base,
				phase: 'producing',
				preparation: prep('done'),
			}).id,
		).toBe('continueProduction')
	})

	it('no start button once preparation exists (never resets to idle)', () => {
		for (const status of [
			'running',
			'stopped',
			'failed',
			'blocked',
			'done',
		] as const)
			expect(
				productionPrimaryAction({ ...base, preparation: prep(status) }).id,
			).not.toBe('start')
	})

	it('gate phases surface no production primary action', () => {
		// confirm-visual 相位已死（task 06）——唯一可观测的确认相位是
		// confirm-first；视觉定稿期由快照 visual.gates 驱动的入口接管，
		// 不走这里的主操作矩阵。
		expect(
			productionPrimaryAction({
				...base,
				phase: 'confirm-first',
				preparation: prep('stopped'),
			}).id,
		).toBe('none')
	})

	it('a blocked chapter suppresses 继续制作', () => {
		expect(
			productionPrimaryAction({
				...base,
				phase: 'producing',
				blockedChapterId: 'c1',
				preparation: prep('done'),
			}).id,
		).toBe('none')
	})

	it('never returns two actions at once — exactly one id per state', () => {
		for (const status of ['stopped', 'producing'] as const)
			for (const prepStatus of [
				undefined,
				'running',
				'stopped',
				'failed',
				'blocked',
				'done',
			] as const) {
				const action = productionPrimaryAction({
					...base,
					status,
					preparation: prepStatus ? prep(prepStatus) : undefined,
				})
				expect([
					'start',
					'continuePreparation',
					'continueProduction',
					'stop',
					'none',
				]).toContain(action.id)
			}
	})
})

describe('stop confirm copy states everything it interrupts', () => {
	it('preparation-only stop keeps the preparation wording', () => {
		const copy = stopConfirmCopy({ prepRunning: true, chaptersRunning: false })
		expect(copy.title).toBe('停止准备')
		expect(copy.message).toContain('已完成的单元会保留')
	})

	it('chapters-only stop keeps the chapter wording', () => {
		const copy = stopConfirmCopy({ prepRunning: false, chaptersRunning: true })
		expect(copy.title).toBe('立即停止')
		expect(copy.message).toContain('中断正在跑的请求')
		expect(copy.message).not.toContain('预读')
	})

	it('both running states preparation AND chapters in one dialog', () => {
		const copy = stopConfirmCopy({ prepRunning: true, chaptersRunning: true })
		expect(copy.message).toContain('准备')
		expect(copy.message).toContain('章节')
		expect(copy.message).toContain('已完成的')
	})
})

describe('stop result copy reports real counts', () => {
	it('zero counts never claim anything was interrupted', () => {
		const text = stopResultCopy({
			abortedRunning: 0,
			cancelledQueued: 0,
			preparationStopped: false,
		})
		expect(text).not.toContain('中断')
		expect(text).not.toContain('取消')
	})

	it('counts both sides when preparation and chapters were interrupted', () => {
		const text = stopResultCopy({
			abortedRunning: 1,
			cancelledQueued: 2,
			preparationStopped: true,
		})
		expect(text).toContain('准备')
		expect(text).toContain('1')
		expect(text).toContain('2')
	})
})

describe('retryAll per-chapter summary', () => {
	it('reports a clean success count when nothing failed', () => {
		const summary = retryAllSummary(3, [])
		expect(summary.failed).toBe(false)
		expect(summary.text).toContain('3')
		expect(summary.text).not.toContain('未能')
	})

	it('names every failed chapter when some succeed', () => {
		const summary = retryAllSummary(3, ['第二章', '第四章'])
		expect(summary.failed).toBe(true)
		expect(summary.text).toContain('第二章')
		expect(summary.text).toContain('第四章')
		expect(summary.text).toContain('1')
	})

	it('drops the success half when everything failed', () => {
		const summary = retryAllSummary(2, ['第一章', '第二章'])
		expect(summary.failed).toBe(true)
		expect(summary.text).not.toContain('已重试 2')
		expect(summary.text).toContain('未能重试')
	})
})

describe('per-action pending state machine', () => {
	it('a second begin of the same action is rejected as reentry', () => {
		const first = pendingBegin(
			new Set<'production.stop' | 'production.retryChapter'>(),
			'production.stop' as const,
		)
		expect(first.started).toBe(true)
		const second = pendingBegin(first.set, 'production.stop' as const)
		expect(second.started).toBe(false)
		expect(second.set.size).toBe(1)
	})

	it('different actions pend independently and end independently', () => {
		const stop = pendingBegin(
			new Set<'production.stop' | 'production.retryChapter'>(),
			'production.stop' as const,
		)
		const retry = pendingBegin(stop.set, 'production.retryChapter' as const)
		expect(retry.started).toBe(true)
		const afterStop = pendingEnd(retry.set, 'production.stop' as const)
		expect(afterStop.has('production.stop')).toBe(false)
		expect(afterStop.has('production.retryChapter')).toBe(true)
	})

	it('ending an action that never started is a no-op', () => {
		const empty = new Set<'production.stop'>()
		expect(pendingEnd(empty, 'production.stop').size).toBe(0)
	})
})

describe('blocked copy and deep links', () => {
	it('visual-owner deep-links to the owner visual workbench', () => {
		const copy = blockedCopy({
			kind: 'visual-owner',
			workId: 'owner-1',
			label: '前作',
		})
		expect(copy.route).toBe('/work/owner-1/visual')
		expect(copy.text).toContain('前作')
	})

	it('earlier-volume copy never promises automatic resume', () => {
		const copy = blockedCopy({
			kind: 'earlier-volume',
			workId: 'vol-1',
			label: '第一卷',
		})
		// 实话要求：明确说出不会自动续跑，并指向「继续准备」这个手动动作。
		expect(copy.text).toContain('不会自动继续')
		expect(copy.text).toContain('继续准备')
		expect(copy.route).toBe('/work/vol-1/production')
	})
})
