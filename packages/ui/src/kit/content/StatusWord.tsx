import type { ReactNode } from 'react'
import styles from './StatusWord.module.css'

export type StatusWordTone =
	| 'neutral'
	| 'accent'
	| 'success'
	| 'warning'
	| 'danger'

const toneClass: Record<StatusWordTone, string> = {
	neutral: styles.neutral,
	accent: styles.accent,
	success: styles.success,
	warning: styles.warning,
	danger: styles.danger,
}

/** 状态小字：安静的一行 12px/500 文字，只用颜色表义，
    无 pill 底色、无圆点指示 */
export function StatusWord({
	children,
	tone = 'neutral',
	className,
}: {
	children: ReactNode
	tone?: StatusWordTone
	className?: string
}) {
	return (
		<span
			className={[styles.word, toneClass[tone], className]
				.filter(Boolean)
				.join(' ')}
			data-tone={tone}
		>
			{children}
		</span>
	)
}
