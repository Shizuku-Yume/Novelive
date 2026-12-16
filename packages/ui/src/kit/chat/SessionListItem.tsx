import { ChevronRight } from 'lucide-react'
import type { ReactNode } from 'react'
import { useId, useState } from 'react'
import { scoped } from '../../i18n'
import { Collapse } from '../content/Collapse'
import { ProgressMeter } from '../content/ProgressMeter'
import { StatusTag, type StatusTagTone } from '../content/StatusTag'
import styles from './SessionListItem.module.css'

const t = scoped('kit')

export type SessionListItemTone = 'default' | 'warning' | 'error'

export interface SessionListItemProps {
	title: string
	subtitle?: string
	statusLabel?: string
	statusTone?: StatusTagTone
	status?: ReactNode
	currentAction?: string
	progress?: number
	/** 进度条粗细（px），默认 3；仅随 progress/progressActive 生效 */
	progressHeight?: number
	/** 有真实比例时给进度加扫光；缺省 progress 时单独传入即渲染不定态进度条 */
	progressActive?: boolean
	leading?: ReactNode
	active?: boolean
	tone?: SessionListItemTone
	collapsible?: boolean
	defaultExpanded?: boolean
	expanded?: boolean
	onExpandedChange?: (expanded: boolean) => void
	details?: ReactNode
	onClick?: () => void
	className?: string
	testId?: string
}

export function SessionListItem({
	title,
	subtitle,
	statusLabel,
	statusTone = 'neutral',
	status,
	currentAction,
	progress,
	progressHeight = 3,
	progressActive,
	leading,
	active = false,
	tone = 'default',
	collapsible = false,
	defaultExpanded = false,
	expanded,
	onExpandedChange,
	details,
	onClick,
	className,
	testId,
}: SessionListItemProps) {
	const [internalExpanded, setInternalExpanded] = useState(defaultExpanded)
	const isExpanded = expanded ?? internalExpanded
	const detailsId = useId()
	const hasDetails = collapsible && details !== undefined && details !== null

	const toggleExpanded = () => {
		const next = !isExpanded
		if (expanded === undefined) setInternalExpanded(next)
		onExpandedChange?.(next)
	}

	const toneClass = {
		default: undefined,
		warning: styles.toneWarning,
		error: styles.toneError,
	}[tone]

	const statusNode =
		status ??
		(statusLabel ? (
			<StatusTag size="sm" tone={statusTone}>
				{statusLabel}
			</StatusTag>
		) : null)

	const chevron = hasDetails && (
		<ChevronRight
			size={14}
			strokeWidth={1.8}
			className={styles.chevron}
			data-open={isExpanded ? 'true' : 'false'}
			aria-hidden="true"
		/>
	)
	const mainContent = (
		<>
			{leading && <span className={styles.leading}>{leading}</span>}
			<span className={styles.body}>
				<span className={styles.head}>
					<span className={styles.title}>{title}</span>
					{statusNode && <span className={styles.status}>{statusNode}</span>}
				</span>
				{currentAction && (
					<span className={styles.action} title={currentAction}>
						{currentAction}
					</span>
				)}
				{subtitle && (
					<span className={styles.subtitle} title={subtitle}>
						{subtitle}
					</span>
				)}
				{(progress !== undefined || progressActive) && (
					<span className={styles.progress}>
						<ProgressMeter
							value={progress}
							size={progressHeight <= 4 ? 'sm' : 'md'}
							active={progressActive}
							ariaLabel={title}
							tone="muted"
						/>
					</span>
				)}
			</span>
		</>
	)

	return (
		<div
			className={[
				styles.item,
				onClick ? 'hover-row' : undefined,
				toneClass,
				className,
			]
				.filter(Boolean)
				.join(' ')}
			data-active={active ? 'true' : 'false'}
			data-tone={tone}
			data-interactive={onClick ? 'true' : 'false'}
			data-testid={testId}
		>
			<div className={styles.row}>
				{!onClick && hasDetails ? (
					<button
						type="button"
						className={`${styles.main} ${styles.group} hover-row`}
						aria-expanded={isExpanded}
						aria-controls={detailsId}
						onClick={toggleExpanded}
					>
						{chevron}
						{mainContent}
					</button>
				) : onClick ? (
					<button
						type="button"
						className={styles.main}
						onClick={onClick}
						aria-current={active ? 'true' : undefined}
					>
						{mainContent}
					</button>
				) : (
					<div
						className={styles.main}
						aria-current={active ? 'true' : undefined}
					>
						{mainContent}
					</div>
				)}
				{onClick && hasDetails && (
					<button
						type="button"
						className={styles.toggle}
						aria-expanded={isExpanded}
						aria-controls={detailsId}
						aria-label={isExpanded ? t('收起详情') : t('展开详情')}
						onClick={toggleExpanded}
					>
						{chevron}
					</button>
				)}
			</div>
			{hasDetails && (
				<Collapse open={isExpanded}>
					<div id={detailsId} className={styles.details}>
						{details}
					</div>
				</Collapse>
			)}
		</div>
	)
}
