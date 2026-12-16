import { ChevronRight } from 'lucide-react'
import type { ReactNode } from 'react'
import type { CrewRoleId } from '../media/crewRoles'
import { RoleAvatar } from '../media/RoleAvatar'
import styles from './NoticeGroup.module.css'
import noticeRowStyles from './NoticeRow.module.css'

export interface NoticeGroupProps {
	/** 28px 作品封面（如 <WorkCover size="notice" ... />） */
	cover?: ReactNode
	/** 作品名 */
	title: ReactNode
	/** 待处理数展示（如 "2 待处理" 或 "2"），非空时以 --color-error 强调 */
	pendingLabel?: ReactNode
	/** 未处理通知行（<NoticeRow />） */
	children?: ReactNode
	/** 已处理折叠区标题（如 "已处理 · 2"），与 resolvedChildren 同时提供时显示折叠区 */
	resolvedLabel?: ReactNode
	/** 已处理通知行（<NoticeRow />） */
	resolvedChildren?: ReactNode
	/** 已处理折叠区是否默认展开，默认 false */
	defaultResolvedOpen?: boolean
	className?: string
	testId?: string
}

export interface NoticeRowProps {
	/** 24px 成员头像（RoleAvatar size="sm" decorative） */
	role?: CrewRoleId
	/** 自定义前置图标/头像（若传入则替代 role） */
	leading?: ReactNode
	/** 事项说明（最多两行，悬停可看全文） */
	title: string
	/** 相对时间（右侧等宽数字） */
	time?: ReactNode
	/** 未读状态（微调字重 500，无状态圆点） */
	unread?: boolean
	/** 已处理弱化态 */
	resolved?: boolean
	onClick?: () => void
	className?: string
	testId?: string
}

/**
 * 通知浮层中的单作品分组：组头为封面 + 作品名 + 待处理数，
 * 未处理行直列、已处理行折叠在组尾；组间与页头之间以 hairline 分隔。
 */
export function NoticeGroup({
	cover,
	title,
	pendingLabel,
	children,
	resolvedLabel,
	resolvedChildren,
	defaultResolvedOpen = false,
	className,
	testId,
}: NoticeGroupProps) {
	return (
		<section
			className={[styles.group, className].filter(Boolean).join(' ')}
			data-testid={testId}
		>
			<div className={styles.head}>
				{cover ? <span className={styles.cover}>{cover}</span> : null}
				<span className={styles.title}>{title}</span>
				{pendingLabel ? (
					<span className={styles.pending}>{pendingLabel}</span>
				) : null}
			</div>
			{children ? <div className={styles.rows}>{children}</div> : null}
			{resolvedChildren ? (
				<details className={styles.resolved} open={defaultResolvedOpen}>
					<summary className={styles.resolvedSummary}>
						<ChevronRight
							className={styles.chevron}
							size={14}
							strokeWidth={1.8}
							aria-hidden="true"
						/>
						<span className={styles.resolvedLabel}>{resolvedLabel}</span>
					</summary>
					<div className={styles.rows}>{resolvedChildren}</div>
				</details>
			) : null}
		</section>
	)
}

/**
 * 单条通知行：头像/前导、事项说明、相对时间。
 * 传 onClick 时渲染为 <button>；无卡片框、无描边、无状态圆点。
 */
export function NoticeRow({
	role,
	leading,
	title,
	time,
	unread = false,
	resolved = false,
	onClick,
	className,
	testId,
}: NoticeRowProps) {
	const classes = [
		noticeRowStyles.row,
		onClick && noticeRowStyles.interactive,
		unread && noticeRowStyles.unread,
		resolved && noticeRowStyles.resolved,
		className,
	]
		.filter(Boolean)
		.join(' ')
	const lead =
		leading ?? (role ? <RoleAvatar role={role} size="sm" decorative /> : null)
	const content = (
		<>
			{lead ? <span className={noticeRowStyles.lead}>{lead}</span> : null}
			<span className={noticeRowStyles.rowTitle} title={title}>
				{title}
			</span>
			{time ? <span className={noticeRowStyles.time}>{time}</span> : null}
		</>
	)
	if (onClick) {
		return (
			<button
				type="button"
				className={classes}
				onClick={onClick}
				data-testid={testId}
			>
				{content}
			</button>
		)
	}
	return (
		<div className={classes} data-testid={testId}>
			{content}
		</div>
	)
}
