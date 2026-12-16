import type { ReactNode } from 'react'
import { CompactHeader } from './CompactHeader'
import { Panel } from './Panel'
import styles from './WorkbenchPage.module.css'

export interface WorkbenchPageProps {
	title: ReactNode
	titleLabel?: string
	context?: ReactNode
	onBack?: () => void
	backLabel?: string
	tabs?: ReactNode
	actions?: ReactNode
	rail?: ReactNode
	bottomGap?: boolean
	barePanel?: boolean
	className?: string
	headerTestId?: string
	panelTestId?: string
	testId?: string
	children?: ReactNode
}

/** T2 工作台页：固定紧凑页头 + 可选流程轨 + 悬浮工作台面板。 */
export function WorkbenchPage({
	title,
	titleLabel,
	context,
	onBack,
	backLabel,
	tabs,
	actions,
	rail,
	bottomGap = true,
	barePanel = false,
	className,
	headerTestId,
	panelTestId,
	testId,
	children,
}: WorkbenchPageProps) {
	const pageClasses = [
		styles.page,
		bottomGap ? styles.bottomGap : undefined,
		className,
	]
		.filter(Boolean)
		.join(' ')

	return (
		<div className={pageClasses} data-testid={testId}>
			<CompactHeader
				title={title}
				titleLabel={titleLabel}
				context={context}
				onBack={onBack}
				backLabel={backLabel}
				tabs={tabs}
				actions={actions}
				testId={headerTestId}
			/>
			{rail ? <div className={styles.rail}>{rail}</div> : null}
			{barePanel ? (
				<div className={styles.bareBody} data-testid={panelTestId}>
					{children}
				</div>
			) : (
				<Panel testId={panelTestId}>{children}</Panel>
			)}
		</div>
	)
}
