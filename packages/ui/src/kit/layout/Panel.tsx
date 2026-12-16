import type { ReactNode } from 'react'
import styles from './Panel.module.css'

export interface PanelProps {
	children?: ReactNode
	className?: string
	testId?: string
}

/** T2 悬浮面板容器：承接多列 Pane，铺满剩余高度。 */
export function Panel({ children, className, testId }: PanelProps) {
	return (
		<div
			className={className ? `${styles.panel} ${className}` : styles.panel}
			data-testid={testId}
		>
			{children}
		</div>
	)
}
