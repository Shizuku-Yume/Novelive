import { GripVertical } from 'lucide-react'
import {
	type CSSProperties,
	type KeyboardEvent,
	type ReactNode,
	type PointerEvent as ReactPointerEvent,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from 'react'
import { scoped } from '../../i18n'
import sortableDragHandleStyles from './SortableDragHandle.module.css'
import styles from './SortableList.module.css'

const t = scoped('kit')
const DRAG_THRESHOLD_PX = 4

export interface SortableItemContext {
	readonly index: number
	readonly dragging: boolean
	readonly grabbed: boolean
	readonly handleProps: Record<string, unknown>
}

export interface SortableListProps<T> {
	items: readonly T[]
	getId: (item: T) => string
	onReorder: (nextItems: T[], fromIndex: number, toIndex: number) => void
	renderItem: (item: T, ctx: SortableItemContext) => ReactNode
	ariaLabel?: string
	disabled?: boolean
	className?: string
	itemClassName?: string
	testId?: string
}

export interface SortableDragHandleProps {
	label?: string
	disabled?: boolean
	className?: string
	[key: string]: unknown
}

/** 统一排序抓手按钮：透传 handleProps，提供 GripVertical 图标与键盘焦点环 */
export function SortableDragHandle({
	label,
	disabled,
	className,
	...handleProps
}: SortableDragHandleProps) {
	const ariaLabel = label ?? t('拖动排序')
	return (
		<button
			type="button"
			aria-label={ariaLabel}
			title={ariaLabel}
			disabled={disabled}
			{...handleProps}
			className={[sortableDragHandleStyles.handle, className]
				.filter(Boolean)
				.join(' ')}
		>
			<GripVertical size={15} strokeWidth={1.8} aria-hidden="true" />
		</button>
	)
}

interface MeasuredRect {
	readonly id: string
	readonly index: number
	readonly top: number
	readonly height: number
	readonly mid: number
}

interface ActiveSortState {
	readonly mode: 'pointer' | 'keyboard'
	readonly id: string
	readonly fromIndex: number
	readonly overIndex: number
	readonly pitch: number
}

function moveItem<T>(
	items: readonly T[],
	fromIndex: number,
	toIndex: number,
): T[] {
	const next = items.slice()
	const [moved] = next.splice(fromIndex, 1)
	next.splice(toIndex, 0, moved)
	return next
}

function computePitch(
	rects: readonly MeasuredRect[],
	fromIndex: number,
): number {
	const current = rects[fromIndex]
	if (!current) return 0
	if (fromIndex + 1 < rects.length) {
		return rects[fromIndex + 1].top - current.top
	}
	if (fromIndex > 0) {
		return current.top - rects[fromIndex - 1].top
	}
	return current.height
}

/** 稳定键可排序列表：支持指针拖拽（含落点线与邻项平滑让位）与键盘重排 */
export function SortableList<T>({
	items,
	getId,
	onReorder,
	renderItem,
	ariaLabel,
	disabled = false,
	className,
	itemClassName,
	testId,
}: SortableListProps<T>) {
	const listRef = useRef<HTMLUListElement>(null)
	const itemNodesRef = useRef<Map<string, HTMLLIElement>>(new Map())
	const [activeSort, setActiveSort] = useState<ActiveSortState | null>(null)
	const [announcement, setAnnouncement] = useState('')
	const pendingFocusIdRef = useRef<string | null>(null)

	// 保持最新 items / onReorder 给 window 指针监听使用
	const itemsRef = useRef(items)
	itemsRef.current = items
	const onReorderRef = useRef(onReorder)
	onReorderRef.current = onReorder
	const getIdRef = useRef(getId)
	getIdRef.current = getId

	const pointerSessionRef = useRef<{
		id: string
		fromIndex: number
		overIndex: number
		startY: number
		pitch: number
		activated: boolean
		rects: MeasuredRect[]
	} | null>(null)

	const measureItems = useCallback((): MeasuredRect[] => {
		const list = itemsRef.current
		const rects: MeasuredRect[] = []
		for (let i = 0; i < list.length; i += 1) {
			const id = getIdRef.current(list[i])
			const node = itemNodesRef.current.get(id)
			if (!node) continue
			const rect = node.getBoundingClientRect()
			rects.push({
				id,
				index: i,
				top: rect.top,
				height: rect.height,
				mid: rect.top + rect.height / 2,
			})
		}
		return rects
	}, [])

	const clearPointerDrag = useCallback(() => {
		const session = pointerSessionRef.current
		if (session) {
			const node = itemNodesRef.current.get(session.id)
			node?.style.removeProperty('--drag-y')
			pointerSessionRef.current = null
		}
		setActiveSort((prev) => (prev?.mode === 'pointer' ? null : prev))
	}, [])

	useEffect(() => {
		if (disabled) {
			clearPointerDrag()
			setActiveSort(null)
		}
	}, [disabled, clearPointerDrag])

	// 键盘重排提交后将焦点保留在被移动条目的抓手上
	useLayoutEffect(() => {
		const focusId = pendingFocusIdRef.current
		if (!focusId) return
		pendingFocusIdRef.current = null
		const listEl = listRef.current
		if (!listEl) return
		const handles = listEl.querySelectorAll<HTMLElement>(
			'[data-sortable-handle]',
		)
		for (const handle of handles) {
			if (handle.dataset.sortableHandle === focusId) {
				handle.focus()
				break
			}
		}
	})

	const startPointerSession = useCallback(
		(id: string, index: number, event: ReactPointerEvent) => {
			if (disabled || event.button !== 0) return
			// 若处于键盘抓取态，先退出避免状态冲突
			setActiveSort(null)
			const rects = measureItems()
			const pitch = computePitch(rects, index)

			pointerSessionRef.current = {
				id,
				fromIndex: index,
				overIndex: index,
				startY: event.clientY,
				pitch,
				activated: false,
				rects,
			}

			const handlePointerMove = (moveEvent: PointerEvent) => {
				const session = pointerSessionRef.current
				if (!session) return
				const deltaY = moveEvent.clientY - session.startY
				if (!session.activated) {
					if (Math.abs(deltaY) < DRAG_THRESHOLD_PX) return
					session.activated = true
					setActiveSort({
						mode: 'pointer',
						id: session.id,
						fromIndex: session.fromIndex,
						overIndex: session.fromIndex,
						pitch: session.pitch,
					})
				}

				const draggedNode = itemNodesRef.current.get(session.id)
				draggedNode?.style.setProperty('--drag-y', `${deltaY}px`)

				const dragRect = session.rects[session.fromIndex]
				if (!dragRect) return
				const dragMid = dragRect.mid + deltaY

				let nextOver = session.fromIndex
				if (deltaY > 0) {
					for (
						let j = session.fromIndex + 1;
						j < session.rects.length;
						j += 1
					) {
						if (dragMid > session.rects[j].mid) {
							nextOver = j
						} else {
							break
						}
					}
				} else if (deltaY < 0) {
					for (let j = session.fromIndex - 1; j >= 0; j -= 1) {
						if (dragMid < session.rects[j].mid) {
							nextOver = j
						} else {
							break
						}
					}
				}

				if (nextOver !== session.overIndex) {
					session.overIndex = nextOver
					setActiveSort({
						mode: 'pointer',
						id: session.id,
						fromIndex: session.fromIndex,
						overIndex: nextOver,
						pitch: session.pitch,
					})
				}
			}

			const cleanupListeners = () => {
				window.removeEventListener('pointermove', handlePointerMove)
				window.removeEventListener('pointerup', handlePointerUp)
				window.removeEventListener('pointercancel', handlePointerCancel)
				window.removeEventListener('keydown', handleEscapeDuringDrag)
			}

			const handlePointerUp = () => {
				cleanupListeners()
				const session = pointerSessionRef.current
				if (!session) return
				const { activated, fromIndex, overIndex } = session
				clearPointerDrag()
				if (activated && overIndex !== fromIndex) {
					const nextItems = moveItem(itemsRef.current, fromIndex, overIndex)
					onReorderRef.current(nextItems, fromIndex, overIndex)
				}
			}

			const handlePointerCancel = () => {
				cleanupListeners()
				clearPointerDrag()
			}

			const handleEscapeDuringDrag = (keyEvent: globalThis.KeyboardEvent) => {
				if (keyEvent.key !== 'Escape') return
				keyEvent.preventDefault()
				cleanupListeners()
				clearPointerDrag()
			}

			window.addEventListener('pointermove', handlePointerMove, {
				passive: true,
			})
			window.addEventListener('pointerup', handlePointerUp)
			window.addEventListener('pointercancel', handlePointerCancel)
			window.addEventListener('keydown', handleEscapeDuringDrag)
		},
		[disabled, measureItems, clearPointerDrag],
	)

	const handleKeyDown = useCallback(
		(id: string, index: number, event: KeyboardEvent) => {
			if (disabled) return

			// 快捷键盘重排：Alt + ArrowUp / ArrowDown 直接移动一步
			if (
				event.altKey &&
				(event.key === 'ArrowUp' || event.key === 'ArrowDown')
			) {
				const delta = event.key === 'ArrowUp' ? -1 : 1
				const target = index + delta
				if (target < 0 || target >= items.length) return
				event.preventDefault()
				pendingFocusIdRef.current = id
				const nextItems = moveItem(items, index, target)
				onReorder(nextItems, index, target)
				setAnnouncement(`${target + 1} / ${items.length}`)
				return
			}

			const isKeyboardGrabbed =
				activeSort?.mode === 'keyboard' && activeSort.id === id

			if (event.key === ' ' || event.key === 'Enter') {
				event.preventDefault()
				if (!isKeyboardGrabbed) {
					const rects = measureItems()
					const pitch = computePitch(rects, index)
					setActiveSort({
						mode: 'keyboard',
						id,
						fromIndex: index,
						overIndex: index,
						pitch,
					})
					setAnnouncement(`${index + 1} / ${items.length}`)
				} else {
					const { fromIndex, overIndex } = activeSort
					setActiveSort(null)
					if (overIndex !== fromIndex) {
						pendingFocusIdRef.current = id
						const nextItems = moveItem(items, fromIndex, overIndex)
						onReorder(nextItems, fromIndex, overIndex)
					}
					setAnnouncement(`${overIndex + 1} / ${items.length}`)
				}
				return
			}

			if (!isKeyboardGrabbed) return

			if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
				event.preventDefault()
				const delta = event.key === 'ArrowUp' ? -1 : 1
				const nextOver = Math.max(
					0,
					Math.min(items.length - 1, activeSort.overIndex + delta),
				)
				if (nextOver !== activeSort.overIndex) {
					setActiveSort({ ...activeSort, overIndex: nextOver })
					setAnnouncement(`${nextOver + 1} / ${items.length}`)
				}
				return
			}

			if (event.key === 'Escape') {
				event.preventDefault()
				setActiveSort(null)
				setAnnouncement('')
			}
		},
		[disabled, items, activeSort, measureItems, onReorder],
	)

	const bindItemNode = useCallback(
		(id: string) => (node: HTMLLIElement | null) => {
			if (node) {
				itemNodesRef.current.set(id, node)
			} else {
				itemNodesRef.current.delete(id)
			}
		},
		[],
	)

	return (
		<>
			<ul
				ref={listRef}
				className={[styles.list, className].filter(Boolean).join(' ')}
				aria-label={ariaLabel}
				data-sorting={activeSort ? 'true' : 'false'}
				data-testid={testId}
			>
				{items.map((item, index) => {
					const id = getId(item)
					const isDraggingThis = activeSort?.id === id
					const isKeyboardGrabbed =
						isDraggingThis && activeSort.mode === 'keyboard'

					let shiftY = 0
					if (activeSort && !isDraggingThis) {
						const { fromIndex, overIndex, pitch } = activeSort
						if (
							fromIndex < overIndex &&
							index > fromIndex &&
							index <= overIndex
						) {
							shiftY = -pitch
						} else if (
							fromIndex > overIndex &&
							index >= overIndex &&
							index < fromIndex
						) {
							shiftY = pitch
						}
					}

					const showDropBefore =
						activeSort !== null &&
						activeSort.overIndex !== activeSort.fromIndex &&
						activeSort.overIndex < activeSort.fromIndex &&
						index === activeSort.overIndex

					const showDropAfter =
						activeSort !== null &&
						activeSort.overIndex !== activeSort.fromIndex &&
						activeSort.overIndex > activeSort.fromIndex &&
						index === activeSort.overIndex

					const itemStyle: CSSProperties | undefined = isKeyboardGrabbed
						? ({
								'--drag-y': `${(activeSort.overIndex - activeSort.fromIndex) * activeSort.pitch}px`,
							} as CSSProperties)
						: activeSort && !isDraggingThis
							? ({ '--shift-y': `${shiftY}px` } as CSSProperties)
							: undefined

					const handleProps: Record<string, unknown> = {
						onPointerDown: (e: ReactPointerEvent) =>
							startPointerSession(id, index, e),
						onKeyDown: (e: KeyboardEvent) => handleKeyDown(id, index, e),
						'aria-pressed': isKeyboardGrabbed,
						'aria-disabled': disabled || undefined,
						'data-sortable-handle': id,
						tabIndex: disabled ? -1 : 0,
					}

					return (
						<li
							key={id}
							ref={bindItemNode(id)}
							className={[
								styles.item,
								activeSort && !isDraggingThis && styles.itemShifting,
								isDraggingThis && styles.itemDragging,
								isKeyboardGrabbed && styles.itemGrabbed,
								itemClassName,
							]
								.filter(Boolean)
								.join(' ')}
							style={itemStyle}
							data-sortable-item={id}
							data-dragging={isDraggingThis ? 'true' : 'false'}
						>
							{showDropBefore ? (
								<div
									className={[styles.dropLine, styles.dropLineBefore].join(' ')}
									data-drop-position="before"
									aria-hidden="true"
								/>
							) : null}
							{renderItem(item, {
								index,
								dragging: isDraggingThis,
								grabbed: isKeyboardGrabbed,
								handleProps,
							})}
							{showDropAfter ? (
								<div
									className={[styles.dropLine, styles.dropLineAfter].join(' ')}
									data-drop-position="after"
									aria-hidden="true"
								/>
							) : null}
						</li>
					)
				})}
			</ul>
			<span className={styles.srOnly} aria-live="polite" aria-atomic="true">
				{announcement}
			</span>
		</>
	)
}
