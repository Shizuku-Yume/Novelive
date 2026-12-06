import type {
	CommandInput,
	ProductionSnapshot,
} from '@novelive/creator/contract'
import { TriangleAlert } from 'lucide-react'
import { useEffect } from 'react'
import { useToast } from '../../components/Toast'
import {
	formatErrorText,
	humanizeError,
	localizedMessage,
} from '../../format/errors'
import { scoped } from '../../i18n'
import { useWorkProduction } from '../work/WorkProduction'
import type { Visual } from './types'

const t = scoped('visual')

/** 「在这张基础上改」的输入（去掉 workId——hook 绑定这部作品）。 */
export type RedrawInput = Omit<
	CommandInput<'production.redrawCandidates'>,
	'workId'
>
/** 恢复旧版的输入（同样去掉 workId）。 */
export type RestoreInput = Omit<
	CommandInput<'production.restoreVersion'>,
	'workId'
>
/** 四条命令的输出都是整份制作快照；失败时是 `false`（run 的约定）。 */
export type VisualCommandResult = ProductionSnapshot | false

/**
 * 视觉工作台命令的类型化错误（契约 task06 §3）在工作台语境下的文案。
 * 通用 humanizeError 不知道创作者正站在哪张卡前——`visual_style_not_final`
 * 必须指到「先去定稿画风」这个动作，`visual_busy` 要说明是哪张卡在重画。
 */
function visualCommandCopy(error: unknown): string | undefined {
	if (!error || typeof error !== 'object' || !('code' in error))
		return undefined
	const code = (error as Record<'code', unknown>).code
	if (code === 'visual_style_not_final')
		return t('画风定稿后才能画造型候选，先去定稿画风。')
	if (code === 'visual_busy') return t('这张卡正在重画，等这次完成。')
	return undefined
}

/**
 * 最近一次已 toast 的错误对象（模块级去重）。多张卡头与页头的「全部
 * 定稿」同时挂载时存在多个 useVisualCommands 实例：同一 render pass 里
 * 每个实例的 effect 都看到同一份 actionError——引用比较保证同一错误
 * 只 toast 一次。错误对象由 run 每次失败新建、引用唯一；只记最近一次，
 * 不误挡不同命令的连续失败（后者必然是新对象）。
 */
let lastToastError: unknown

/**
 * 工作台四条命令（契约 §3：finalizeCard / reopenCard / redrawCandidates /
 * restoreVersion）的统一收口：经 useWorkProduction 的 run 执行——命令返回的
 * 快照由 run 合进共享快照流（与 s1 的 useVisualWorkbench 同一机制，快照
 * 唯一来源是 WorkProduction 的 Outlet context），失败进 actionError 并
 * 在这里就近 toast：视觉类型化错误码优先用工作台语境文案；后端已本地化的
 * message 原样采用（它比码映射具体）；其余走通用 humanizeError——机器码与
 * 英文原文绝不进正文。
 */
export function useVisualCommands(workId: string) {
	const { run, pending, actionError, clearActionError } = useWorkProduction()
	const toast = useToast()

	const busy =
		pending('production.finalizeCard') ||
		pending('production.reopenCard') ||
		pending('production.redrawCandidates') ||
		pending('production.restoreVersion') ||
		pending('production.drawStyleSamples')

	useEffect(() => {
		if (!actionError) return
		if (lastToastError !== actionError.error) {
			lastToastError = actionError.error
			const text =
				visualCommandCopy(actionError.error) ??
				localizedMessage(actionError.error) ??
				formatErrorText(humanizeError(actionError.error))
			toast(text, TriangleAlert)
		}
		// 每个实例都清（幂等——清掉已 undefined 的状态无副作用）：已经
		// toast 过的实例也要把自己这份 actionError 消费掉，否则下一轮
		// render 它还在。
		clearActionError()
	}, [actionError, clearActionError, toast])

	async function finalize(
		cardId: string,
		costumeId?: string,
	): Promise<VisualCommandResult> {
		clearActionError()
		return run('production.finalizeCard', {
			workId,
			cardId,
			...(costumeId !== undefined ? { costumeId } : {}),
		})
	}

	async function reopen(cardId: string): Promise<VisualCommandResult> {
		clearActionError()
		return run('production.reopenCard', { workId, cardId })
	}

	async function redraw(input: RedrawInput): Promise<VisualCommandResult> {
		clearActionError()
		return run('production.redrawCandidates', { workId, ...input })
	}

	async function restore(input: RestoreInput): Promise<VisualCommandResult> {
		clearActionError()
		return run('production.restoreVersion', { workId, ...input })
	}

	async function drawSamples(): Promise<VisualCommandResult> {
		clearActionError()
		return run('production.drawStyleSamples', { workId })
	}

	return { finalize, reopen, redraw, restore, drawSamples, busy }
}

/**
 * 判断这次定稿是否「触发开工」（契约 §3 与 fx-ui Revision §3）：定稿前
 * `firstChapterReady` 为 false、命令返回快照里变 true。工作台整棵消失
 * （visual null）的边界同样视为已开工——开工后卡行持久、visual 恒在，
 * null 只可能是相位已越过视觉阶段。确认只是提示不是闸门：制作不等确认。
 */
export function finalizeTriggeredStart(
	before: Visual | null | undefined,
	result: VisualCommandResult,
): boolean {
	if (result === false) return false
	if (before?.gates.firstChapterReady) return false
	return result.visual?.gates.firstChapterReady ?? true
}
