import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { app, type NativeImage, nativeImage } from 'electron'

function iconPath(name: string) {
	const packaged = join(process.resourcesPath, 'icons', name)
	if (app.isPackaged && existsSync(packaged)) return packaged
	return join(app.getAppPath(), 'assets/icons', name)
}

export function loadAppIcon(): NativeImage | undefined {
	const file =
		process.platform === 'win32'
			? iconPath('icon.ico')
			: iconPath('linux/256x256.png')
	if (!existsSync(file)) return
	const image = nativeImage.createFromPath(file)
	return image.isEmpty() ? undefined : image
}

export function loadTrayIcon(): NativeImage | undefined {
	if (process.platform === 'darwin') {
		const file = iconPath('trayTemplate.png')
		if (!existsSync(file)) return
		const image = nativeImage.createFromPath(file)
		if (image.isEmpty()) return
		image.setTemplateImage(true)
		return image
	}
	const file =
		process.platform === 'win32'
			? iconPath('tray-win.png')
			: iconPath('tray.png')
	if (!existsSync(file)) return
	const image = nativeImage.createFromPath(file)
	return image.isEmpty() ? undefined : image
}
