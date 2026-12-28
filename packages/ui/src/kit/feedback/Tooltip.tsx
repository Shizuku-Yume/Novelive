import {
	type HTMLAttributes,
	type ReactNode,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from 'react'
import { createPortal } from 'react-dom'
import styles from './Tooltip.module.css'

/** 悬浮提示（简短说明放这里，不放界面正文）。
    外层定位壳只负责 fixed 定位与 translate，内层 span 负责 fade-up 入场动画，二者严格分离。 */
export function Tooltip({
	text,
	children,
}: {
	text: string
	children: ReactNode
}) {
	const id = useId()
	const [open, setOpen] = useState(false)
	const ref = useRef<HTMLSpanElement>(null)
	const tipRef = useRef<HTMLSpanElement>(null)

	useEffect(() => {
		if (!open) return
		const onKey = (event: KeyboardEvent) => {
			if (event.key === 'Escape') setOpen(false)
		}
		window.addEventListener('keydown', onKey)
		return () => window.removeEventListener('keydown', onKey)
	}, [open])

	useLayoutEffect(() => {
		const tip = tipRef.current
		const trigger = ref.current
		if (!open || !tip || !trigger || !text) return
		const place = () => {
			const rect = trigger.getBoundingClientRect()
			const { width, height } = tip.getBoundingClientRect()
			const half = width / 2
			const center = rect.left + rect.width / 2
			const left = Math.max(
				12 + half,
				Math.min(window.innerWidth - 12 - half, center),
			)
			const below =
				rect.top < height + 8 && window.innerHeight - rect.bottom > rect.top
			const top = below ? rect.bottom + 8 : rect.top - height - 8
			tip.style.left = `${left}px`
			tip.style.top = `${Math.max(12, Math.min(window.innerHeight - height - 12, top))}px`
		}
		place()
		window.addEventListener('resize', place)
		return () => window.removeEventListener('resize', place)
	}, [open, text])

	const triggerProps: HTMLAttributes<HTMLSpanElement> = {
		onMouseEnter: () => setOpen(true),
		onMouseLeave: () => setOpen(false),
		onFocus: () => setOpen(true),
		onBlur: () => setOpen(false),
	}

	return (
		<span
			ref={ref}
			style={{ display: 'inline-flex' }}
			aria-describedby={open && text ? id : undefined}
			{...triggerProps}
		>
			{children}
			{open && text
				? createPortal(
						<span
							ref={tipRef}
							role="tooltip"
							id={id}
							className={styles.tipShell}
						>
							<span className={styles.tipBubble}>{text}</span>
						</span>,
						document.body,
					)
				: null}
		</span>
	)
}
