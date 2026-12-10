import type { LucideIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { ButtonLink } from './Feedback'
import styles from './Page.module.css'

/** 内容宽度档（DESIGN.md 内容宽度）：表单/设置 760、列表 960、多栏工作台 1200，
   工作台 `full` 占满；数值取自 tokens.css 的 --page-width-*。 */
export type PageWidth = 'form' | 'list' | 'workbench' | 'full'

/** 非 full 页面共用同一只外容器（工作台宽度 + 页边距），页头/标题的左缘
   在所有页面间对齐；form/list 只收窄内容体，不移动外缘。 */
const bodyWidth: Partial<Record<PageWidth, string>> = {
	form: 'var(--page-width-form)',
	list: 'var(--page-width-list)',
}

export function Page({
	title,
	eyebrow,
	subtitle,
	actions,
	actionsNote,
	width = 'list',
	compactHeader = false,
	children,
}: {
	title: ReactNode
	eyebrow?: ReactNode
	subtitle?: ReactNode
	actions?: ReactNode
	/** 操作区下方在正常文档流中占位的提示（不推挤页头标题与操作按钮的对齐） */
	actionsNote?: ReactNode
	width?: PageWidth
	/** 工作台紧凑头部：64px 单行标题栏（配 width="full" 的满幅工作台，如设定集），
	   省略 eyebrow/subtitle 的纵向堆叠，标题收窄为 --text-20 */
	compactHeader?: boolean
	children?: ReactNode
}) {
	const header = (
		<header className={compactHeader ? styles.headerCompact : styles.header}>
			<div className={styles.heading}>
				{eyebrow && !compactHeader && (
					<div className={`label-caps label-caps-zh ${styles.eyebrow}`}>
						{eyebrow}
					</div>
				)}
				<h1
					className={`${compactHeader ? 'headline' : 'display'} ${styles.title}`}
				>
					{title}
				</h1>
				{subtitle && !compactHeader && (
					<div className={styles.subtitle}>{subtitle}</div>
				)}
			</div>
			{actions && <div className={styles.actions}>{actions}</div>}
		</header>
	)
	return (
		<section
			className={[
				styles.page,
				width === 'full' ? styles.pageFull : '',
				compactHeader ? styles.pageCompact : '',
			]
				.filter(Boolean)
				.join(' ')}
		>
			{actionsNote && !compactHeader ? (
				<div className={styles.headerGroup}>
					{header}
					<div className={styles.actionsNote}>{actionsNote}</div>
				</div>
			) : (
				header
			)}
			<div
				className={[
					styles.body,
					width === 'form' ? styles.bodyForm : '',
				]
					.filter(Boolean)
					.join(' ')}
				style={bodyWidth[width] ? { maxWidth: bodyWidth[width] } : undefined}
			>
				{children}
			</div>
		</section>
	)
}

export function EmptyState({
	icon: Icon,
	text,
	title,
	card,
	actions,
}: {
	icon: LucideIcon
	text: string
	title?: string
	card?: boolean
	actions?: ReactNode
}) {
	return (
		<div
			className={card ? `${styles.empty} ${styles.emptyCard}` : styles.empty}
		>
			<span className={styles.icon}>
				<Icon aria-hidden="true" size={28} strokeWidth={1.8} />
			</span>
			{title && <h2 className="headline">{title}</h2>}
			<p>{text}</p>
			{actions && <div className={styles.emptyActions}>{actions}</div>}
		</div>
	)
}

export function PageAction({
	icon,
	to,
	children,
}: {
	icon: LucideIcon
	to: string
	children: ReactNode
}) {
	return (
		<ButtonLink variant="primary" icon={icon} to={to}>
			{children}
		</ButtonLink>
	)
}
