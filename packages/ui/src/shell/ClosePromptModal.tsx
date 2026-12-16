import { useClosePrompt } from '../features/settings'
import { scoped } from '../i18n'
import { Button, Checkbox, Modal } from '../kit'
import styles from './ClosePromptModal.module.css'

const t = scoped('shell')

/** 关闭窗口询问弹窗：仅在「关闭窗口时」设为每次询问时弹出。 */
export function ClosePromptModal() {
	const { open, remember, setRemember, busy, respond } = useClosePrompt()

	return (
		<Modal
			open={open}
			title={t('关闭 Novelive')}
			size="compact"
			closeDisabled={busy}
			onClose={() => respond('cancel')}
			footer={
				<>
					<Button
						variant="ghost"
						disabled={busy}
						onClick={() => respond('cancel')}
					>
						{t('取消')}
					</Button>
					<Button
						variant="secondary"
						disabled={busy}
						onClick={() => respond('tray')}
					>
						{t('最小化到托盘')}
					</Button>
					<Button
						variant="primary"
						disabled={busy}
						onClick={() => respond('quit')}
					>
						{t('直接退出')}
					</Button>
				</>
			}
		>
			<div className={styles.body}>
				<p className={styles.copy}>
					{t('关闭窗口时，要最小化到系统托盘还是直接退出程序？')}
				</p>
				<Checkbox
					checked={remember}
					disabled={busy}
					onChange={setRemember}
					label={t('记住我的选择（之后可在设置中更改）')}
				/>
			</div>
		</Modal>
	)
}
