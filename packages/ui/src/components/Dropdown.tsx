import type { LucideIcon } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import styles from './Dropdown.module.css'
import { usePresence } from './Motion'
import { ScrollArea } from './ScrollArea'

export interface DropdownItem {
	label: string
	icon?: LucideIcon
	danger?: boolean
	disabled?: boolean
	/** e2e 锚点：透传到菜单项按钮的 data-testid。 */
	testId?: string
	onSelect(): void
}

export function Dropdown({
	trigger,
	label,
	items,
	className,
	triggerTestId,
}: {
	trigger: ReactNode
	label: string
	items: DropdownItem[]
	className?: string
	/** e2e 锚点：透传到触发钮的 data-testid（多个同名「更多」并屏时区分宿主）。 */
	triggerTestId?: string
}) {
	const [open, setOpen] = useState(false)
	const [position, setPosition] = useState<{
		top?: number
		bottom?: number
		right: number
		maxHeight: number
	}>({ top: 0, right: 0, maxHeight: 0 })
	const button = useRef<HTMLButtonElement>(null)
	const menu = useRef<HTMLDivElement>(null)
	const { mounted, state } = usePresence(open, 140)

	useEffect(() => {
		if (!open) return
		const onPointer = (event: MouseEvent) => {
			const target = event.target as Node
			if (!button.current?.contains(target) && !menu.current?.contains(target))
				setOpen(false)
		}
		const onKey = (event: KeyboardEvent) => {
			const options = [
				...(menu.current?.querySelectorAll<HTMLButtonElement>(
					'button:not(:disabled)',
				) ?? []),
			]
			const index = options.indexOf(document.activeElement as HTMLButtonElement)
			const next = {
				ArrowDown: (index + 1) % options.length,
				ArrowUp: (index - 1 + options.length) % options.length,
				Home: 0,
				End: options.length - 1,
			}[event.key]
			if (event.key === 'Escape') {
				event.preventDefault()
				// 菜单打开时 Escape 只关菜单：Drawer/Modal 的 Escape-to-close 同样
				// 挂在 window 上——stopPropagation 挡不住同节点监听器，必须
				// stopImmediatePropagation，否则按一下 Escape 连宿主抽屉一起关掉。
				event.stopImmediatePropagation()
				setOpen(false)
				button.current?.focus()
				return
			}
			if (index === -1) return
			if (event.key === 'Tab') {
				button.current?.focus()
				setOpen(false)
				return
			}
			if (next !== undefined) {
				event.preventDefault()
				options[next].focus()
			}
		}
		const close = () => setOpen(false)
		const onScroll = (event: Event) => {
			if (!menu.current?.contains(event.target as Node)) close()
		}
		const onFocus = (event: FocusEvent) => {
			const target = event.target as Node
			if (!button.current?.contains(target) && !menu.current?.contains(target))
				setOpen(false)
		}
		document.addEventListener('mousedown', onPointer)
		document.addEventListener('focusin', onFocus)
		window.addEventListener('keydown', onKey, true)
		window.addEventListener('scroll', onScroll, true)
		window.addEventListener('resize', close)
		menu.current
			?.querySelector<HTMLButtonElement>('button:not(:disabled)')
			?.focus()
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
				aria-haspopup="menu"
				aria-expanded={open}
				data-testid={triggerTestId}
				onClick={() => {
					const rect = button.current?.getBoundingClientRect()
					if (rect) {
						const spaceBelow = window.innerHeight - rect.bottom - 18
						const spaceAbove = rect.top - 18
						const openUp = spaceBelow < 180 && spaceAbove > spaceBelow
						setPosition(
							openUp
								? {
										bottom: window.innerHeight - rect.top + 6,
										right: window.innerWidth - rect.right,
										maxHeight: Math.max(120, spaceAbove),
									}
								: {
										top: rect.bottom + 6,
										right: window.innerWidth - rect.right,
										maxHeight: Math.max(120, spaceBelow),
									},
						)
					}
					setOpen((value) => !value)
				}}
			>
				{trigger}
			</button>
			{mounted &&
				createPortal(
					<div
						ref={menu}
						role="menu"
						aria-label={label}
						className={`glass-panel ${styles.menu}`}
						data-state={state}
						style={{
							top: position.top,
							bottom: position.bottom,
							right: position.right,
						}}
					>
						<ScrollArea viewportStyle={{ maxHeight: position.maxHeight }}>
							{items.map(
								({
									label: text,
									icon: Icon,
									danger,
									disabled,
									testId,
									onSelect,
								}) => (
									<button
										key={text}
										type="button"
										role="menuitem"
										disabled={disabled}
										data-danger={danger}
										data-testid={testId}
										className={`nl-dropdown-item ${styles.item}`}
										onClick={() => {
											setOpen(false)
											onSelect()
										}}
									>
										{Icon && (
											<Icon size={15} strokeWidth={1.8} aria-hidden="true" />
										)}
										{text}
									</button>
								),
							)}
						</ScrollArea>
					</div>,
					document.body,
				)}
		</>
	)
}
