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
	const [pos, setPos] = useState<{
		x: number
		y: number
		below: boolean
	} | null>(null)
	const ref = useRef<HTMLSpanElement>(null)
	const tipRef = useRef<HTMLSpanElement>(null)

	const show = () => {
		const rect = ref.current?.getBoundingClientRect()
		if (!rect) return
		const below = rect.top < 44
		setPos({
			x: rect.left + rect.width / 2,
			y: below ? rect.bottom + 8 : rect.top - 8,
			below,
		})
	}

	useEffect(() => {
		if (!pos) return
		const onKey = (event: KeyboardEvent) => {
			if (event.key === 'Escape') setPos(null)
		}
		window.addEventListener('keydown', onKey)
		return () => window.removeEventListener('keydown', onKey)
	}, [pos])

	useLayoutEffect(() => {
		if (!pos || !tipRef.current || text.length === 0) return
		const half = tipRef.current.offsetWidth / 2
		const minX = 12 + half
		const maxX = window.innerWidth - 12 - half
		const clamped =
			minX > maxX
				? window.innerWidth / 2
				: Math.max(minX, Math.min(maxX, pos.x))
		tipRef.current.style.left = `${clamped}px`
	}, [pos, text])

	const triggerProps: HTMLAttributes<HTMLSpanElement> = {
		onMouseEnter: show,
		onMouseLeave: () => setPos(null),
		onFocus: show,
		onBlur: () => setPos(null),
	}

	return (
		<span
			ref={ref}
			style={{ display: 'inline-flex' }}
			aria-describedby={pos ? id : undefined}
			{...triggerProps}
		>
			{children}
			{pos
				? createPortal(
						<span
							ref={tipRef}
							role="tooltip"
							id={id}
							className={styles.tipShell}
							data-below={pos.below}
							style={{ left: pos.x, top: pos.y }}
						>
							<span className={styles.tipBubble}>{text}</span>
						</span>,
						document.body,
					)
				: null}
		</span>
	)
}
