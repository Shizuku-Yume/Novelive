import type { LucideIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { Spinner } from '../controls/Button'
import styles from './StatusTag.module.css'

export type StatusTagTone =
	| 'neutral'
	| 'active'
	| 'success'
	| 'warning'
	| 'error'
export type StatusTagSize = 'sm' | 'md'

export interface StatusTagProps {
	tone?: StatusTagTone
	size?: StatusTagSize
	icon?: LucideIcon
	busy?: boolean
	children: ReactNode
	className?: string
	testId?: string
}

const toneClassMap: Record<StatusTagTone, string> = {
	neutral: styles.toneNeutral,
	active: styles.toneActive,
	success: styles.toneSuccess,
	warning: styles.toneWarning,
	error: styles.toneError,
}

export function StatusTag({
	tone = 'neutral',
	size = 'md',
	icon: Icon,
	busy = false,
	children,
	className,
	testId,
}: StatusTagProps) {
	const iconSize = size === 'sm' ? 11 : 13
	const sizeClass = size === 'sm' ? styles.sizeSm : styles.sizeMd

	return (
		<span
			className={[styles.tag, toneClassMap[tone], sizeClass, className]
				.filter(Boolean)
				.join(' ')}
			data-tone={tone}
			data-size={size}
			data-testid={testId}
		>
			{busy ? (
				<Spinner size={iconSize} />
			) : Icon ? (
				<Icon size={iconSize} strokeWidth={1.8} aria-hidden="true" />
			) : null}
			<span>{children}</span>
		</span>
	)
}
