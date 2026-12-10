import { useEffect, useState } from 'react'
import { Button } from '../components/Button'
import { Checkbox } from '../components/Extended'
import { Modal } from '../components/Modal'
import { scoped } from '../i18n'
import styles from './ClosePromptModal.module.css'

const t = scoped('shell')

/** 关闭窗口询问弹窗：仅在「关闭窗口时」设为每次询问时弹出。 */
export function ClosePromptModal() {
	const [open, setOpen] = useState(false)
	const [remember, setRemember] = useState(false)
	const [busy, setBusy] = useState(false)

	useEffect(() => {
		if (!window.novelive?.on) return
		return window.novelive.on('window.closePrompt', () => {
			setRemember(false)
			setBusy(false)
			setOpen(true)
		})
	}, [])

	const respond = (choice: 'tray' | 'quit' | 'cancel') => {
		if (busy) return
		if (choice === 'cancel') {
			setOpen(false)
			void window.novelive.host.closeAction?.respond('cancel', false)
			return
		}
		setBusy(true)
		setOpen(false)
		void window.novelive.host.closeAction
			?.respond(choice, remember)
			.finally(() => setBusy(false))
	}

	return (
		<Modal
			open={open}
			title={t('关闭 Novelive')}
			width={440}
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
