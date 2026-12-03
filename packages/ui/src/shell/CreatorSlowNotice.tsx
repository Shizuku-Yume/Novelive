import { useEffect, useState } from 'react'
import { Button } from '../components/Button'
import { Banner } from '../components/Extended'
import { scoped } from '../i18n'
import styles from './CreatorSlowNotice.module.css'

const t = scoped('shell')

/**
 * 「创作端响应异常缓慢」横幅：快读命令软超时（preload 与开发桥在传输层
 * 发出 `creator.slow` 事件）或主进程看门狗发现创作端卡住时出现，给出
 * 唯一的修复动作——重新启动创作端。创作端恢复（ready）或彻底断开
 * （down，断线横幅接管）后自动消失。
 */
export function CreatorSlowNotice() {
	const [slow, setSlow] = useState(false)
	const [restartError, setRestartError] = useState(false)
	const [restarting, setRestarting] = useState(false)
	useEffect(() => {
		const notice = () => {
			setSlow(true)
			setRestartError(false)
		}
		const offSlow = window.novelive.on('creator.slow', notice)
		const offReady = window.novelive.on('creator.ready', () => setSlow(false))
		const offDown = window.novelive.on('creator.down', () => setSlow(false))
		return () => {
			offSlow()
			offReady()
			offDown()
		}
	}, [])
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
						onClick={() => {
							setRestartError(false)
							setRestarting(true)
							// 重启请求未落地前按钮保持 loading/disabled，
							// 双击不会起第二个 fork 周期
							window.novelive.host.restartCreator().then(
								() => {
									setRestarting(false)
									setSlow(false)
								},
								(error) => {
									console.error('novelive: unable to restart creator', error)
									setRestarting(false)
									setRestartError(true)
								},
							)
						}}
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
