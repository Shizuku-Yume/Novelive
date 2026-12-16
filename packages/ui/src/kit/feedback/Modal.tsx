import { X } from 'lucide-react'
import { type ReactNode, useEffect, useId, useRef } from 'react'
import { createPortal } from 'react-dom'
import { scoped } from '../../i18n'
import { IconButton } from '../controls/IconButton'
import { ScrollArea } from '../layout/ScrollArea'
import { usePresence, useRetained } from '../motion/Motion'
import styles from './Modal.module.css'

const t = scoped('kit')

export interface ModalProps {
	open: boolean
	title: string
	onClose: () => void
	children: ReactNode
	footer?: ReactNode
	size?: 'confirm' | 'compact' | 'input' | 'default' | 'wide' | 'picker'
	closeDisabled?: boolean
	testId?: string
}

export function Modal({
	open,
	title,
	onClose,
	children,
	footer,
	size = 'default',
	closeDisabled = false,
	testId,
}: ModalProps) {
	const { mounted, state } = usePresence(open)
	const shown = useRetained({ title, children, footer, size }, open)
	const headingId = useId()

	const onCloseRef = useRef(onClose)
	onCloseRef.current = onClose

	useEffect(() => {
		if (!open) return
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== 'Escape' || event.defaultPrevented) return
			event.preventDefault()
			event.stopPropagation()
			if (!closeDisabled) onCloseRef.current()
		}
		window.addEventListener('keydown', onKey)
		return () => window.removeEventListener('keydown', onKey)
	}, [open, closeDisabled])

	if (!mounted) return null
	return createPortal(
		<div className={styles.overlay} data-state={state}>
			<div aria-hidden="true" className={styles.scrim} data-state={state} />
			<div
				role="dialog"
				aria-modal="true"
				aria-labelledby={headingId}
				className={styles.panel}
				data-state={state}
				data-testid={testId}
				data-size={shown.size}
			>
				<div className={styles.header}>
					<h2 id={headingId} className={`headline ${styles.title}`}>
						{shown.title}
					</h2>
					<IconButton
						icon={X}
						label={t('关闭')}
						disabled={closeDisabled}
						onClick={onClose}
					/>
				</div>
				{shown.size === 'picker' ? (
					<div className={styles.pickerBody}>{shown.children}</div>
				) : (
					<ScrollArea
						className={styles.scroll}
						viewportClassName={styles.viewport}
					>
						{shown.children}
					</ScrollArea>
				)}
				{shown.footer ? (
					<div className={styles.footer}>{shown.footer}</div>
				) : null}
			</div>
		</div>,
		document.body,
	)
}
