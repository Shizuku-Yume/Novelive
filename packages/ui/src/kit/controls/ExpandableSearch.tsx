import { Search, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { scoped } from '../../i18n'
import styles from './ExpandableSearch.module.css'
import { IconButton } from './IconButton'

const t = scoped('kit')

/**
 * 展开式搜索（v8 唯一搜索形态）：超过 20 条的列表在页头放这枚图标，
 * 点击后原位展开为 240px 无边框输入条；Ctrl/Cmd+F 或 Ctrl/Cmd+K 同效。
 * Escape：有内容先清空，无内容收起并把焦点还给触发钮。
 */
export function ExpandableSearch({
	value,
	onChange,
	placeholder,
	ariaLabel,
	shortcut = true,
	open,
	onOpenChange,
	size = 'md',
	className,
	testId,
}: {
	value: string
	onChange: (value: string) => void
	placeholder?: string
	ariaLabel?: string
	/** 挂 Ctrl/Cmd+F·K 全局快捷键（默认开）。多个搜索同屏时只给主列表开。 */
	shortcut?: boolean
	open?: boolean
	onOpenChange?: (open: boolean) => void
	size?: 'md' | 'header'
	className?: string
	testId?: string
}) {
	const [innerOpen, setInnerOpen] = useState(false)
	const isOpen = open ?? innerOpen
	const triggerRef = useRef<HTMLButtonElement | null>(null)
	const returnFocusRef = useRef(false)
	const inputRef = useRef<HTMLInputElement | null>(null)
	const label = ariaLabel ?? t('搜索')
	const openRef = useRef(open)
	openRef.current = open
	const onOpenChangeRef = useRef(onOpenChange)
	onOpenChangeRef.current = onOpenChange

	const setOpen = (next: boolean) => {
		if (openRef.current === undefined) setInnerOpen(next)
		onOpenChangeRef.current?.(next)
	}
	const closeSearch = () => {
		if (value) onChange('')
		returnFocusRef.current = true
		setOpen(false)
	}

	// 展开后聚焦输入框；收起时（Escape/关闭钮）等触发钮重新挂载后把焦点还给它
	useEffect(() => {
		if (isOpen) {
			inputRef.current?.focus()
		} else if (returnFocusRef.current) {
			returnFocusRef.current = false
			triggerRef.current?.focus()
		}
	}, [isOpen])

	// Ctrl/Cmd+F·K：浏览器自带检索被接管，原位打开本条搜索
	useEffect(() => {
		if (!shortcut) return
		const onKey = (event: KeyboardEvent) => {
			if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey)
				return
			const key = event.key.toLowerCase()
			if (key !== 'f' && key !== 'k') return
			event.preventDefault()
			if (openRef.current === undefined) setInnerOpen(true)
			onOpenChangeRef.current?.(true)
		}
		window.addEventListener('keydown', onKey)
		return () => window.removeEventListener('keydown', onKey)
	}, [shortcut])

	return (
		<span
			className={[styles.search, isOpen && styles.open, className]
				.filter(Boolean)
				.join(' ')}
		>
			{isOpen ? (
				<>
					<span className={styles.leading} aria-hidden="true">
						<Search size={15} strokeWidth={1.8} />
					</span>
					<input
						ref={inputRef}
						type="search"
						className={styles.input}
						value={value}
						placeholder={placeholder ?? label}
						aria-label={label}
						data-testid={testId ? `${testId}-input` : undefined}
						onChange={(event) => onChange(event.target.value)}
						onKeyDown={(event) => {
							if (event.key !== 'Escape') return
							event.stopPropagation()
							if (value) onChange('')
							else closeSearch()
						}}
					/>
					<IconButton
						icon={X}
						label={t('关闭搜索')}
						size="sm"
						data-testid={testId ? `${testId}-close` : undefined}
						onClick={closeSearch}
					/>
				</>
			) : (
				<IconButton
					ref={triggerRef}
					icon={Search}
					label={label}
					size={size === 'header' ? 'header' : 'md'}
					data-testid={testId}
					onClick={() => setOpen(true)}
				/>
			)}
		</span>
	)
}
