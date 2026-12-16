import type { ReactNode } from 'react'
import { BackLink } from './BackLink'
import { ScrollArea } from './ScrollArea'
import styles from './StandardPage.module.css'

export interface StandardPageProps {
	title: ReactNode
	titleLabel?: string
	parentLabel?: string
	onBack?: () => void
	back?: ReactNode
	actions?: ReactNode
	scroll?: boolean
	className?: string
	contentClassName?: string
	testId?: string
	scrollTestId?: string
	children?: ReactNode
}

/** T1 标准页：居中限宽 1280px，32px 主标题 + 可选返回链接 + 独立滚动内容区。 */
export function StandardPage({
	title,
	titleLabel,
	parentLabel,
	onBack,
	back,
	actions,
	scroll = true,
	className,
	contentClassName,
	testId,
	scrollTestId,
	children,
}: StandardPageProps) {
	const backNode =
		back ??
		(parentLabel ? <BackLink label={parentLabel} onClick={onBack} /> : null)

	const bodyClasses = [
		styles.content,
		scroll ? undefined : styles.staticContent,
		contentClassName,
	]
		.filter(Boolean)
		.join(' ')

	return (
		<div
			className={className ? `${styles.page} ${className}` : styles.page}
			data-testid={testId}
		>
			<header className={styles.header}>
				{backNode ? <div className={styles.backRow}>{backNode}</div> : null}
				<div className={styles.headRow}>
					<h1 className={styles.title} aria-label={titleLabel}>
						{title}
					</h1>
					{actions ? <div className={styles.actions}>{actions}</div> : null}
				</div>
			</header>
			{scroll ? (
				<ScrollArea className={styles.scroll} viewportTestId={scrollTestId}>
					<div className={bodyClasses}>{children}</div>
				</ScrollArea>
			) : (
				<div className={bodyClasses} data-testid={scrollTestId}>
					{children}
				</div>
			)}
		</div>
	)
}
