import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
	app,
	type BrowserWindow,
	dialog,
	Menu,
	type NativeImage,
	nativeImage,
	Tray,
} from 'electron'
import { onLanguage, t } from '../i18n'
import {
	closePreference,
	persistClosePreference,
} from '../close-preference'

const run = promisify(execFile)

async function linuxTrayAvailable() {
	try {
		const { stdout } = await run(
			'gdbus',
			[
				'call',
				'--session',
				'--dest',
				'org.kde.StatusNotifierWatcher',
				'--object-path',
				'/StatusNotifierWatcher',
				'--method',
				'org.freedesktop.DBus.Properties.Get',
				'org.kde.StatusNotifierWatcher',
				'IsStatusNotifierHostRegistered',
			],
			{ timeout: 1000 },
		)
		return stdout.includes('true')
	} catch (error) {
		// Probing the desktop's status-notifier host: any failure (gdbus
		// missing, D-Bus unreachable, host not registered) means no tray is
		// available — that absence IS the answer, and the probe error itself
		// carries no information beyond it. The caller degrades to minimizing
		// instead of hiding to the tray.
		console.error(
			'Novelive tray probe failed; treating the tray as unavailable',
			error,
		)
		return false
	}
}

export function installLifecycle(options: {
	window(): BrowserWindow | undefined
	active(): boolean
	cleanup(): void | Promise<void>
	icon?: NativeImage
}) {
	let quitting = false
	let prompting = false
	let tray: Tray | undefined
	const show = () => {
		const window = options.window()
		if (!window || window.isDestroyed()) return
		if (window.isMinimized()) window.restore()
		window.show()
		window.focus()
	}
	const quit = async (
		exit = () => app.quit(),
		canQuit?: () => Promise<boolean>,
	) => {
		if (quitting || prompting) return
		prompting = true
		try {
			if (options.active()) {
				const { response } = await dialog.showMessageBox({
					type: 'question',
					title: t('退出 Novelive'),
					message: t('制作仍在进行，确定停止制作并退出？'),
					buttons: [t('继续制作'), t('停止并退出')],
					defaultId: 0,
					cancelId: 0,
					noLink: true,
				})
				if (response !== 1) return
			}
			if (canQuit && !(await canQuit())) return
			await options.cleanup()
			quitting = true
			tray?.destroy()
			exit()
		} finally {
			prompting = false
		}
	}
	const menu = () =>
		Menu.buildFromTemplate([
			{ label: t('打开 Novelive'), click: show },
			{ type: 'separator' },
			{
				label: t('退出 Novelive'),
				click: () => void quit(),
			},
		])
	try {
		tray = new Tray(options.icon ?? nativeImage.createEmpty())
		tray.setToolTip('Novelive')
		tray.setContextMenu(menu())
		onLanguage(() => tray?.setContextMenu(menu()))
		tray.on('click', show)
	} catch (error) {
		// The tray is an optional desktop integration: environments without a
		// system tray make the Tray constructor throw, and the app then runs
		// without one (closing the window minimizes instead of hiding). There
		// is no narrower condition to distinguish — any construction failure
		// means no tray.
		console.error(
			'Novelive tray unavailable; continuing without a system tray',
			error,
		)
		tray = undefined
	}
	app.on('before-quit', (event) => {
		if (quitting) return
		event.preventDefault()
		void quit()
	})
	return {
		quit,
		show,
		attach(window: BrowserWindow) {
			window.on('close', (event) => {
				if (quitting) return
				event.preventDefault()
				void (async () => {
					const available =
						tray &&
						!tray.isDestroyed() &&
						(process.platform !== 'linux' || (await linuxTrayAvailable()))
					if (quitting || window.isDestroyed()) return
					if (!available) {
						// 没有托盘就没有「最小化到托盘」这个选项，维持原有的最小化行为。
						window.minimize()
						return
					}
					const preference = closePreference()
					if (preference === 'quit') {
						void quit()
						return
					}
					if (preference === 'tray') {
						window.hide()
						return
					}
					const { response, checkboxChecked } = await dialog.showMessageBox(
						window,
						{
							type: 'question',
							title: t('关闭 Novelive'),
							message: t('关闭窗口，还是退出应用？'),
							detail: options.active()
								? t('最小化到托盘会保留后台制作；退出应用会停止并结束全部任务。')
								: t('最小化到托盘会保留后台任务；退出应用会结束它们。'),
							buttons: [t('最小化到托盘'), t('退出应用')],
							defaultId: 0,
							cancelId: 0,
							noLink: true,
							checkboxLabel: t('下次不再提醒'),
							checkboxChecked: false,
						},
					)
					if (quitting || window.isDestroyed()) return
					if (checkboxChecked) {
						// 记住选择：写盘失败只影响下次是否再问，不打断本次关闭。
						void persistClosePreference(
							response === 1 ? 'quit' : 'tray',
						).catch((error: unknown) =>
							console.error('Novelive could not persist close preference', error),
						)
					}
					if (response === 1) void quit()
					else window.hide()
				})()
			})
		},
	}
}
