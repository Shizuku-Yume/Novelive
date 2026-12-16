import type { ReactNode } from 'react'
import { scoped } from '../../i18n'
import { Button } from '../controls/Button'
import styles from './ConfirmBar.module.css'

const t = scoped('kit')

export interface ConfirmBarProps {
	/** 主要待确认说明（一行） */
	message: ReactNode
	/** 次级补充说明（影响范围等），muted 小字 */
	detail?: ReactNode
	confirmLabel: string
	cancelLabel?: string
	onConfirm: () => void
	/** 提供时渲染取消按钮 */
	onCancel?: () => void
	confirmDisabled?: boolean
	/** 进行中：确认按钮转 spinner、取消禁用 */
	busy?: boolean
	/** 危险操作：确认按钮用 danger 变体 */
	danger?: boolean
	/** 按钮组左侧的附加槽位（如「不再提示」勾选） */
	extra?: ReactNode
	className?: string
	testId?: string
}

/** 页内确认条：待应用/待确认的横条，左说明右操作，纯展示不处理状态。 */
export function ConfirmBar({
	message,
	detail,
	confirmLabel,
	cancelLabel,
	onConfirm,
	onCancel,
	confirmDisabled,
	busy,
	danger,
	extra,
	className,
	testId,
}: ConfirmBarProps) {
	return (
		<div
			className={[styles.bar, className].filter(Boolean).join(' ')}
			data-testid={testId}
		>
			<div className={styles.text}>
				<div className={styles.message}>{message}</div>
				{detail ? <div className={styles.detail}>{detail}</div> : null}
			</div>
			{extra}
			<div className={styles.actions}>
				{onCancel ? (
					<Button variant="ghost" disabled={busy} onClick={onCancel}>
						{cancelLabel ?? t('取消')}
					</Button>
				) : null}
				<Button
					variant={danger ? 'danger' : 'primary'}
					loading={busy}
					disabled={confirmDisabled}
					onClick={onConfirm}
				>
					{confirmLabel}
				</Button>
			</div>
		</div>
	)
}
