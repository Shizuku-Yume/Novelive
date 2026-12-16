import { ChevronLeft } from 'lucide-react'
import type { ReactNode } from 'react'
import { scoped } from '../../i18n'
import { IconButton } from '../controls/IconButton'
import styles from './CompactHeader.module.css'

const t = scoped('kit')

export interface CompactHeaderProps {
	title: ReactNode
	titleLabel?: string
	context?: ReactNode
	onBack?: () => void
	backLabel?: string
	tabs?: ReactNode
	actions?: ReactNode
	className?: string
	testId?: string
}

/** T2 工作台紧凑页头：固定 64px，二级页提供 36×36 返回按钮。 */
export function CompactHeader({
	title,
	titleLabel,
	context,
	onBack,
	backLabel,
	tabs,
	actions,
	className,
	testId,
}: CompactHeaderProps) {
	return (
		<header
			className={className ? `${styles.header} ${className}` : styles.header}
			data-testid={testId}
		>
			{onBack ? (
				<IconButton
					icon={ChevronLeft}
					label={backLabel ?? t('返回')}
					size="header"
					onClick={onBack}
				/>
			) : null}
			<h1 className={styles.title} aria-label={titleLabel}>
				{title}
			</h1>
			{context ? <div className={styles.context}>{context}</div> : null}
			<div className={styles.spacer} aria-hidden="true" />
			{tabs ? <div className={styles.tabs}>{tabs}</div> : null}
			{actions ? <div className={styles.actions}>{actions}</div> : null}
		</header>
	)
}
