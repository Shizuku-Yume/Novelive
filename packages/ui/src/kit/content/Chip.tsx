import type { CSSProperties, ReactNode } from 'react'
import styles from './Chip.module.css'

export function Chip({
	children,
	active,
	onClick,
	className,
	style,
	'aria-expanded': ariaExpanded,
	'aria-pressed': ariaPressed,
}: {
	children: ReactNode
	active?: boolean
	onClick?: () => void
	className?: string
	style?: CSSProperties
	'aria-expanded'?: boolean
	'aria-pressed'?: boolean
}) {
	const classes = [
		styles.chip,
		active && styles.chipActive,
		onClick && styles.chipInteractive,
		className,
	]
		.filter(Boolean)
		.join(' ')
	if (onClick) {
		return (
			<button
				type="button"
				onClick={onClick}
				className={classes}
				style={style}
				aria-expanded={ariaExpanded}
				aria-pressed={ariaPressed}
			>
				{children}
			</button>
		)
	}
	return (
		<span className={classes} style={style}>
			{children}
		</span>
	)
}
