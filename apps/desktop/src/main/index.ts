import { existsSync } from 'node:fs'
import { lstat, mkdir, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { HostState } from '@novelive/creator/contract'
import {
	app,
	BrowserWindow,
	dialog,
	ipcMain,
	MessageChannelMain,
	powerSaveBlocker,
	protocol,
	safeStorage,
	shell,
	utilityProcess,
} from 'electron'
import { cacheResponse } from '../../../../packages/creator/src/host-runtime/cache'
import { updateRepository } from '../../package.json'
import { installProgressIpc } from '../progress-ipc'
import { createDesktopProgressStore } from '../save-data'
import { PackageWrites } from '../save-data/package-writes'
import { collectPackageOpens } from './file-association'
import { isFsError } from './fs-error'
import { t } from './i18n'
import { loadAppIcon, loadTrayIcon } from './icons'
import { installNotifications } from './notifications'
import { type DataKey, loadDataKey } from './secrets'
import { installShareIpc } from './share'
import { installLifecycle } from './tray'
import { installUpdates } from './update'
import {
	attachWindowFrame,
	frameOptions,
	installWindowControls,
} from './window-frame'

/** Resolved once after app ready, before the first creator fork. */
let secrets: DataKey | undefined

let creator: Electron.UtilityProcess | undefined
let creatorDraining = false
let generation = 0
let state: HostState['creator'] = 'down'
let library: BrowserWindow | undefined
let failures = 0
let blocker: number | undefined
let lifecycle: ReturnType<typeof installLifecycle>
let closeNotifications: (() => void) | undefined
const failureLimit = 3
const handshakeTimeoutMs = 10_000
const primaryInstance = app.requestSingleInstanceLock()
const packageOpens = collectPackageOpens(() => {
	if (!library || library.webContents.isLoading()) return
	lifecycle.show()
	library.webContents.send('novelive:locate', '/')
	library.webContents.send('novelive:package-open')
})
if (!primaryInstance) app.quit()
else
	app.on('second-instance', (_event, args, cwd) => {
		lifecycle?.show()
		packageOpens.collect(args.slice(1), cwd)
	})

protocol.registerSchemesAsPrivileged([
	{
		scheme: 'novelive',
		privileges: { standard: true, secure: true, corsEnabled: true },
	},
])

const rendererUrl = !app.isPackaged
	? process.env.ELECTRON_RENDERER_URL
	: undefined

function logDir() {
	return join(app.getPath('userData'), 'logs')
}

/** Present once the first-run guide has been finished or skipped. */
function onboardingMarker() {
	return join(app.getPath('userData'), 'onboarding-done')
}

function appState(): HostState {
	return {
		creator: state,
		generation,
		breakerOpen: failures >= failureLimit,
		logDir: logDir(),
		homeDir: app.getPath('home'),
	}
}

function keepAwake(active: boolean) {
	if (active && blocker === undefined)
		blocker = powerSaveBlocker.start('prevent-app-suspension')
	else if (!active && blocker !== undefined) {
		powerSaveBlocker.stop(blocker)
		blocker = undefined
	}
}

function stopCreator() {
	keepAwake(false)
	const worker = creator
	creator = undefined
	worker?.kill()
}

async function drainCreator() {
	creatorDraining = true
	const worker = creator
	creator = undefined
	if (!worker) return
	await new Promise<void>((resolve) => {
		worker.once('exit', () => resolve())
		worker.postMessage({ type: 'shutdown', generation })
	})
	keepAwake(false)
}

function startCreator(window: BrowserWindow) {
	if (creatorDraining || failures >= failureLimit || window.isDestroyed())
		return
	stopCreator()
	generation += 1
	state = 'starting'
	const current = generation
	const worker = utilityProcess.fork(
		join(import.meta.dirname, 'creator.js'),
		[],
		{
			env: {
				...process.env,
				NL_CREATOR_GENERATION: String(current),
				NL_CREATOR_DATA_DIR: app.getPath('userData'),
				// IMP-2：创作端用它给首次运行的 projectDir 播种默认值
				// （docs/ux.md：默认在 文档/Novelive 下）。
				NL_DOCUMENTS_DIR: app.getPath('documents'),
				NL_MATTING_DIR: app.isPackaged
					? join(process.resourcesPath, 'matting')
					: join(app.getAppPath(), '../../bin/matting'),
				NL_UPSCALE_DIR: app.isPackaged
					? join(process.resourcesPath, 'upscale')
					: join(app.getAppPath(), '../../bin/upscale'),
				NL_E2E: !app.isPackaged && process.env.NL_E2E === '1' ? '1' : '0',
			},
			serviceName: 'Novelive Creator',
		},
	)
	creator = worker
	const { port1, port2 } = new MessageChannelMain()
	let ready = false
	const handshake = setTimeout(() => {
		if (worker === creator) {
			down()
			worker.kill()
		}
	}, handshakeTimeoutMs)

	function down() {
		clearTimeout(handshake)
		if (worker !== creator) return
		keepAwake(false)
		creator = undefined
		if (!ready) failures += 1
		state = ready ? 'down' : 'failed'
		if (window.isDestroyed()) return
		window.webContents.send('novelive:down', { generation: current })
		if (ready) startCreator(window)
	}

	worker.on('message', (message) => {
		if (worker !== creator || message?.generation !== current) return
		if (
			ready &&
			message.type === 'production.active' &&
			typeof message.active === 'boolean'
		) {
			keepAwake(message.active)
			return
		}
		// 创作端没有系统回收站入口（shell 只在主进程）：library.remove 的
		// trash 步骤经这里执行，结果按 requestId 回传。
		if (
			ready &&
			message.type === 'trashItems' &&
			typeof message.requestId === 'number' &&
			Array.isArray(message.paths)
		) {
			const { requestId, paths } = message as {
				requestId: number
				paths: unknown[]
			}
			void (async () => {
				let error: string | undefined
				try {
					for (const path of paths)
						if (typeof path === 'string') await shell.trashItem(path)
				} catch (failure) {
					error = failure instanceof Error ? failure.message : String(failure)
				}
				if (worker === creator)
					worker.postMessage({
						type: 'trashItemsResult',
						generation: current,
						requestId,
						...(error ? { error } : {}),
					})
			})()
			return
		}
		if (ready || message.type !== 'ready') return
		clearTimeout(handshake)
		ready = true
		failures = 0
		state = 'ready'
		if (!window.isDestroyed())
			window.webContents.send('novelive:ready', { generation: current })
	})
	worker.once('exit', down)

	// The data key is handed to the creator only through this message — never
	// via env, argv, or a plaintext file. Sent on every fork so respawns get
	// it too; the creator does not touch its config before receiving it.
	if (!secrets) throw new Error('creator forked before secrets were ready')
	worker.postMessage({
		type: 'nl:secrets-init',
		key: secrets.key,
		keychainAvailable: secrets.keychainAvailable,
	})
	worker.postMessage(null, [port1])
	window.webContents.postMessage('novelive:port', current, [port2])
}

function openLibrary() {
	const icon = loadAppIcon()
	const window = new BrowserWindow({
		width: 1080,
		height: 720,
		...(icon ? { icon } : {}),
		...frameOptions,
		webPreferences: {
			preload: join(import.meta.dirname, '../preload/index.cjs'),
			contextIsolation: true,
			sandbox: true,
		},
	})
	library = window
	lifecycle.attach(window)
	attachWindowFrame(window)
	window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
	window.webContents.on('will-navigate', (event) => event.preventDefault())
	window.webContents.on('did-finish-load', () => {
		startCreator(window)
		if (packageOpens.hasFiles())
			window.webContents.send('novelive:package-open')
	})
	window.once('closed', () => {
		library = undefined
		stopCreator()
	})
	// 首次启动进入引导页；双击作品包启动时直接去书库处理导入
	const hash =
		existsSync(onboardingMarker()) || packageOpens.hasFiles()
			? undefined
			: '/welcome'
	if (rendererUrl) {
		void window.loadURL(hash ? `${rendererUrl}#${hash}` : rendererUrl)
	} else {
		void window.loadFile(join(import.meta.dirname, '../renderer/index.html'), {
			hash,
		})
	}
}

app.whenReady().then(async () => {
	if (!primaryInstance) return
	secrets = await loadDataKey(app.getPath('userData'), safeStorage)
	const store = await createDesktopProgressStore()
	const writes = new PackageWrites()
	const installed = await installShareIpc(
		() => library,
		store,
		writes,
		packageOpens.take,
	)
	await installProgressIpc(() => library, {
		hasVersion: (workId, version) => installed.hasVersion(workId, version),
		writes,
	})
	const appIcon = loadAppIcon()
	if (process.platform === 'darwin' && !app.isPackaged && appIcon)
		app.dock?.setIcon(appIcon)
	lifecycle = installLifecycle({
		window: () => library,
		active: () => blocker !== undefined,
		icon: loadTrayIcon(),
		cleanup: async () => {
			closeNotifications?.()
			await drainCreator()
		},
	})
	closeNotifications = installNotifications(
		() => library,
		lifecycle.show,
		appIcon,
	)
	const checkUpdates = installUpdates({
		window: () => library,
		quit: lifecycle.quit,
	})
	ipcMain.handle('novelive:about', () => ({
		version: app.getVersion(),
		packaged: app.isPackaged,
	}))
	ipcMain.handle('novelive:about-open', async (_event, kind: unknown) => {
		if (kind === 'source')
			return shell.openExternal(
				`https://github.com/${updateRepository || 'Shizuku-Yume/Novelive'}`,
			)
		if (kind !== 'license' && kind !== 'notices') return
		if (kind === 'notices' && !app.isPackaged) return
		const file = app.isPackaged
			? join(
					process.resourcesPath,
					'licenses',
					kind === 'license' ? 'LICENSE.txt' : 'THIRD_PARTY_NOTICES.txt',
				)
			: join(app.getAppPath(), '../../LICENSE')
		const error = await shell.openPath(file)
		if (error) throw new Error(error)
	})
	ipcMain.handle('novelive:check-updates', () => checkUpdates(true))
	ipcMain.handle('novelive:onboarding-done', () =>
		writeFile(onboardingMarker(), ''),
	)
	installWindowControls()
	const rendererOrigin = rendererUrl ? new URL(rendererUrl).origin : 'null'
	protocol.handle('novelive', async (request) => {
		const response = await cacheResponse(
			join(app.getPath('userData'), 'cache'),
			request.url,
		)
		if (request.headers.get('origin') === rendererOrigin) {
			response.headers.set('access-control-allow-origin', rendererOrigin)
		}
		return response
	})
	ipcMain.handle('novelive:state', () => appState())
	ipcMain.handle('novelive:pick-folder', async () => {
		const result = await dialog.showOpenDialog({
			properties: ['openDirectory'],
		})
		return result.filePaths[0] ?? null
	})
	ipcMain.handle('novelive:pick-files', async (_event, kind: unknown) => {
		if (kind === 'package') {
			const result = await dialog.showOpenDialog({
				properties: ['openFile'],
				filters: [{ name: t('Novelive 作品包'), extensions: ['novelive'] }],
			})
			return result.filePaths
		}
		if (kind !== 'source' && kind !== 'txt' && kind !== 'image') return []
		const result = await dialog.showOpenDialog({
			properties:
				kind === 'image' ? ['openFile', 'multiSelections'] : ['openFile'],
			filters:
				kind === 'image'
					? [{ name: t('图片'), extensions: ['png', 'jpg', 'jpeg', 'webp'] }]
					: [
							{
								name: t('原文'),
								extensions: ['txt', 'epub', 'md', 'markdown', 'docx', 'pdf'],
							},
						],
		})
		return result.filePaths
	})
	ipcMain.handle('novelive:pick-package-destination', async () => {
		const result = await dialog.showSaveDialog({
			defaultPath: t('作品.novelive'),
			filters: [{ name: t('Novelive 作品包'), extensions: ['novelive'] }],
		})
		if (result.canceled || !result.filePath) return null
		if (/\.novelive$/i.test(result.filePath)) return result.filePath
		const destination = `${result.filePath}.novelive`
		try {
			await lstat(destination)
		} catch (error) {
			if (isFsError(error, 'ENOENT')) return destination
			throw error
		}
		const { response } = await dialog.showMessageBox({
			type: 'warning',
			title: t('替换作品包'),
			message: t('「{{name}}」已存在，是否替换？', {
				name: basename(destination),
			}),
			buttons: [t('取消'), t('替换')],
			defaultId: 0,
			cancelId: 0,
			noLink: true,
		})
		return response === 1 ? destination : null
	})
	ipcMain.handle('novelive:open-log-dir', async () => {
		await mkdir(logDir(), { recursive: true })
		const error = await shell.openPath(logDir())
		if (error) throw new Error(error)
	})
	ipcMain.handle('novelive:restart', () => {
		failures = 0
		if (library) startCreator(library)
	})

	openLibrary()
	void checkUpdates(false)
	app.on('activate', () => {
		if (!library) openLibrary()
		else lifecycle.show()
	})
})
app.on('window-all-closed', () => {
	if (process.platform !== 'darwin') app.quit()
})
