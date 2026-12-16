import { setTimeout as delay } from 'node:timers/promises'
import type { Page } from '@playwright/test'
import type { Call } from '../fixtures/v8-w2/recording'
import { type Audit, until } from './real-audit'
import { requireFact, type Wire } from './real-wire'

export async function queueEntry(call: Call, workId: string) {
	const queue = await call('crew.queue', {})
	const entry = queue.entries.find((item) => item.workId === workId)
	requireFact(entry, '作品没有进入制作队列。')
	requireFact(
		!entry.resumeRefs.some((ref) => ref.resultUnknown),
		'请求结果不明，须本机核对交付；验收不会自动确认重发。',
	)
	return { entry, active: queue.activeWorkId === workId }
}

/** 已真实出网、画风待确认时停止。停中批准画风，移除人工阻塞后再观察，不把等人确认误当作停止。
 * 这是两轮之间的停止，不是切断正在计费的上游连接或代替所有者确认重试。
 */
export async function observeStop(
	page: Page,
	call: Call,
	workId: string,
	wire: Wire,
	audit: Audit,
	timeout: number,
	approveStyle: () => Promise<void>,
) {
	audit.stage = '画风待确认时停止'
	const control = page.getByTestId('production-control')
	const before = wire.count
	const evidence = {
		boundary: '画风请求完成后、下一轮前',
		before,
		samples: 0,
		stoppedMs: 0,
		after: 0,
		resumed: 0,
	}
	audit.facts.stop = evidence
	requireFact(before > 0 && !wire.pending, '停止前尚无已完成的真实请求。')
	await control.filter({ hasText: /^立即停止$/ }).click()
	await until(async () => {
		const { entry, active } = await queueEntry(call, workId)
		return entry.manualStop &&
			!entry.eligible &&
			!active &&
			!entry.activeTaskIds.length
			? true
			: undefined
	}, '停止后队列仍在执行。')
	const resume = control.filter({ hasText: /^继续制作$/ })
	await resume.waitFor()
	await audit.shot(page, 'stopped')
	await approveStyle()
	audit.stage = '停中已确认画风，观察 30 秒'
	const start = performance.now()
	for (;;) {
		const { entry, active } = await queueEntry(call, workId)
		wire.check()
		evidence.samples++
		evidence.after = wire.count
		evidence.stoppedMs = Math.floor(performance.now() - start)
		requireFact(
			entry.manualStop &&
				entry.productionRequested &&
				!entry.eligible &&
				!active &&
				!entry.activeTaskIds.length &&
				!entry.blockingItemIds.length,
			'停止未生效，或下一轮仍有未处理的阻塞，不能据此证明停止。',
		)
		requireFact(!wire.pending && wire.count === before, '停中出现了新请求。')
		if (evidence.stoppedMs >= 30_000) break
		await delay(500)
	}
	await audit.shot(page, 'held-after-style')
	audit.stage = '恢复真实制作'
	requireFact(!wire.pending && wire.count === before, '继续前已出网。')
	await resume.click()
	await until(
		async () => {
			wire.check()
			const { entry } = await queueEntry(call, workId)
			return !entry.manualStop && wire.count > before ? true : undefined
		},
		'继续后没有新的实际出网请求。',
		timeout,
	)
	evidence.resumed = wire.count
	await audit.shot(page, 'resumed')
}
