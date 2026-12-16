import type { ReactNode } from 'react'
import styles from './ReadingColumn.module.css'

export type ReadingWidth = 720 | 760 | 820 | 880 | 'board' | 'form'

export interface ReadingColumnProps {
	width?: ReadingWidth
	fillHeight?: boolean
	className?: string
	testId?: string
	children?: ReactNode
}

const readingWidthClass: Record<ReadingWidth, string> = {
	720: styles.w720,
	760: styles.w760,
	820: styles.w820,
	880: styles.w880,
	board: styles.wBoard,
	form: styles.form,
}

/** 阅读与看板居中；设置表单从导航旁开始，避免切换到供应商时左缘跳动。 */
export function ReadingColumn({
	width = 820,
	fillHeight = false,
	className,
	testId,
	children,
}: ReadingColumnProps) {
	const classes = [
		styles.column,
		readingWidthClass[width],
		fillHeight ? styles.fillHeight : undefined,
		className,
	]
		.filter(Boolean)
		.join(' ')

	return (
		<div
			className={classes}
			data-reading-width={String(width)}
			data-testid={testId}
		>
			{children}
		</div>
	)
}
