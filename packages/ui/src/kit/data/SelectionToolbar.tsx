import { X } from 'lucide-react'
import {
	type CSSProperties,
	type ReactNode,
	useLayoutEffect,
	useRef,
	useState,
} from 'react'
import { createPortal } from 'react-dom'
import { scoped } from '../../i18n'
import { Button } from '../controls/Button'
import { usePresence, useRetained } from '../motion/Motion'
import styles from './SelectionToolbar.module.css'

const t = scoped('kit')
const VIEWPORT_MARGIN = 8
const ANCHOR_GAP = 8

export type SelectionToolbarMode = 'floating' | 'batch'

export interface SelectionToolbarProps {
	open: boolean
	mode?: SelectionToolbarMode
	x?: number
	y?: number
	count?: number
	countLabel?: ReactNode
	onClear?: () => void
	clearLabel?: string
	children?: ReactNode
	className?: string
	testId?: string
}

/** 选区/批量操作栏：'floating' 用于文本选区浮条，'batch' 用于列表多选批量操作 */
export function SelectionToolbar({
	open,
	mode = 'floating',
	x = 0,
	y = 0,
	count,
	countLabel,
	onClear,
	clearLabel,
	children,
	className,
	testId,
}: SelectionToolbarProps) {
	const { mounted, state } = usePresence(open)
	const retainedX = useRetained(x, open)
	const retainedY = useRetained(y, open)
	const retainedCount = useRetained(count, open)
	const retainedCountLabel = useRetained(countLabel, open)

	const surfaceRef = useRef<HTMLDivElement>(null)
	const [coords, setCoords] = useState<{ left: number; top: number }>({
		left: retainedX,
		top: retainedY,
	})

	useLayoutEffect(() => {
		if (!mounted || mode !== 'floating') return
		const el = surfaceRef.current
		if (!el) return
		const rect = el.getBoundingClientRect()
		const vw = window.innerWidth
		const vh = window.innerHeight

		const centeredLeft = retainedX - rect.width / 2
		const clampedLeft = Math.max(
			VIEWPORT_MARGIN,
			Math.min(vw - rect.width - VIEWPORT_MARGIN, centeredLeft),
		)

		const aboveTop = retainedY - rect.height - ANCHOR_GAP
		const clampedTop =
			aboveTop >= VIEWPORT_MARGIN
				? aboveTop
				: Math.max(
						VIEWPORT_MARGIN,
						Math.min(
							vh - rect.height - VIEWPORT_MARGIN,
							retainedY + ANCHOR_GAP,
						),
					)

		setCoords((prev) =>
			Math.abs(prev.left - clampedLeft) < 0.5 &&
			Math.abs(prev.top - clampedTop) < 0.5
				? prev
				: { left: Math.round(clampedLeft), top: Math.round(clampedTop) },
		)
	}, [mounted, mode, retainedX, retainedY])

	if (!mounted) return null

	if (mode === 'floating') {
		// 浮条使用视口坐标，避开会话时也不能被编辑区的滚动容器裁掉。
		return createPortal(
			<div
				className={styles.floatingAnchor}
				style={
					{
						'--sel-x': `${coords.left}px`,
						'--sel-y': `${coords.top}px`,
					} as CSSProperties
				}
				data-mode="floating"
				data-state={state}
				data-testid={testId}
			>
				<div
					ref={surfaceRef}
					role="toolbar"
					className={[styles.floatingSurface, className]
						.filter(Boolean)
						.join(' ')}
					data-state={state}
					onMouseDown={(e) => {
						// 保留页面文本选区直到操作按钮 onClick 触发
						if (e.target === e.currentTarget) e.preventDefault()
					}}
				>
					{children}
				</div>
			</div>,
			document.body,
		)
	}

	const countNode =
		retainedCountLabel !== undefined
			? retainedCountLabel
			: retainedCount !== undefined
				? t('已选 {{count}} 项', { count: retainedCount })
				: null

	return (
		<div
			role="toolbar"
			className={[styles.batchBar, className].filter(Boolean).join(' ')}
			data-mode="batch"
			data-state={state}
			data-testid={testId}
		>
			{countNode !== null ? (
				<span className={styles.count}>{countNode}</span>
			) : null}
			{children ? <div className={styles.actions}>{children}</div> : null}
			{onClear ? (
				<Button
					variant="ghost"
					size="sm"
					icon={X}
					onClick={onClear}
					className={styles.clearButton}
				>
					{clearLabel ?? t('取消')}
				</Button>
			) : null}
		</div>
	)
}
