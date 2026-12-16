import type { KeyboardEvent, ReactNode } from 'react'
import styles from './ListRow.module.css'

/** 列表行：leading / title(+subtitle) / trailing / actions 四槽；
    actions 只在 hover、focus-within 时显现；interactive/onClick 给行点击语义 */
export function ListRow({
	leading,
	title,
	subtitle,
	trailing,
	actions,
	selected,
	interactive,
	disabled,
	onClick,
	className,
	testId,
}: {
	leading?: ReactNode
	title: ReactNode
	subtitle?: ReactNode
	trailing?: ReactNode
	actions?: ReactNode
	selected?: boolean
	interactive?: boolean
	disabled?: boolean
	onClick?: () => void
	className?: string
	testId?: string
}) {
	const isInteractive = Boolean((interactive || onClick) && !disabled)
	const classes = [
		styles.row,
		selected && styles.selected,
		isInteractive && styles.interactive,
		disabled && styles.disabled,
		className,
	]
		.filter(Boolean)
		.join(' ')
	const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (
			onClick &&
			(event.key === 'Enter' || event.key === ' ') &&
			event.target === event.currentTarget
		) {
			event.preventDefault()
			onClick()
		}
	}
	const interaction = isInteractive
		? {
				role: 'button' as const,
				tabIndex: 0,
				onClick,
				onKeyDown: handleKeyDown,
			}
		: {}
	return (
		<div
			className={classes}
			aria-disabled={disabled || undefined}
			data-testid={testId}
			{...interaction}
		>
			{leading && <span className={styles.leading}>{leading}</span>}
			<span className={styles.body}>
				<span className={styles.title}>{title}</span>
				{subtitle && <span className={styles.subtitle}>{subtitle}</span>}
			</span>
			{trailing && <span className={styles.trailing}>{trailing}</span>}
			{actions && <span className={styles.actions}>{actions}</span>}
		</div>
	)
}
