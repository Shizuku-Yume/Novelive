import { useCreatorSlowNotice } from '../features/settings'
import { scoped } from '../i18n'
import { Banner, Button } from '../kit'
import styles from './CreatorSlowNotice.module.css'

const t = scoped('shell')

/**
 * 「创作端响应异常缓慢」横幅：快读命令软超时（preload 与开发桥在传输层
 * 发出 `creator.slow` 事件）或主进程看门狗发现创作端卡住时出现，给出
 * 唯一的修复动作——重新启动创作端。创作端恢复（ready）或彻底断开
 * （down，断线横幅接管）后自动消失。
 */
export function CreatorSlowNotice() {
	const { slow, restartError, restarting, restart } = useCreatorSlowNotice()
	if (!slow) return null
	return (
		<div className={styles.slow} role="alert">
			<Banner
				kind="warning"
				action={
					<Button
						size="sm"
						variant="ghost"
						loading={restarting}
						onClick={() => void restart()}
					>
						{t('重新启动创作端')}
					</Button>
				}
			>
				{restartError
					? t('无法重新启动创作端')
					: t(
							'创作端响应异常缓慢。读取一直得不到回应，重新启动创作端通常可以恢复。',
						)}
			</Banner>
		</div>
	)
}
