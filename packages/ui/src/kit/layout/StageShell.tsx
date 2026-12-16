import type { ReactNode } from 'react'
import styles from './StageShell.module.css'

export interface StageShellProps {
	contained?: boolean
	className?: string
	testId?: string
	children?: ReactNode
}

/** T3 舞台容器：默认全屏无顶栏无遮罩；contained 用于容器内预览。 */
export function StageShell({
	contained = false,
	className,
	testId,
	children,
}: StageShellProps) {
	const classes = [
		styles.stage,
		contained ? styles.contained : styles.fullscreen,
		className,
	]
		.filter(Boolean)
		.join(' ')

	return (
		<div
			className={classes}
			data-stage-mode={contained ? 'contained' : 'fullscreen'}
			data-testid={testId}
		>
			{children}
		</div>
	)
}
