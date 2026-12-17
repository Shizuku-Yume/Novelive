import { useCreatorSlowNotice } from '../features/settings'
import { scoped } from '../i18n'
import { Banner, Button } from '../kit'
import styles from './CreatorSlowNotice.module.css'

const t = scoped('shell')

function noticeText(notice: 'slow' | 'handshake' | 'hang' | 'exit' | 'failed') {
	switch (notice) {
		case 'handshake':
			return t('创作端启动超时。')
		case 'hang':
			return t('创作端停止响应，正在重新连接。')
		case 'exit':
			return t('创作端意外退出。')
		case 'failed':
			return t('创作端未能启动。')
		case 'slow':
			return t(
				'创作端响应异常缓慢。读取一直得不到回应，重新启动创作端通常可以恢复。',
			)
	}
}

export function CreatorSlowNotice() {
	const { notice, restartError, restarting, restart } = useCreatorSlowNotice()
	if (!notice) return null
	return (
		<div className={styles.slow} role="alert">
			<Banner
				kind="warning"
				action={
					notice !== 'hang' && (
						<Button
							size="sm"
							variant="ghost"
							loading={restarting}
							onClick={() => void restart()}
						>
							{t('重新启动创作端')}
						</Button>
					)
				}
			>
				{restartError ? t('无法重新启动创作端') : noticeText(notice)}
			</Banner>
		</div>
	)
}
