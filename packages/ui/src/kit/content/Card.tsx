import type { HTMLAttributes, KeyboardEvent, ReactNode } from 'react'
import styles from './Card.module.css'

export type CardPadding = 'default' | 'compact' | 'none'

/** 内容卡片：raised 底 + hairline + 微影 + --radius-card；
    padding 三档：default=--space-5(24px) / compact=--space-4 / none=0；
    interactive 或传入 onClick 时获得按钮语义与 hover 浮雕。 */
export function Card({
	padding = 'default',
	interactive,
	className,
	children,
	onClick,
	role,
	tabIndex,
	onKeyDown,
	...rest
}: HTMLAttributes<HTMLDivElement> & {
	padding?: CardPadding
	interactive?: boolean
	children?: ReactNode
}) {
	const padClass =
		padding === 'compact'
			? styles.padCompact
			: padding === 'none'
				? styles.padNone
				: styles.padDefault
	const isInteractive = Boolean(interactive || onClick)
	const classes = [
		styles.card,
		padClass,
		isInteractive && styles.interactive,
		className,
	]
		.filter(Boolean)
		.join(' ')
	if (!isInteractive) {
		const passthrough: HTMLAttributes<HTMLDivElement> = {
			role,
			tabIndex,
			onKeyDown,
		}
		return (
			<div {...rest} {...passthrough} className={classes}>
				{children}
			</div>
		)
	}
	const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (
			onClick &&
			(event.key === 'Enter' || event.key === ' ') &&
			event.target === event.currentTarget
		) {
			event.preventDefault()
			onClick(event as unknown as Parameters<NonNullable<typeof onClick>>[0])
		}
		onKeyDown?.(event)
	}
	const interaction: HTMLAttributes<HTMLDivElement> = {
		role: role ?? 'button',
		tabIndex: tabIndex ?? 0,
		onClick,
		onKeyDown: handleKeyDown,
	}
	return (
		<div {...rest} {...interaction} className={classes}>
			{children}
		</div>
	)
}
