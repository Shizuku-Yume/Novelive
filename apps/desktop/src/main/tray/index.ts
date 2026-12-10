import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { CloseAction } from '@novelive/creator/contract'
import {
	app,
	type BrowserWindow,
	Menu,
	type NativeImage,
	nativeImage,
	Tray,
} from 'electron'
import { onLanguage, t } from '../i18n'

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
		console.error(
			'Novelive tray probe failed; treating the tray as unavailable',
			error,
		)
		return false
	}
}

export function installLifecycle(options: {
	window(): BrowserWindow | undefined
	cleanup(): void | Promise<void>
	icon?: NativeImage
	getCloseAction?(): CloseAction
	onAskClose?(window: BrowserWindow): void
}) {
	let quitting = false
	let exiting = false
	let tray: Tray | undefined
	const show = () => {
		const window = options.window()
		if (!window || window.isDestroyed()) return
		if (window.isMinimized()) window.restore()
		window.show()
		window.focus()
	}
	const hideToTray = async (window: BrowserWindow) => {
		const available =
			tray &&
			!tray.isDestroyed() &&
			(process.platform !== 'linux' || (await linuxTrayAvailable()))
		if (quitting || window.isDestroyed()) return
		if (available) window.hide()
		else window.minimize()
	}
	const quit = async (
		exit = () => app.quit(),
		canQuit?: () => Promise<boolean>,
	) => {
		if (quitting || exiting) return
		exiting = true
		try {
			if (canQuit && !(await canQuit())) return
			await options.cleanup()
			quitting = true
			tray?.destroy()
			exit()
		} finally {
			exiting = false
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
		hideToTray,
		attach(window: BrowserWindow) {
			window.on('close', (event) => {
				if (quitting) return
				event.preventDefault()
				const action = options.getCloseAction?.() ?? 'ask'
				if (action === 'quit') {
					void quit()
					return
				}
				if (action === 'tray') {
					void hideToTray(window)
					return
				}
				if (
					options.onAskClose &&
					!window.isDestroyed() &&
					!window.webContents.isLoading()
				) {
					options.onAskClose(window)
					return
				}
				void quit()
			})
		},
	}
}
