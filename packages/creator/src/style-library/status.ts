import type { StyleStatus } from './types'

/**
 * 画风库派生状态的唯一实现（契约 §2）：runner.ts 与 commands.ts 共用——
 * 两处都不能各写一份（两份复制实现曾是同步点，review 规则漂移过）。
 * 依赖方向：runner 与 commands 都可以依赖本模块，runner 不能依赖
 * commands（方向相反），因此推导落在这个无依赖的纯模块里。
 *
 * 规则：
 * - ready 是粘性的：只有 confirmTrial 能进入，确认后不因后续编辑自动
 *   退出（重新分析/重画试画把状态归零由 startAnalysis/redrawTrial
 *   显式做）。
 * - 任一步 failed → needs_attention。
 * - 四步全部 done（且无 failed 步）→ review（待确认）：样本确认只是
 *   confirmTrial 的前置门槛，不再是状态门槛——四步跑完分析就已经
 *   结束，停在 analyzing 是界面对创作者撒谎。
 * - 其余（步未跑完/被中断）为 analyzing。
 */
export function deriveStyleStatus(style: {
	status: StyleStatus | string
	steps: Record<string, { state: string }>
}): StyleStatus {
	if (style.status === 'ready') return 'ready'
	const steps = Object.values(style.steps)
	if (steps.some((step) => step.state === 'failed')) return 'needs_attention'
	if (steps.every((step) => step.state === 'done')) return 'review'
	return 'analyzing'
}
