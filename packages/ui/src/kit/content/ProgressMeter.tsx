import type { CSSProperties } from 'react'
import styles from './ProgressMeter.module.css'

export type ProgressMeterSize = 'md' | 'sm'
export type ProgressMeterTone =
	| 'accent'
	| 'success'
	| 'warning'
	| 'danger'
	| 'muted'

const toneClass: Record<ProgressMeterTone, string | undefined> = {
	accent: undefined,
	success: styles.toneSuccess,
	warning: styles.toneWarning,
	danger: styles.toneDanger,
	muted: undefined, // muted 仅对不定态生效，走全局 progress-indeterminate-muted
}

/** 进度计：value/max 给出真实比例；value 缺省（或 indeterminate=true）
    时不定态——省略 aria-valuenow（ARIA progressbar 语义上这就是 indeterminate，
    绝不谎报一个百分比），视觉上是 32% 短段往复滑动 */
export function ProgressMeter({
	value,
	max = 1,
	indeterminate,
	size = 'md',
	tone = 'accent',
	active,
	ariaLabel,
	className,
}: {
	/** 已完成量；undefined = 进度未知的不定态（不显示虚构百分比） */
	value?: number
	/** value 的满量程，默认 1（即 value 直接是 0..1 比例） */
	max?: number
	indeterminate?: boolean
	size?: ProgressMeterSize
	/** muted：仅对不定态生效，填充降为变体色，用于密集列表场景 */
	tone?: ProgressMeterTone
	/** determinate 时的扫光（progress-sheen 全局类） */
	active?: boolean
	ariaLabel?: string
	className?: string
}) {
	const isIndeterminate = indeterminate ?? value === undefined
	const ratio = isIndeterminate
		? undefined
		: Math.max(0, Math.min(1, (value ?? 0) / (max || 1)))
	const percent = ratio === undefined ? undefined : Math.round(ratio * 100)
	// 不定态/扫光走 base.css 的全局类（progress-indeterminate / -muted / -sheen）：
	// 宽度与底色由全局规则声明，不挂 styles.fill，避免同级类依赖打包顺序；
	// determinate 才用模块 fill + --meter-ratio 位移（translateX，禁止动画 width）。
	const fillClass = isIndeterminate
		? [
				'progress-indeterminate',
				tone === 'muted' && 'progress-indeterminate-muted',
			]
				.filter(Boolean)
				.join(' ')
		: [
				styles.fill,
				tone !== 'muted' && toneClass[tone],
				active && 'progress-sheen',
			]
				.filter(Boolean)
				.join(' ')
	return (
		<div
			className={[styles.track, size === 'sm' && styles.trackSm, className]
				.filter(Boolean)
				.join(' ')}
			role="progressbar"
			aria-label={ariaLabel}
			aria-valuemin={0}
			aria-valuemax={100}
			aria-valuenow={percent}
		>
			<div
				className={fillClass}
				style={
					ratio === undefined
						? undefined
						: ({ '--meter-ratio': ratio } as CSSProperties)
				}
			/>
		</div>
	)
}
