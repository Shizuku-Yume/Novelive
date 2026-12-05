import type { LucideIcon } from 'lucide-react'
import { Ellipsis } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ScrollArea } from '../../components'
import { usePresence } from '../../components/Motion'
import { scoped } from '../../i18n'
import styles from './OverflowMenu.module.css'

const t = scoped('bible')

export type OverflowItem = {
	label: string
	icon?: LucideIcon
	disabled?: boolean
	testId?: string
	onSelect(): void
}

/**
 * 设定集页头 ⋯ 溢出菜单：玻璃面板浮层，触发钮与菜单项都带稳定
 * data-testid（共享 Dropdown 不暴露 testid 钩子，而 e2e 契约要求
 * `bible-overflow-menu` / `bible-confirm-batch-*` 可点）。交互与
 * components/Dropdown 对齐：外点关闭、Esc 关闭并回焦、方向键遍历。
 */
export function OverflowMenu({
	items,
	testId,
}: {
	items: OverflowItem[]
	testId?: string
}) {
	const [open, setOpen] = useState(false)
	const [position, setPosition] = useState({ top: 0, right: 0, maxHeight: 0 })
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
		menu.current?.querySelector<HTMLButtonElement>('button')?.focus()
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
				className={styles.trigger}
				data-testid={testId}
				aria-label={t('更多操作')}
				title={t('更多操作')}
				aria-haspopup="menu"
				aria-expanded={open}
				onClick={() => {
					const rect = button.current?.getBoundingClientRect()
					if (rect)
						setPosition({
							top: rect.bottom + 6,
							right: window.innerWidth - rect.right,
							maxHeight: window.innerHeight - rect.bottom - 18,
						})
					setOpen((value) => !value)
				}}
			>
				<Ellipsis size={16} strokeWidth={1.8} aria-hidden="true" />
			</button>
			{mounted &&
				createPortal(
					<div
						ref={menu}
						role="menu"
						aria-label={t('更多操作')}
						className={`glass-panel ${styles.menu}`}
						data-state={state}
						style={{ top: position.top, right: position.right }}
					>
						<ScrollArea viewportStyle={{ maxHeight: position.maxHeight }}>
							{items.map(
								({
									label,
									icon: Icon,
									disabled,
									testId: itemTestId,
									onSelect,
								}) => (
									<button
										key={label}
										type="button"
										role="menuitem"
										disabled={disabled}
										data-testid={itemTestId}
										className={`nl-dropdown-item ${styles.item}`}
										onClick={() => {
											setOpen(false)
											onSelect()
										}}
									>
										{Icon && (
											<Icon size={15} strokeWidth={1.8} aria-hidden="true" />
										)}
										{label}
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
