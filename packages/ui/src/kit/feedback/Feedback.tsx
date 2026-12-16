import { ChevronDown, type LucideIcon, X } from 'lucide-react'
import type { AnchorHTMLAttributes, CSSProperties, ReactNode } from 'react'
import { useState } from 'react'
import { Link } from 'react-router-dom'
import type { HumanizedError } from '../../format/errors'
import { scoped } from '../../i18n'
import { Collapse } from '../content/Collapse'
import {
	Button,
	type ButtonVariant,
	buttonClasses,
	Spinner,
} from '../controls/Button'
import { IconButton } from '../controls/IconButton'
import { ScrollArea } from '../layout/ScrollArea'
import { useDelayedVisible } from '../motion/Motion'
import { Banner } from './Banner'
import detailsStyles from './Details.module.css'
import styles from './ErrorNotice.module.css'
import loadingStateStyles from './LoadingState.module.css'

const t = scoped('kit')

/** 路由链接渲染成与 Button 完全一致的按钮（共用变体与尺寸类） */
export function ButtonLink({
	variant = 'secondary',
	size,
	icon: Icon,
	to,
	className,
	children,
	...rest
}: Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href' | 'children'> & {
	variant?: ButtonVariant
	size?: 'sm'
	icon?: LucideIcon
	to: string
	children?: ReactNode
}) {
	return (
		<Link {...rest} to={to} className={buttonClasses(variant, size, className)}>
			{Icon && <Icon size={16} strokeWidth={1.8} aria-hidden="true" />}
			{children}
		</Link>
	)
}

/** 默认收起的「详细信息」折叠区：mono 正文，溢出时用 ScrollArea 而非原生滚动条 */
export function Details({
	summary,
	children,
	open,
	onToggle,
	size = 'default',
	className,
	testId,
}: {
	summary?: ReactNode
	children: ReactNode
	open?: boolean
	onToggle?: (open: boolean) => void
	size?: 'default' | 'compact'
	className?: string
	/** 锚到折叠按钮（toggle）上：e2e 点击/断言都用它。 */
	testId?: string
}) {
	const [innerOpen, setInnerOpen] = useState(false)
	const expanded = open ?? innerOpen
	const toggle = () => {
		const next = !expanded
		setInnerOpen(next)
		onToggle?.(next)
	}
	return (
		<div
			className={[detailsStyles.details, className].filter(Boolean).join(' ')}
			data-size={size}
		>
			<button
				type="button"
				className={detailsStyles.detailsToggle}
				aria-expanded={expanded}
				data-testid={testId}
				onClick={toggle}
			>
				<span>{summary ?? t('详细信息')}</span>
				<ChevronDown
					className="nl-chevron"
					data-open={expanded}
					size={14}
					strokeWidth={1.8}
					aria-hidden="true"
				/>
			</button>
			<Collapse open={expanded}>
				<ScrollArea className={detailsStyles.detailsScroll}>
					<div className={detailsStyles.detailsBody}>{children}</div>
				</ScrollArea>
			</Collapse>
		</div>
	)
}

/** 统一错误展示：error Banner + 可选重试 / 关闭 + 原始 detail 收进折叠的「详细信息」 */
export function ErrorNotice({
	error,
	message,
	hint,
	detail,
	onRetry,
	retryLabel,
	onDismiss,
	dismissLabel,
	className,
	style,
}: {
	error?: HumanizedError
	message?: string
	hint?: string
	detail?: string
	/** 重试是一等操作：只在点了会重新执行失败动作时传。 */
	onRetry?: () => void
	retryLabel?: string
	/** 关闭是一等操作：只把这条提示从界面上撤下时用，不能拿重试槽冒充。 */
	onDismiss?: () => void
	dismissLabel?: string
	className?: string
	style?: CSSProperties
}) {
	const text = error?.message ?? message ?? ''
	const hintText = error?.hint ?? hint
	const detailText = error?.detail ?? detail
	const showRetry = onRetry !== undefined
	return (
		<div
			role="alert"
			className={[styles.notice, className].filter(Boolean).join(' ')}
			style={style}
		>
			<Banner
				kind="error"
				action={
					showRetry || onDismiss ? (
						<>
							{showRetry ? (
								<Button variant="ghost" onClick={onRetry}>
									{retryLabel ?? t('重试')}
								</Button>
							) : null}
							{onDismiss ? (
								<IconButton
									icon={X}
									size="sm"
									label={dismissLabel ?? t('关闭')}
									onClick={onDismiss}
								/>
							) : null}
						</>
					) : undefined
				}
			>
				<span className={styles.noticeText}>
					{text}
					{hintText ? (
						<span className={styles.noticeHint}>{hintText}</span>
					) : null}
				</span>
			</Banner>
			{detailText ? (
				<Details>
					<pre className={styles.noticeDetail}>{detailText}</pre>
				</Details>
			) : null}
		</div>
	)
}

/** 统一加载态：细线 Spinner + 文案；默认延迟 150ms 显示，避免本地快速 IPC 的闪屏 */
export function LoadingState({
	text,
	delay = 150,
	className,
	style,
}: {
	text?: string
	/** 延迟显示的毫秒数；0 表示立即显示。默认 150ms */
	delay?: number
	className?: string
	style?: CSSProperties
}) {
	const visible = useDelayedVisible(delay)
	if (!visible) return null
	return (
		<p
			role="status"
			className={[loadingStateStyles.loading, className]
				.filter(Boolean)
				.join(' ')}
			style={style}
		>
			<Spinner size={16} />
			<span>{text ?? t('正在加载')}</span>
		</p>
	)
}
