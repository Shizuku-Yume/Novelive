import type { ReactNode } from 'react'
import styles from './TileActions.module.css'

export type TileActionsProps = {
	children: ReactNode
	className?: string
	testId?: string
}

/** 图块操作区：绝对定位于图格右下角，仅悬停/聚焦图格或自身时浮现。 */
export function TileActions({ children, className, testId }: TileActionsProps) {
	return (
		<div
			className={[styles.tileActions, className].filter(Boolean).join(' ')}
			data-testid={testId}
		>
			{children}
		</div>
	)
}
