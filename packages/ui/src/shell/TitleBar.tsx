import { Copy, Minus, Square, X } from 'lucide-react'
import { useEffect } from 'react'
import { useDesktopWindow } from '../features/settings'
import { scoped } from '../i18n'
import { IconButton } from '../kit'
import styles from './TitleBar.module.css'

const t = scoped('shell')

/**
 * 应用自绘顶栏：整条可拖动，右侧是窗口控件（macOS 用系统红绿灯）。
 * 播放与互动铺满窗口，不挂这一条；全屏时也隐藏。
 */
export function TitleBar() {
	const frame = useDesktopWindow()
	const { state } = frame
	// 顶栏占位时根节点带 data-titlebar，浮层与侧边栏据此让出顶栏高度
	const strip = frame.available && !state.fullscreen
	useEffect(() => {
		const root = document.documentElement
		root.toggleAttribute('data-titlebar', strip)
		return () => root.removeAttribute('data-titlebar')
	}, [strip])
	if (!frame.available || state.fullscreen) return null
	const mac = frame.platform === 'darwin'
	return (
		<header className={styles.bar}>
			{!mac && (
				<div className={styles.controls}>
					<IconButton
						icon={Minus}
						label={t('最小化窗口')}
						size="window"
						iconSize={15}
						className={styles.control}
						onClick={() => frame.minimize()}
					/>
					<IconButton
						icon={state.maximized ? Copy : Square}
						label={state.maximized ? t('还原窗口') : t('最大化窗口')}
						size="window"
						iconSize={state.maximized ? 13 : 12}
						className={styles.control}
						mirrorIcon={state.maximized}
						onClick={() => frame.toggleMaximize()}
					/>
					<IconButton
						icon={X}
						label={t('关闭窗口')}
						size="window"
						iconSize={16}
						className={`${styles.control} ${styles.close}`}
						onClick={() => frame.close()}
					/>
				</div>
			)}
		</header>
	)
}
