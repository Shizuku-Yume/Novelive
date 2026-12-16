import type { ReactNode } from 'react'
import { Card } from '../content/Card'
import { StatusTag, type StatusTagTone } from '../content/StatusTag'
import styles from './DecisionCard.module.css'

export type DecisionCardStatusTone = StatusTagTone

export interface DecisionCardProps {
	title: ReactNode
	detail?: ReactNode
	/** 已本地化状态词（待确认 / 已处理 / 已取消…），经 StatusTag 呈现 */
	status?: string
	statusTone?: DecisionCardStatusTone
	/** 处理回执摘要（已执行 · N 项写入 · M 项待确认） */
	receipt?: ReactNode
	/** 待确认时的操作区（同意 / 拒绝 / 查看并处理等按钮） */
	actions?: ReactNode
	className?: string
	testId?: string
}

/** 会话内门禁 / 提案决策卡：纯展示，状态走 StatusTag，操作按钮由调用方给。 */
export function DecisionCard({
	title,
	detail,
	status,
	statusTone = 'neutral',
	receipt,
	actions,
	className,
	testId,
}: DecisionCardProps) {
	return (
		<Card
			padding="compact"
			className={[styles.card, className].filter(Boolean).join(' ')}
			data-testid={testId}
		>
			<div className={styles.head}>
				<div className={styles.title}>{title}</div>
				{status ? (
					<StatusTag tone={statusTone} size="sm">
						{status}
					</StatusTag>
				) : null}
			</div>
			{detail ? <div className={styles.detail}>{detail}</div> : null}
			{receipt ? <div className={styles.receipt}>{receipt}</div> : null}
			{actions ? <div className={styles.actions}>{actions}</div> : null}
		</Card>
	)
}
