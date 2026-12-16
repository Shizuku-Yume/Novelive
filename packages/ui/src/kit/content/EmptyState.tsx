import type { LucideIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import styles from './EmptyState.module.css'

/** 局部空态默认只留上下间距；整页空态直接放在 StandardPage 或 Pane 中。 */
export function EmptyState({
	placement = 'inline',
	icon: Icon,
	visual,
	text,
	title,
	actions,
	className,
	testId,
}: {
	placement?: 'page' | 'inline'
	icon?: LucideIcon
	visual?: ReactNode
	text?: string
	title?: string
	actions?: ReactNode
	className?: string
	testId?: string
}) {
	return (
		<div
			className={[styles.empty, className].filter(Boolean).join(' ')}
			data-empty-placement={placement}
			data-testid={testId}
		>
			<div className={styles.body}>
				{visual ??
					(Icon && (
						<span className={styles.icon}>
							<Icon aria-hidden="true" size={28} strokeWidth={1.8} />
						</span>
					))}
				{title && <h2 className={styles.title}>{title}</h2>}
				{text && <p className={styles.text}>{text}</p>}
				{actions && <div className={styles.actions}>{actions}</div>}
			</div>
		</div>
	)
}
