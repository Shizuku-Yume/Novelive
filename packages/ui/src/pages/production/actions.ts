import type { ProductionSnapshot } from '@novelive/creator/contract'
import { scoped } from '../../i18n'

const t = scoped('production')

/**
 * 制作页头部的主操作矩阵：一个状态只露一个主操作（一页一个主操作）。
 * 返回的 id 对应头部按钮，页面据此渲染；纯函数便于逐状态测试。
 *
 * - `stop`：准备或章节任一在跑就露一个停止按钮——`production.stop` 同时
 *   中断准备请求与章节任务，不存在「只停一边」的命令，所以也不能出现两个
 *   停止按钮各说一半话。
 * - `start`：从未准备过（preparation 缺省即 idle）且不在确认点。
 * - `continuePreparation`：准备 stopped/failed/blocked，续跑未完成单元。
 * - `continueProduction`：章节制作已停止且无阻塞、无准备可续。
 * - `none`：运行中之外的其余状态由确认点按钮或行内操作接管。
 */
export type ProductionPrimaryAction =
	| { id: 'start'; command: 'production.start' }
	| { id: 'continuePreparation'; command: 'production.continue' }
	| { id: 'continueProduction'; command: 'production.continue' }
	| { id: 'stop'; command: 'production.stop' }
	| { id: 'none' }

export function productionPrimaryAction(
	snapshot: Pick<ProductionSnapshot, 'phase' | 'status' | 'preparation'> & {
		blockedChapterId?: string
	},
): ProductionPrimaryAction {
	const { phase, status, preparation, blockedChapterId } = snapshot
	// confirm-visual 相位已死（task 06：章节行在放行门成立时提交并当场恢复），
	// 等待视觉定稿的作品由快照的 visual.gates 透出，不在这里拦截——准备
	// stopped/done 与相位 preview 的组合自然不会落进下面的开始分支。
	const gate = phase === 'confirm-first'
	const chaptersRunning = status === 'producing'
	const prepRunning = preparation?.status === 'running'
	const prepActionable =
		preparation !== undefined &&
		(preparation.status === 'stopped' ||
			preparation.status === 'failed' ||
			preparation.status === 'blocked')

	// 停止控制只有一个：both 在跑时也同一颗——命令本身就两边都停。
	if (prepRunning || chaptersRunning)
		return { id: 'stop', command: 'production.stop' }
	if (gate) return { id: 'none' }
	if (prepActionable)
		return { id: 'continuePreparation', command: 'production.continue' }
	if (!preparation && phase === 'preview')
		return { id: 'start', command: 'production.start' }
	if (status === 'stopped' && !blockedChapterId)
		return { id: 'continueProduction', command: 'production.continue' }
	return { id: 'none' }
}

/** 停止确认文案：如实列出会被打断的一切——准备请求与正在制作的章节都算。 */
export function stopConfirmCopy(input: {
	prepRunning: boolean
	chaptersRunning: boolean
}): { title: string; message: string } {
	const { prepRunning, chaptersRunning } = input
	if (prepRunning && chaptersRunning)
		return {
			title: t('立即停止'),
			message: t(
				'中断正在进行的准备请求和章节制作，排队任务会取消；已完成的单元和章节会保留，下次继续时只重跑被中断的部分。',
			),
		}
	if (prepRunning)
		return {
			title: t('停止准备'),
			message: t(
				'中断正在进行的预读、综合与出图请求；已完成的单元会保留，继续时只跑未完成的部分。',
			),
		}
	return {
		title: t('立即停止'),
		message: t('取消排队任务并中断正在跑的请求，下次继续时重做被中断的部分。'),
	}
}

/** 停止结果 toast：如实报告计数，为零不谎称中断。 */
export function stopResultCopy(result: {
	abortedRunning: number
	cancelledQueued: number
	preparationStopped: boolean
}): string {
	const interrupted = result.abortedRunning + result.cancelledQueued
	if (interrupted > 0 && result.preparationStopped)
		return t('已停止 · 中断 {{running}} 项，取消 {{queued}} 项，准备已停止', {
			running: result.abortedRunning,
			queued: result.cancelledQueued,
		})
	if (interrupted > 0)
		return t('已立即停止 · 中断 {{running}} 项，取消 {{queued}} 项', {
			running: result.abortedRunning,
			queued: result.cancelledQueued,
		})
	if (result.preparationStopped) return t('已停止准备')
	return t('已立即停止')
}

/**
 * 全部重试的逐章汇总（PRD-9）：成功的进队一句带过，失败的逐章点名。
 * 纯函数：输入各章重试结果，返回 toast 文案与语气。
 */
export function retryAllSummary(
	total: number,
	failedTitles: readonly string[],
): { text: string; failed: boolean } {
	const succeeded = total - failedTitles.length
	if (failedTitles.length === 0)
		return {
			text: t('已重试 {{count}} 章', { count: succeeded }),
			failed: false,
		}
	const list = failedTitles.join(t('、'))
	if (succeeded > 0)
		return {
			text: t('已重试 {{count}} 章；{{failed}} 未能重试', {
				count: succeeded,
				failed: list,
			}),
			failed: true,
		}
	return { text: t('未能重试：{{failed}}', { failed: list }), failed: true }
}

/**
 * 逐操作进行中集合（IPC-08）：同一操作重入忽略，不同操作互不阻塞。
 * 页面用 hook 里的状态副本渲染，本纯函数是可测的状态机核心。
 */
export type PendingActions<A extends string> = ReadonlySet<A>

export function pendingBegin<A extends string>(
	set: PendingActions<A>,
	action: A,
): { set: PendingActions<A>; started: boolean } {
	if (set.has(action)) return { set, started: false }
	const next = new Set(set)
	next.add(action)
	return { set: next, started: true }
}

export function pendingEnd<A extends string>(
	set: PendingActions<A>,
	action: A,
): PendingActions<A> {
	if (!set.has(action)) return set
	const next = new Set(set)
	next.delete(action)
	return next
}
