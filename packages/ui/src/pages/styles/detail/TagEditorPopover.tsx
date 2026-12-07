import {
	type ReactNode,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from 'react'
import { createPortal } from 'react-dom'
import { ScrollArea, usePresence } from '../../../components'
import styles from './TagEditorPopover.module.css'

type PopoverPosition = {
	left: number
	top?: number
	bottom?: number
	maxHeight: number
}

const popoverWidth = 300
const topMargin = 48
const bottomMargin = 16
const panelChromeHeight = 34
const preferredHeight = 320

function computePosition(rect: DOMRect): PopoverPosition {
	const left = Math.max(
		12,
		Math.min(rect.left, window.innerWidth - popoverWidth - 12),
	)
	const spaceBelow = window.innerHeight - rect.bottom - 6 - bottomMargin
	const spaceAbove = rect.top - 6 - topMargin
	if (spaceBelow < preferredHeight && spaceAbove > spaceBelow) {
		return {
			left,
			bottom: window.innerHeight - rect.top + 6,
			maxHeight: Math.max(120, spaceAbove - panelChromeHeight),
		}
	}
	return {
		left,
		top: rect.bottom + 6,
		maxHeight: Math.max(120, spaceBelow - panelChromeHeight),
	}
}

/**
 * 标签编辑弹层：共享 Dropdown 只支持菜单项列表（DropdownItem[]），装不下
 * 分类/性别/年龄段/彩色四组表单控件；这里按同一交互与视觉模式（fixed 定位、
 * glass-panel、usePresence 进退场、Esc/外点/滚动关闭）实现表单版弹层，
 * 触发元素是参考图下面的标签 Chip。
 */
export function TagEditorPopover({
	trigger,
	label,
	children,
	className,
	onOpen,
}: {
	trigger: ReactNode
	label: string
	/** 表单内容：调用方放 Field + CompactSelect 行；选择即生效（失焦自动保存语义）。 */
	children: (close: () => void) => ReactNode
	className?: string
	onOpen?: () => void
}) {
	const [open, setOpen] = useState(false)
	const [position, setPosition] = useState<PopoverPosition>({
		top: 0,
		left: 0,
		maxHeight: 280,
	})
	const button = useRef<HTMLButtonElement>(null)
	const menu = useRef<HTMLDivElement>(null)
	const { mounted, state } = usePresence(open, 140)

	useLayoutEffect(() => {
		if (!open) return
		const rect = button.current?.getBoundingClientRect()
		if (rect) setPosition(computePosition(rect))
	}, [open])

	useEffect(() => {
		if (!open) return
		const onPointer = (event: MouseEvent) => {
			if (
				menu.current?.contains(event.target as Node) ||
				button.current?.contains(event.target as Node)
			)
				return
			setOpen(false)
		}
		const onKey = (event: KeyboardEvent) => {
			if (event.key === 'Escape') {
				// 弹层打开时 Escape 只关弹层：Modal/ConfirmDialog 的 Escape-to-close 同样
				// 挂在 window 上——stopPropagation 挡不住同节点监听器，必须
				// stopImmediatePropagation，否则按一下 Escape 连宿主对话框一起关掉。
				event.stopImmediatePropagation()
				setOpen(false)
				button.current?.focus()
			}
		}
		const close = () => setOpen(false)
		const onScroll = (event: Event) => {
			if (!menu.current?.contains(event.target as Node)) close()
		}
		const onFocus = (event: FocusEvent) => {
			// 焦点移出弹层与触发按钮即关闭；表单控件间切换不关。
			if (
				menu.current?.contains(event.target as Node) ||
				button.current?.contains(event.target as Node)
			)
				return
			close()
		}
		document.addEventListener('mousedown', onPointer)
		document.addEventListener('focusin', onFocus)
		window.addEventListener('keydown', onKey, true)
		window.addEventListener('scroll', onScroll, true)
		window.addEventListener('resize', close)
		menu.current?.querySelector<HTMLSelectElement>('select')?.focus()
		return () => {
			document.removeEventListener('mousedown', onPointer)
			document.removeEventListener('focusin', onFocus)
			window.removeEventListener('keydown', onKey, true)
			window.removeEventListener('scroll', onScroll, true)
			window.removeEventListener('resize', close)
		}
	}, [open])

	return (
		<>
			<button
				ref={button}
				type="button"
				className={className}
				aria-label={label}
				title={label}
				aria-haspopup="dialog"
				aria-expanded={open}
				onClick={() => {
					const rect = button.current?.getBoundingClientRect()
					if (rect) setPosition(computePosition(rect))
					if (!open) onOpen?.()
					setOpen((value) => !value)
				}}
			>
				{trigger}
			</button>
			{mounted &&
				createPortal(
					<div
						ref={menu}
						role="dialog"
						aria-label={label}
						className={`glass-panel ${styles.panel}`}
						data-state={state}
						style={{
							left: position.left,
							...(position.top !== undefined ? { top: position.top } : {}),
							...(position.bottom !== undefined
								? { bottom: position.bottom }
								: {}),
						}}
					>
						<ScrollArea viewportStyle={{ maxHeight: position.maxHeight }}>
							{children(() => setOpen(false))}
						</ScrollArea>
					</div>,
					document.body,
				)}
		</>
	)
}
