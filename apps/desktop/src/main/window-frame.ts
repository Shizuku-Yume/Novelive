import type { WindowState } from '@novelive/creator/contract'
import {
	app,
	BrowserWindow,
	type BrowserWindowConstructorOptions,
	ipcMain,
	Menu,
} from 'electron'

const mac = process.platform === 'darwin'

/**
 * Windows and Linux drop the system frame and menu bar: the renderer draws the
 * title bar and window controls. macOS keeps its traffic lights inside the bar.
 */
export const frameOptions: BrowserWindowConstructorOptions = mac
	? { titleBarStyle: 'hidden', trafficLightPosition: { x: 14, y: 11 } }
	: { frame: false }

function windowState(window: BrowserWindow): WindowState {
	return { maximized: window.isMaximized(), fullscreen: window.isFullScreen() }
}

export function installWindowControls() {
	if (!mac) Menu.setApplicationMenu(null)
	ipcMain.on('novelive:window', (event, action: unknown) => {
		const window = BrowserWindow.fromWebContents(event.sender)
		if (!window) return
		if (action === 'minimize') window.minimize()
		else if (action === 'toggle-maximize') {
			if (window.isMaximized()) window.unmaximize()
			else window.maximize()
		} else if (action === 'close') window.close()
	})
	ipcMain.handle('novelive:window-state', (event) => {
		const window = BrowserWindow.fromWebContents(event.sender)
		return window
			? windowState(window)
			: { maximized: false, fullscreen: false }
	})
}

export function attachWindowFrame(window: BrowserWindow) {
	const send = () =>
		window.webContents.send('novelive:window-state', windowState(window))
	window.on('maximize', send)
	window.on('unmaximize', send)
	window.on('enter-full-screen', send)
	window.on('leave-full-screen', send)
	window.on('enter-html-full-screen', send)
	window.on('leave-html-full-screen', send)
	// 去掉菜单后开发者工具没有快捷键了，开发期补回 F12 / Ctrl+Shift+I
	if (mac || app.isPackaged) return
	window.webContents.on('before-input-event', (event, input) => {
		if (
			input.type === 'keyDown' &&
			(input.key === 'F12' ||
				(input.control && input.shift && input.key.toLowerCase() === 'i'))
		) {
			event.preventDefault()
			window.webContents.toggleDevTools()
		}
	})
}
