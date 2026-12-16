import type { ReactNode } from 'react'
import { scoped } from '../../i18n'
import { Button } from '../controls/Button'
import styles from './ConfirmDialog.module.css'
import { Modal } from './Modal'

const t = scoped('kit')

/** 确认对话框（不可逆操作前必须使用） */
export function ConfirmDialog({
	open,
	title,
	message,
	confirmLabel,
	cancelLabel,
	danger,
	busy,
	testId,
	confirmTestId,
	onConfirm,
	onCancel,
}: {
	open: boolean
	title: string
	message: ReactNode
	confirmLabel?: string
	cancelLabel?: string
	danger?: boolean
	busy?: boolean
	/** e2e 锚点：透传到对话框正文与确认按钮的 data-testid。 */
	testId?: string
	confirmTestId?: string
	onConfirm: () => void
	onCancel: () => void
}) {
	return (
		<Modal
			open={open}
			title={title}
			onClose={onCancel}
			size="confirm"
			closeDisabled={busy}
			footer={
				<>
					<Button variant="ghost" disabled={busy} onClick={onCancel}>
						{cancelLabel ?? t('取消')}
					</Button>
					<Button
						variant={danger ? 'danger' : 'primary'}
						loading={busy}
						data-testid={confirmTestId}
						onClick={onConfirm}
					>
						{confirmLabel ?? t('确认')}
					</Button>
				</>
			}
		>
			<p className={styles.confirmMessage} data-testid={testId}>
				{message}
			</p>
		</Modal>
	)
}
