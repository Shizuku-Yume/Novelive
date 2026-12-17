import { Maximize2, Minimize2, X } from 'lucide-react'
import {
	type ReactNode,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from 'react'
import { createPortal } from 'react-dom'
import { scoped } from '../../i18n'
import { Button } from '../controls/Button'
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
	onSwitchRole?: () => void
	switchingRole?: boolean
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

// 只记住主动调整的宽度：切换会话、最大化或暂时缩窄窗口都不改写偏好。
let preferredWidth: number | undefined

function ResizeHandle() {
	const [limits] = useState(() => {
		const css = getComputedStyle(document.documentElement)
		const px = (name: string) => Number.parseFloat(css.getPropertyValue(name))
		return {
			initial: px('--chat-width'),
			min: px('--pane-w-320'),
			max: px('--chat-max-content'),
			gap: px('--chat-gap'),
		}
	})
	const [desired, setDesired] = useState(preferredWidth ?? limits.initial)
	const [viewport, setViewport] = useState(window.innerWidth)
	const max = Math.max(0, Math.min(limits.max, viewport - 2 * limits.gap))
	const min = Math.min(limits.min, max)
	const clamp = (value: number) => Math.max(min, Math.min(max, value))
	const width = clamp(desired)
	const start = useRef(0)
	const resize = (value: number) => {
		const next = clamp(Math.round(value))
		if (next === width) return
		preferredWidth = next
		setDesired(next)
	}

	useLayoutEffect(() => {
		const onResize = () => setViewport(window.innerWidth)
		window.addEventListener('resize', onResize)
		return () => window.removeEventListener('resize', onResize)
	}, [])

	// 选区工具、播放器操作区及剧本编辑区也通过该变量避开浮层。
	useLayoutEffect(() => {
		const root = document.documentElement.style
		const original = root.getPropertyValue('--chat-width')
		root.setProperty('--chat-width', `${width}px`)
		return () => {
			root.setProperty('--chat-width', original)
		}
	}, [width])

	return (
		<hr
			className={styles.resize}
			aria-label={t('调整会话宽度')}
			aria-orientation="vertical"
			aria-valuemin={min}
			aria-valuemax={max}
			aria-valuenow={width}
			tabIndex={0}
			onPointerDown={(event) => {
				if (!event.isPrimary || event.button !== 0) return
				event.preventDefault()
				start.current = width + event.clientX
				event.currentTarget.setPointerCapture(event.pointerId)
			}}
			onPointerMove={(event) => {
				if (event.currentTarget.hasPointerCapture(event.pointerId))
					resize(start.current - event.clientX)
			}}
			onKeyDown={(event) => {
				switch (event.key) {
					case 'ArrowLeft':
						resize(width + 16)
						break
					case 'ArrowRight':
						resize(width - 16)
						break
					case 'Home':
						resize(min)
						break
					case 'End':
						resize(max)
						break
					default:
						return
				}
				event.preventDefault()
				event.stopPropagation()
			}}
		/>
	)
}

/** 右侧会话面板：默认 392px 可调宽 不透明实底浮层（同侧栏 sunken 材质，圆角外无遮罩），
    最大化铺满同一底色且内容限宽 --chat-max-content 居中；
    translateX 边缘滑入/滑出（--dur-sheet 进 / --dur-exit 出），Esc 关闭。 */
export function ChatPanel({
	open,
	maximized = false,
	onMaximizeChange,
	onClose,
	role,
	onSwitchRole,
	switchingRole,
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
			onSwitchRole,
			switchingRole,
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
	const avatar = shown.role && (
		<RoleAvatar role={shown.role} size="md" decorative />
	)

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
			{!contained && !shown.maximized && <ResizeHandle />}
			<header className={styles.header}>
				{avatar && shown.onSwitchRole ? (
					<Button
						variant="unstyled"
						className={styles.roleSwitch}
						aria-label={t('切换角色')}
						aria-pressed={shown.switchingRole}
						title={t('切换角色')}
						onClick={shown.onSwitchRole}
					>
						{avatar}
					</Button>
				) : (
					avatar
				)}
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
