import type { ReactNode } from 'react'
import styles from './TileGrid.module.css'

export type TileGridCell =
	| 'expression'
	| 'portrait'
	| 'scene'
	| 'look'
	| 'style'
	| 'redraw'

export type TileGridGap = 'sm' | 'md' | 'lg'

export type TileGridProps = {
	/** 列宽取对应 --tile-* 图格宽；缺省用 --tile-grid-cell（120px）。 */
	cell?: TileGridCell
	gap?: TileGridGap
	className?: string
	testId?: string
	children?: ReactNode
}

/** 图格网格：repeat(auto-fill) + 固定列宽，列数随窗口增加而不拉伸单格。 */
export function TileGrid({
	cell,
	gap = 'md',
	className,
	testId,
	children,
}: TileGridProps) {
	return (
		<div
			className={[styles.grid, className].filter(Boolean).join(' ')}
			data-cell={cell}
			data-gap={gap}
			data-testid={testId}
		>
			{children}
		</div>
	)
}
