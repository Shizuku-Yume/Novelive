import { GripVertical, type LucideIcon, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { IconButton } from '../../components/Button'
import { scoped } from '../../i18n'
import styles from './ImportPage.module.css'
import { fileName } from './wizard'

const t = scoped('import')

export interface SourceFileItem {
	path: string
	icon: LucideIcon
	tag: string
}

interface DragState {
	/** 正在拖动的条目原始索引 */
	fromIndex: number
	/** 当前实时落点索引 */
	toIndex: number
	/** 拖动条目的垂直位移（像素） */
	offsetY: number
	/** 拖动条目与相邻行间距之和（用于其余行平滑让位） */
	rowStride: number
	/** 松手落位阶段：拖动行平滑滑到目标精确像素位，随后同帧撤掉 transform 并提交顺序（零弹跳） */
	settling: boolean
}

interface DragSession {
	pointerId: number
	fromIndex: number
	toIndex: number
	startY: number
	activated: boolean
	/** 拖动开始瞬间每一行在视口中的中线 Y 坐标 */
	centers: number[]
	rowStride: number
	minOffsetY: number
	maxOffsetY: number
	rowEl: HTMLLIElement
}

const DRAG_THRESHOLD_PX = 4
const SETTLE_MS = 150

/**
 * 原文文件列表（支持多文件零弹跳丝滑拖动排序）：
 * - 基于 Pointer Events + Pointer Capture，彻底避免 HTML5 native DnD 与外部文件拖入区的冲突。
 * - 拖动中仅对让位的兄弟行启用 transform 过渡；松手后先让拖动行 150ms 平滑落入目标精确槽位，
 *   再在同一帧清除 transform（无过渡）并提交新顺序，完全消除松手弹跳。
 * - 按 Esc 随时取消拖动；拖动手柄同时支持方向键（↑/↓）微调顺序。
 */
export function SortableSourceList({
	items,
	disabled,
	onReorder,
	onRemove,
}: {
	items: readonly SourceFileItem[]
	disabled?: boolean
	onReorder(fromIndex: number, toIndex: number): void
	onRemove(path: string): void
}) {
	const [drag, setDrag] = useState<DragState>()
	const rowRefs = useRef<(HTMLLIElement | null)[]>([])
	const sessionRef = useRef<DragSession | null>(null)
	const settleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
		undefined,
	)
	const sortable = items.length > 1 && !disabled

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== 'Escape' || !sessionRef.current) return
			const session = sessionRef.current
			sessionRef.current = null
			try {
				if (session.rowEl.hasPointerCapture(session.pointerId)) {
					session.rowEl.releasePointerCapture(session.pointerId)
				}
			} catch {
				// 捕获已释放时忽略
			}
			setDrag(undefined)
		}
		window.addEventListener('keydown', onKeyDown)
		return () => {
			window.removeEventListener('keydown', onKeyDown)
			clearTimeout(settleTimer.current)
		}
	}, [])

	const finishDrag = (commit: boolean) => {
		const session = sessionRef.current
		if (!session) return
		sessionRef.current = null
		try {
			if (session.rowEl.hasPointerCapture(session.pointerId)) {
				session.rowEl.releasePointerCapture(session.pointerId)
			}
		} catch {
			// 捕获已释放时忽略
		}
		const { activated, fromIndex, toIndex, rowStride } = session
		if (!activated) {
			setDrag(undefined)
			return
		}
		const targetIndex = commit ? toIndex : fromIndex
		const targetOffsetY = (targetIndex - fromIndex) * rowStride
		setDrag({
			fromIndex,
			toIndex: targetIndex,
			offsetY: targetOffsetY,
			rowStride,
			settling: true,
		})
		clearTimeout(settleTimer.current)
		settleTimer.current = setTimeout(() => {
			settleTimer.current = undefined
			setDrag(undefined)
			if (commit && fromIndex !== targetIndex) {
				onReorder(fromIndex, targetIndex)
			}
		}, SETTLE_MS)
	}

	const startPointer = (
		index: number,
		event: React.PointerEvent<HTMLLIElement>,
	) => {
		if (!sortable || event.button !== 0 || drag?.settling) return
		// 点击移除按钮时不触发拖动
		if ((event.target as HTMLElement).closest('button[data-remove-btn="true"]'))
			return
		const rowEl = rowRefs.current[index]
		if (!rowEl) return
		const rects = items.map((_, i) =>
			rowRefs.current[i]?.getBoundingClientRect(),
		)
		if (rects.some((rect) => !rect)) return
		const validRects = rects as DOMRect[]
		const centers = validRects.map((rect) => rect.top + rect.height / 2)
		const firstRect = validRects[0]
		const lastRect = validRects[validRects.length - 1]
		const selfRect = validRects[index]
		const nextRect = validRects[index + 1]
		const prevRect = validRects[index - 1]
		const rowStride = nextRect
			? nextRect.top - selfRect.top
			: prevRect
				? selfRect.top - prevRect.top
				: selfRect.height + 8

		sessionRef.current = {
			pointerId: event.pointerId,
			fromIndex: index,
			toIndex: index,
			startY: event.clientY,
			activated: false,
			centers,
			rowStride,
			minOffsetY: firstRect.top - selfRect.top - 12,
			maxOffsetY: lastRect.bottom - selfRect.bottom + 12,
			rowEl,
		}
		try {
			rowEl.setPointerCapture(event.pointerId)
		} catch {
			// 某些无头环境不支持 pointer capture，仍允许正常移动
		}
	}

	const movePointer = (event: React.PointerEvent<HTMLLIElement>) => {
		const session = sessionRef.current
		if (!session || session.pointerId !== event.pointerId) return
		const rawDy = event.clientY - session.startY
		if (!session.activated) {
			if (Math.abs(rawDy) < DRAG_THRESHOLD_PX) return
			session.activated = true
		}
		event.preventDefault()
		const offsetY = Math.max(
			session.minOffsetY,
			Math.min(session.maxOffsetY, rawDy),
		)
		const draggedCenter = session.centers[session.fromIndex] + offsetY
		let nextIndex = session.fromIndex
		if (offsetY > 0) {
			for (let i = session.fromIndex + 1; i < session.centers.length; i++) {
				if (draggedCenter > session.centers[i]) nextIndex = i
				else break
			}
		} else if (offsetY < 0) {
			for (let i = session.fromIndex - 1; i >= 0; i--) {
				if (draggedCenter < session.centers[i]) nextIndex = i
				else break
			}
		}
		session.toIndex = nextIndex
		setDrag({
			fromIndex: session.fromIndex,
			toIndex: nextIndex,
			offsetY,
			rowStride: session.rowStride,
			settling: false,
		})
	}

	const getRowStyle = (index: number): React.CSSProperties | undefined => {
		if (!drag) return undefined
		if (index === drag.fromIndex) {
			const scale = drag.settling ? 1 : 1.012
			return {
				transform: `translate3d(0, ${drag.offsetY}px, 0) scale(${scale})`,
				zIndex: 10,
			}
		}
		if (
			drag.fromIndex < drag.toIndex &&
			index > drag.fromIndex &&
			index <= drag.toIndex
		) {
			return { transform: `translate3d(0, ${-drag.rowStride}px, 0)` }
		}
		if (
			drag.fromIndex > drag.toIndex &&
			index >= drag.toIndex &&
			index < drag.fromIndex
		) {
			return { transform: `translate3d(0, ${drag.rowStride}px, 0)` }
		}
		return { transform: 'translate3d(0, 0, 0)' }
	}

	return (
		<div className={styles.filesWrap}>
			{items.length > 1 && (
				<div className={styles.filesHeader}>
					<span className={styles.filesHint}>
						{t('共 {{count}} 份原文 · 上下拖动条目可调整合并顺序', {
							count: items.length,
						})}
					</span>
				</div>
			)}
			<ol
				className={`${styles.files} ${drag ? styles.filesDragging : ''}`}
				aria-label={t('已选原文列表')}
			>
				{items.map((item, index) => {
					const Icon = item.icon
					const isDragged = drag?.fromIndex === index
					const isSettling = isDragged && drag.settling
					const visualOrder = (() => {
						if (!drag) return index + 1
						if (index === drag.fromIndex) return drag.toIndex + 1
						if (
							drag.fromIndex < drag.toIndex &&
							index > drag.fromIndex &&
							index <= drag.toIndex
						)
							return index
						if (
							drag.fromIndex > drag.toIndex &&
							index >= drag.toIndex &&
							index < drag.fromIndex
						)
							return index + 2
						return index + 1
					})()
					return (
						<li
							key={item.path}
							ref={(el) => {
								rowRefs.current[index] = el
							}}
							className={`${styles.fileRow} ${sortable ? styles.fileRowSortable : ''} ${isDragged ? styles.fileRowDragging : ''} ${isSettling ? styles.fileRowSettling : ''}`}
							style={getRowStyle(index)}
							onPointerDown={(event) => startPointer(index, event)}
							onPointerMove={movePointer}
							onPointerUp={() => finishDrag(true)}
							onPointerCancel={() => finishDrag(false)}
						>
							{items.length > 1 && (
								<>
									<button
										type="button"
										className={styles.dragHandle}
										disabled={disabled}
										aria-label={t('拖动调整《{{name}}》顺序（方向键可微调）', {
											name: fileName(item.path),
										})}
										onKeyDown={(event) => {
											if (disabled) return
											if (event.key === 'ArrowUp' && index > 0) {
												event.preventDefault()
												onReorder(index, index - 1)
											} else if (
												event.key === 'ArrowDown' &&
												index < items.length - 1
											) {
												event.preventDefault()
												onReorder(index, index + 1)
											}
										}}
									>
										<GripVertical
											aria-hidden="true"
											size={15}
											strokeWidth={1.8}
										/>
									</button>
									<span className={styles.fileOrder} aria-hidden="true">
										{String(visualOrder).padStart(2, '0')}
									</span>
								</>
							)}
							<Icon
								aria-hidden="true"
								size={18}
								strokeWidth={1.8}
								className={styles.fileIcon}
							/>
							<span className={styles.fileName} title={item.path}>
								{fileName(item.path)}
							</span>
							<span className={`label-caps label-caps-zh ${styles.fileTag}`}>
								{item.tag}
							</span>
							<IconButton
								data-remove-btn="true"
								icon={X}
								label={t('移除 {{value}}', { value: fileName(item.path) })}
								size={26}
								iconSize={13}
								disabled={disabled}
								className={styles.fileRemoveBtn}
								onClick={() => onRemove(item.path)}
							/>
						</li>
					)
				})}
			</ol>
		</div>
	)
}
