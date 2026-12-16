import { useDelayedVisible } from '../motion/Motion'
import styles from './Skeleton.module.css'

const widths = {
	title: 'var(--pane-w-420)',
	tail: 'var(--reading-w-720)',
	tile: 'var(--tile-grid-cell)',
}
const heights = {
	title: 'var(--text-16)',
	caption: 'var(--text-10)',
	tile: 'var(--tile-grid-cell)',
}

/** 骨架屏（加载占位）；支持 delay 延迟显示，避免快速加载时的闪屏 */
export function Skeleton({
	width,
	height,
	radius = 'var(--radius-control)',
	delay = 0,
	className,
}: {
	width?: keyof typeof widths
	height?: keyof typeof heights
	radius?: string
	/** 延迟显示的毫秒数；0 表示立即显示（骨架常成组使用，延迟由调用方按需传入） */
	delay?: number
	className?: string
}) {
	const visible = useDelayedVisible(delay)
	if (!visible) return null
	return (
		<span
			className={[styles.skeleton, className].filter(Boolean).join(' ')}
			style={{
				width: width ? widths[width] : undefined,
				height: height ? heights[height] : undefined,
				borderRadius: radius,
			}}
		/>
	)
}
