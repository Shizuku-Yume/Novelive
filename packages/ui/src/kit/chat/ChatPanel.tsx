import { Maximize2, Minimize2, X } from 'lucide-react'
import { type ReactNode, useEffect, useId } from 'react'
import { createPortal } from 'react-dom'
import { scoped } from '../../i18n'
import { IconButton } from '../controls/IconButton'
import type { CrewRoleId } from '../media/crewRoles'
import { RoleAvatar } from '../media/RoleAvatar'
import { usePresence, useRetained } from '../motion/Motion'
import styles from './ChatPanel.module.css'

const t = scoped('kit')

export interface ChatPanelProps {
	open: boolean
	maximized?: boolean
	onMaximizeChange?: (maximized: boolean) => void
	onClose?: () => void
	role?: CrewRoleId
	title: ReactNode
	subtitle?: ReactNode
	headerExtra?: ReactNode
	/** 通常是 <Composer /> */
	footer?: ReactNode
	/** false = position:fixed 浮于视口右缘；true = absolute 收进内联预览容器 */
	contained?: boolean
	/** 覆盖 T3 舞台时顶距取 --chat-gap（否则让开 --titlebar-height） */
	overStage?: boolean
	closeLabel?: string
	maximizeLabel?: string
	restoreLabel?: string
	className?: string
	testId?: string
	/** 通常是 <MessageList /> */
	children?: ReactNode
}

/** 右侧会话面板：392px 不透明实底浮层（同侧栏 sunken 材质，圆角外无遮罩），
    最大化铺满同一底色且内容限宽 --chat-max-content 居中；
    translateX 边缘滑入/滑出（--dur-sheet 进 / --dur-exit 出），Esc 关闭。 */
export function ChatPanel({
	open,
	maximized = false,
	onMaximizeChange,
	onClose,
	role,
	title,
	subtitle,
	headerExtra,
	footer,
	contained = false,
	overStage = false,
	closeLabel,
	maximizeLabel,
	restoreLabel,
	className,
	testId,
	children,
}: ChatPanelProps) {
	const { mounted, state } = usePresence(open)
	const shown = useRetained(
		{
			role,
			title,
			subtitle,
			headerExtra,
			footer,
			children,
			maximized,
			overStage,
		},
		open,
	)
	const headingId = useId()

	useEffect(() => {
		if (!open || !onClose) return
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== 'Escape' || event.defaultPrevented) return
			// 顶层打开着模态框（如附件大图预览 Dialog / ConfirmDialog）时让模态框先收 Escape
			if (
				document.querySelector('[aria-modal="true"]:not([data-state="exit"])')
			)
				return
			event.preventDefault()
			onClose()
		}
		window.addEventListener('keydown', onKey)
		return () => window.removeEventListener('keydown', onKey)
	}, [open, onClose])

	if (!mounted) return null

	const panel = (
		<aside
			aria-labelledby={headingId}
			className={[
				styles.panel,
				contained ? styles.contained : null,
				state === 'enter' ? styles.enter : styles.exit,
				className,
			]
				.filter(Boolean)
				.join(' ')}
			data-maximized={shown.maximized ? 'true' : 'false'}
			data-over-stage={shown.overStage ? 'true' : 'false'}
			data-testid={testId}
		>
			<header className={styles.header}>
				{shown.role ? (
					<RoleAvatar role={shown.role} size="md" decorative />
				) : null}
				<h2 id={headingId} className={styles.title}>
					{shown.title}
				</h2>
				<div className={styles.headerActions}>
					{shown.headerExtra}
					{onMaximizeChange ? (
						<IconButton
							icon={shown.maximized ? Minimize2 : Maximize2}
							label={
								shown.maximized
									? (restoreLabel ?? t('还原'))
									: (maximizeLabel ?? t('最大化'))
							}
							onClick={() => onMaximizeChange(!shown.maximized)}
						/>
					) : null}
					{onClose ? (
						<IconButton
							icon={X}
							label={closeLabel ?? t('关闭')}
							onClick={onClose}
						/>
					) : null}
				</div>
				{shown.subtitle ? (
					<p
						className={styles.subtitle}
						title={
							typeof shown.subtitle === 'string' ? shown.subtitle : undefined
						}
					>
						{shown.subtitle}
					</p>
				) : null}
			</header>
			{shown.children}
			{shown.footer}
		</aside>
	)

	if (contained) return panel
	return createPortal(panel, document.body)
}
