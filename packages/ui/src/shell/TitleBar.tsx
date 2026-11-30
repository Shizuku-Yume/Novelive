import type { WindowState } from '@novelive/creator/contract'
import { Copy, Minus, Square, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useMatch } from 'react-router-dom'
import { scoped } from '../i18n'
import { productionRoutes } from '../routes/production'
import styles from './TitleBar.module.css'

const t = scoped('shell')

/**
 * 应用自绘顶栏：整条可拖动，右侧是窗口控件（macOS 用系统红绿灯）。
 * 播放器铺满窗口，只在右上角浮一组窗口控件，移上去才出现；全屏时隐藏。
 */
export function TitleBar() {
	const frame = window.novelive.host.window
	const [state, setState] = useState<WindowState>({
		maximized: false,
		fullscreen: false,
	})
	const workPlayer = useMatch(productionRoutes.play)
	const packagePlayer = useMatch('/package/:id/:version')
	const player = Boolean(workPlayer || packagePlayer)
	useEffect(() => {
		if (!frame) return
		// 窗口状态快照读取失败不做本地兜底：onState 订阅仍会在下次窗口变化时
		// 纠正展示；错误沿浮空 promise 传播，由 shell 的 unhandledrejection 边界可见呈现。
		void frame.state().then(setState)
		return frame.onState(setState)
	}, [frame])
	// 顶栏占位时根节点带 data-titlebar，浮层与侧边栏据此让出顶栏高度
	const strip = Boolean(frame) && !state.fullscreen && !player
	useEffect(() => {
		document.documentElement.toggleAttribute('data-titlebar', strip)
	}, [strip])
	if (!frame || state.fullscreen) return null
	const mac = frame.platform === 'darwin'
	if (player && mac) return null
	return (
		<header className={styles.bar} data-player={player || undefined}>
			{!mac && (
				<div className={styles.controls}>
					<button
						type="button"
						className={styles.control}
						aria-label={t('最小化窗口')}
						title={t('最小化窗口')}
						onClick={() => frame.minimize()}
					>
						<Minus aria-hidden="true" size={15} strokeWidth={1.8} />
					</button>
					<button
						type="button"
						className={styles.control}
						aria-label={state.maximized ? t('还原窗口') : t('最大化窗口')}
						title={state.maximized ? t('还原窗口') : t('最大化窗口')}
						onClick={() => frame.toggleMaximize()}
					>
						{state.maximized ? (
							<Copy
								aria-hidden="true"
								size={13}
								strokeWidth={1.8}
								className={styles.restore}
							/>
						) : (
							<Square aria-hidden="true" size={12} strokeWidth={1.8} />
						)}
					</button>
					<button
						type="button"
						className={`${styles.control} ${styles.close}`}
						aria-label={t('关闭窗口')}
						title={t('关闭窗口')}
						onClick={() => frame.close()}
					>
						<X aria-hidden="true" size={16} strokeWidth={1.8} />
					</button>
				</div>
			)}
		</header>
	)
}
