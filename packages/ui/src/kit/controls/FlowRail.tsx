import { CircleAlert, CircleCheck } from 'lucide-react'
import { Fragment } from 'react'
import styles from './FlowRail.module.css'

export type FlowRailStatus =
	| 'done'
	| 'current'
	| 'attention'
	| 'upcoming'
	| 'skipped'

export interface FlowRailItem {
	id: string
	label: string
	status: FlowRailStatus
	onClick?: () => void
	disabled?: boolean
}

/**
 * 流程轨（制作台页头下）：横向步骤链，项间是 flex:1 的 1px 横向 hairline-strong
 * 连接线。done 挂灰色 circle-check、current 仅加粗并挂 aria-current="step"
 * （无滑动底色，与侧栏导航/SegmentedTabs 的 <SlidingIndicator> 区分开）、
 * attention 警示色、upcoming 安静灰、skipped 划线——全是安静文字态，没有点状指示。
 */
export function FlowRail({
	items,
	ariaLabel,
	className,
}: {
	items: readonly FlowRailItem[]
	ariaLabel?: string
	className?: string
}) {
	return (
		<nav
			className={['nl-scroll-hidden', styles.rail, className]
				.filter(Boolean)
				.join(' ')}
			aria-label={ariaLabel}
		>
			{items.map((item, index) => {
				const mark =
					item.status === 'done' ? (
						<CircleCheck size={13} strokeWidth={1.8} aria-hidden="true" />
					) : item.status === 'attention' ? (
						<CircleAlert size={13} strokeWidth={1.8} aria-hidden="true" />
					) : null
				const body = (
					<>
						{mark}
						{item.label}
					</>
				)
				return (
					<Fragment key={item.id}>
						{index > 0 ? <i className={styles.sep} aria-hidden="true" /> : null}
						{item.onClick ? (
							<button
								type="button"
								className={styles.step}
								data-status={item.status}
								aria-current={item.status === 'current' ? 'step' : undefined}
								disabled={item.disabled}
								onClick={item.onClick}
							>
								{body}
							</button>
						) : (
							<span
								className={styles.step}
								data-status={item.status}
								aria-current={item.status === 'current' ? 'step' : undefined}
							>
								{body}
							</span>
						)}
					</Fragment>
				)
			})}
		</nav>
	)
}
