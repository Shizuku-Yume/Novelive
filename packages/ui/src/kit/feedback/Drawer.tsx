import { X } from 'lucide-react'
import { type ReactNode, type RefObject, useEffect, useId } from 'react'
import { createPortal } from 'react-dom'
import { scoped } from '../../i18n'
import { IconButton } from '../controls/IconButton'
import { ScrollArea } from '../layout/ScrollArea'
import { usePresence, useRetained } from '../motion/Motion'
import styles from './Drawer.module.css'

const t = scoped('kit')

/** 侧滑抽屉：覆盖层与流内侧栏共用同一套壳、标题与滚动实现。 */
export type DrawerMode = 'overlay' | 'inline'

export interface DrawerProps {
	open: boolean
	title: string
	subtitle?: string
	onClose: () => void
	children: ReactNode
	mode?: DrawerMode
	headerLead?: ReactNode
	headerExtra?: ReactNode
	footer?: ReactNode
	viewportRef?: RefObject<HTMLDivElement | null>
	closeOnScrim?: boolean
	closeLabel?: string
	closeTestId?: string
	className?: string
	testId?: string
	[attribute: `data-${string}`]: string | undefined
}

export function Drawer({
	open,
	title,
	subtitle,
	onClose,
	children,
	mode = 'overlay',
	headerLead,
	headerExtra,
	footer,
	viewportRef,
	closeOnScrim = true,
	closeLabel = t('关闭'),
	closeTestId,
	className,
	testId,
	...dataAttributes
}: DrawerProps) {
	const { mounted, state } = usePresence(open)
	const shown = useRetained(
		{ title, subtitle, children, headerLead, headerExtra, footer },
		open,
	)
	const headingId = useId()

	useEffect(() => {
		if (!open) return
		const onKey = (event: KeyboardEvent) => {
			if (event.key === 'Escape') {
				event.stopPropagation()
				onClose()
			}
		}
		window.addEventListener('keydown', onKey)
		return () => window.removeEventListener('keydown', onKey)
	}, [open, onClose])

	if (!mounted) return null

	const panelClass = [
		styles.drawer,
		mode === 'inline' ? styles.drawerInline : null,
		state === 'enter' ? styles.drawerEnter : styles.drawerExit,
		className,
	]
		.filter(Boolean)
		.join(' ')
	const header = (
		<div className={styles.drawerHeader}>
			{shown.headerLead}
			<div className={styles.drawerTitleGroup}>
				<h2 id={headingId} className={`headline ${styles.drawerTitle}`}>
					{shown.title}
				</h2>
				{shown.subtitle ? (
					<p className={styles.drawerSubtitle}>{shown.subtitle}</p>
				) : null}
			</div>
			{shown.headerExtra}
			<IconButton
				icon={X}
				label={closeLabel}
				data-testid={closeTestId}
				onClick={onClose}
			/>
		</div>
	)
	const body = (
		<ScrollArea className={styles.drawerScroll} viewportRef={viewportRef}>
			{shown.children}
		</ScrollArea>
	)
	const footerNode = shown.footer ? (
		<div className={styles.drawerFooter}>{shown.footer}</div>
	) : null
	const panelContent = (
		<>
			{header}
			{body}
			{footerNode}
		</>
	)
	const panel =
		mode === 'overlay' ? (
			<div
				{...dataAttributes}
				role="dialog"
				aria-modal="true"
				aria-labelledby={headingId}
				data-mode={mode}
				data-testid={testId}
				className={panelClass}
			>
				{panelContent}
			</div>
		) : (
			<aside
				{...dataAttributes}
				aria-labelledby={headingId}
				data-mode={mode}
				data-testid={testId}
				className={panelClass}
			>
				{panelContent}
			</aside>
		)

	if (mode === 'inline') return panel

	return createPortal(
		<div className={styles.drawerRoot}>
			<div
				aria-hidden="true"
				className={`${styles.drawerScrim} ${state === 'enter' ? styles.drawerScrimEnter : styles.drawerScrimExit}`}
				onClick={closeOnScrim ? onClose : undefined}
			/>
			{panel}
		</div>,
		document.body,
	)
}
