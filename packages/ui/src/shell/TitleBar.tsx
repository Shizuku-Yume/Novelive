import { Copy, Minus, Square, X } from 'lucide-react'
import { useEffect } from 'react'
import { useMatch } from 'react-router-dom'
import { useDesktopWindow } from '../features/settings'
import { scoped } from '../i18n'
import { IconButton } from '../kit'
import { productionRoutes } from './production-paths'
import styles from './TitleBar.module.css'

const t = scoped('shell')

/**
 * 应用自绘顶栏：整条可拖动，右侧是窗口控件（macOS 用系统红绿灯）。
 * 播放器铺满窗口，只在右上角浮一组窗口控件，移上去才出现；全屏时隐藏。
 */
export function TitleBar() {
	const frame = useDesktopWindow()
	const { state } = frame
	const workPlayer = useMatch(productionRoutes.play)
	const packagePlayer = useMatch('/package/:id/:version')
	const player = Boolean(workPlayer || packagePlayer)
	// 顶栏占位时根节点带 data-titlebar，浮层与侧边栏据此让出顶栏高度
	const strip = frame.available && !state.fullscreen && !player
	useEffect(() => {
		document.documentElement.toggleAttribute('data-titlebar', strip)
	}, [strip])
	if (!frame.available || state.fullscreen) return null
	const mac = frame.platform === 'darwin'
	if (player && mac) return null
	return (
		<header className={styles.bar} data-player={player || undefined}>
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
