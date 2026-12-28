import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { CloseAction, HostState } from '@novelive/creator/contract'
import { noveliveResourceResponse } from '@novelive/creator/host-runtime/cache'
import { readLocalMusic } from '@novelive/creator/host-runtime/music'
import {
	app,
	BrowserWindow,
	dialog,
	ipcMain,
	MessageChannelMain,
	powerSaveBlocker,
	protocol,
	safeStorage,
	screen,
	session,
	shell,
	utilityProcess,
} from 'electron'
import { updateRepository } from '../../package.json'
import { chatLinkHref } from '../chat-link'
import { installProgressIpc } from '../progress-ipc'
import { createDesktopProgressStore } from '../save-data'
import { PackageWrites } from '../save-data/package-writes'
import {
	loadPersistedCloseAction,
	parseCloseAction,
	persistCloseAction,
} from './close-action-store'
import {
	type CreatorLog,
	createCreatorLog,
	drainCreatorStreams,
} from './creator-log'
import { type CreatorWatchdog, createCreatorWatchdog } from './creator-watchdog'
import { collectPackageOpens } from './file-association'
import { isFsError } from './fs-error'
import { initLocale, t } from './i18n'
import { loadAppIcon, loadTrayIcon } from './icons'
import { installNotifications } from './notifications'
import { resolveRevealPath } from './reveal'
import { type DataKey, loadDataKey } from './secrets'
import { installShareIpc } from './share'
import { installLifecycle } from './tray'
import { installUpdates } from './update'
import {
	attachWindowFrame,
	frameOptions,
	installWindowControls,
} from './window-frame'
import {
	loadWindowState,
	type PersistedWindowBounds,
	saveWindowState,
} from './window-state'

/** Resolved once after app ready, before the first creator fork. */
let secrets: DataKey | undefined

let creator: Electron.UtilityProcess | undefined
/** 与 `creator` 同生共死的看门狗；进程被主动拆掉时随引用一起清理。 */
let creatorWatchdog: CreatorWatchdog | undefined
let creatorDraining = false
let generation = 0
let state: HostState['creator'] = 'down'
let library: BrowserWindow | undefined
let failures = 0
let blocker: number | undefined
let lifecycle: ReturnType<typeof installLifecycle>
let closeAction: CloseAction = 'ask'
let closeNotifications: (() => void) | undefined
const failureLimit = 3
const handshakeTimeoutMs = 10_000
const primaryInstance = app.requestSingleInstanceLock()
// The persisted language must apply before ANY string is resolved for a
// dialog or the tray — module-load-time `t()` calls included. `initLocale`
// is synchronous and `app.getPath('userData')` answers without app ready.
initLocale(app.getPath('userData'))
/**
 * Forwards a pending package open to the renderer. Files collected while the
 * window is still loading (or before it exists) are never dropped: they stay
 * in the collection — consumed only by `installed.takeOpenFile()` — and this
 * delivery re-runs on `did-finish-load`. Navigation itself is the renderer's
 * decision (toast with an action), never a hard hash rewrite.
 */
function deliverPackageOpen(window: BrowserWindow) {
	if (!packageOpens.hasFiles()) return
	lifecycle?.show()
	window.webContents.send('novelive:package-open')
}

const packageOpens = collectPackageOpens(() => {
	if (!library || library.webContents.isLoading()) return
	deliverPackageOpen(library)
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
		privileges: {
			standard: true,
			secure: true,
			corsEnabled: true,
			stream: true,
		},
	},
])

const rendererUrl = !app.isPackaged
	? process.env.ELECTRON_RENDERER_URL
	: undefined

function logDir() {
	return join(app.getPath('userData'), 'logs')
}

let creatorLog: CreatorLog | undefined
/**
 * 创作端日志文件：首次 fork 时懒建，写到 userData/logs/creator.log（轮转）。
 * 进程退出前不主动关闭——链上剩余的异步追加写完即止。
 */
function creatorLogSink() {
	if (!creatorLog)
		creatorLog = createCreatorLog({
			file: join(logDir(), 'creator.log'),
		})
	return creatorLog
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
	// 看门狗的生命周期严格跟随 worker 引用：进程被主动拆掉时一并清理，
	// 而不是靠 onStalled 里的 worker!==creator 守卫兜底。
	creatorWatchdog?.dispose()
	creatorWatchdog = undefined
	worker?.kill()
}

async function drainCreator() {
	creatorDraining = true
	const worker = creator
	creator = undefined
	creatorWatchdog?.dispose()
	creatorWatchdog = undefined
	if (!worker) {
		// 创作端已经不在（崩溃或被杀）：没有流可排，但日志队列里可能
		// 还压着它死前交付的最后几笔，退出前照样要等落盘。
		await creatorLog?.flush()
		return
	}
	const exited = Promise.withResolvers<void>()
	worker.once('exit', () => exited.resolve())
	worker.postMessage({ type: 'shutdown', generation })
	await exited.promise
	// 'exit' 只说明进程死了，管道里缓冲的 stdout/stderr 未必交付完；
	// 先等两条流排干，再把日志队列 flush 落盘（含上面 'exit' 监听器
	// 排入的「exited」标记），creator.log 尾部才不会在退出时被截断。
	await drainCreatorStreams([worker.stdout, worker.stderr], creatorLogSink())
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
				// （默认在 文档/Novelive 下）。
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
			stdio: ['ignore', 'pipe', 'pipe'],
		},
	)
	creator = worker
	// 创作端自己的 stdout/stderr（含 console.* 日志）全部落进
	// logs/creator.log，不再随主进程标准流共享出去。
	const log = creatorLogSink()
	log.write(`=== Novelive creator generation ${current} started ===\n`)
	for (const stream of [worker.stdout, worker.stderr]) {
		stream?.on('data', (chunk: Uint8Array) => log.write(chunk))
		stream?.on('error', (error: unknown) =>
			console.error('Novelive could not read the creator stream', error),
		)
	}
	worker.once('exit', () =>
		log.write(`=== Novelive creator generation ${current} exited ===\n`),
	)

	const { port1, port2 } = new MessageChannelMain()
	let ready = false
	let hung = false
	// 看门狗：创作端就绪后每 2 秒心跳一次；持续静默意味着进程活着但
	// 事件循环已经卡死（SIGSTOP、死锁、同步死循环），按崩溃路径杀掉
	// 重启。卡死发生在 ready 之后，不计入启动熔断的失败次数。
	const watchdog = createCreatorWatchdog({
		onStalled() {
			// 守卫仍然保留：dispose 之后 stopped 闩锁已经让它变成空操作，
			// 这里是防御「定时器已在飞行中」的最后一点竞态。
			if (worker !== creator) return
			// 从未就绪就静默等同于启动失败：握手超时与熔断器已经覆盖，
			// 不再误报「响应异常缓慢」；就绪后的静默才是真正的卡死。
			if (ready) {
				hung = true
				if (!window.isDestroyed())
					window.webContents.send('novelive:slow', { generation: current })
			}
			worker.kill()
		},
	})
	creatorWatchdog = watchdog
	const handshake = setTimeout(() => {
		if (worker === creator) {
			down('handshake')
			worker.kill()
		}
	}, handshakeTimeoutMs)

	function down(reason: 'handshake' | 'hang' | 'exit') {
		clearTimeout(handshake)
		watchdog.dispose()
		if (creatorWatchdog === watchdog) creatorWatchdog = undefined
		if (worker !== creator) return
		keepAwake(false)
		creator = undefined
		if (!ready) failures += 1
		state = ready ? 'down' : 'failed'
		if (window.isDestroyed()) return
		window.webContents.send('novelive:down', { generation: current, reason })
		if (ready) startCreator(window)
	}

	worker.on('message', (message) => {
		if (worker !== creator || message?.generation !== current) return
		if (message.type === 'heartbeat') {
			watchdog.beat()
			return
		}
		if (
			ready &&
			message.type === 'production.active' &&
			typeof message.active === 'boolean'
		) {
			keepAwake(message.active)
			return
		}
		// 画风库的回收站操作通过 Electron shell 执行。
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
	worker.once('exit', () => down(hung ? 'hang' : 'exit'))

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

function windowStateFile() {
	return join(app.getPath('userData'), 'window-state.json')
}

/**
 * Persists the window's normal bounds (the restore size while maximized)
 * plus the maximized flag. Debounced by the caller; a failed write only
 * means the next launch falls back to the default placement, so it is
 * logged rather than surfaced.
 */
function captureWindowState(window: BrowserWindow) {
	if (window.isDestroyed()) return
	const normal = window.getNormalBounds()
	const bounds: PersistedWindowBounds = {
		x: normal.x,
		y: normal.y,
		width: normal.width,
		height: normal.height,
		...(window.isMaximized() ? { maximized: true } : {}),
	}
	try {
		saveWindowState(windowStateFile(), bounds)
	} catch (error: unknown) {
		console.error('Novelive could not persist the window state', error)
	}
}

async function openLibrary() {
	const icon = loadAppIcon()
	const saved = await loadWindowState(
		windowStateFile(),
		screen.getAllDisplays().map((display) => display.bounds),
	)
	const available = screen.getPrimaryDisplay().workAreaSize
	const window = new BrowserWindow({
		width: saved?.width ?? Math.min(1440, available.width),
		height: saved?.height ?? Math.min(900, available.height),
		...(saved?.x !== undefined ? { x: saved.x } : {}),
		...(saved?.y !== undefined ? { y: saved.y } : {}),
		...(icon ? { icon } : {}),
		...frameOptions,
		webPreferences: {
			preload: join(import.meta.dirname, '../preload/index.cjs'),
			contextIsolation: true,
			sandbox: true,
		},
	})
	if (saved?.maximized) window.maximize()
	library = window
	// Placement persists continuously (debounced) rather than only on close:
	// a crash or power loss then restores the same layout, and the close
	// path stays synchronous.
	let placement: NodeJS.Timeout | undefined
	const persistPlacement = () => {
		clearTimeout(placement)
		placement = setTimeout(() => captureWindowState(window), 400)
	}
	window.on('resize', persistPlacement)
	window.on('move', persistPlacement)
	window.on('maximize', persistPlacement)
	window.on('unmaximize', persistPlacement)
	lifecycle.attach(window)
	attachWindowFrame(window)
	window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
	window.webContents.on('will-navigate', (event) => event.preventDefault())
	window.webContents.on('did-finish-load', () => {
		startCreator(window)
		// A package opened while the window was loading is still pending in
		// the collection; delivering it here means the open is never dropped.
		deliverPackageOpen(window)
	})
	// 界面进程崩溃时窗口只剩空白：重新载入，创作端随之重启、接着做。
	// 刚载入就又崩说明重载救不回来，停下，不反复闪。
	let loadedAt = 0
	window.webContents.on('did-finish-load', () => {
		loadedAt = Date.now()
	})
	window.webContents.on(
		'render-process-gone',
		(_event, { reason, exitCode }) => {
			if (reason === 'clean-exit' || window.isDestroyed()) return
			console.error(`Renderer gone: ${reason} (${exitCode})`)
			if (Date.now() - loadedAt > 5000) window.webContents.reload()
		},
	)
	window.once('closed', () => {
		library = undefined
		stopCreator()
	})
	window.on('close', () => {
		// The debounce above drops the last moments of a resize-then-close;
		// capture the final placement synchronously so a quit right after a
		// move still restores exactly where the window was.
		clearTimeout(placement)
		captureWindowState(window)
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
		packageOpens.hasFiles,
	)
	await installProgressIpc(() => library, {
		hasVersion: (workId, version) => installed.hasVersion(workId, version),
		writes,
	})
	const appIcon = loadAppIcon()
	if (process.platform === 'darwin' && !app.isPackaged && appIcon)
		app.dock?.setIcon(appIcon)
	closeAction = loadPersistedCloseAction(app.getPath('userData'))
	lifecycle = installLifecycle({
		window: () => library,
		icon: loadTrayIcon(),
		getCloseAction: () => closeAction,
		onAskClose: (window) => {
			if (!window.isDestroyed())
				window.webContents.send('novelive:close-prompt')
		},
		cleanup: async () => {
			closeNotifications?.()
			await drainCreator()
		},
	})
	closeNotifications = installNotifications(
		() => library,
		lifecycle.show,
		appIcon,
		app.getPath('userData'),
	)
	const checkUpdates = installUpdates({
		window: () => library,
		quit: lifecycle.quit,
	})
	ipcMain.handle('novelive:about', () => ({
		version: app.getVersion(),
		packaged: app.isPackaged,
	}))
	ipcMain.handle('novelive:about-open', async (event, kind, href) => {
		if (kind === 'chat') {
			const contents = library?.webContents
			if (
				!contents ||
				event.sender !== contents ||
				event.senderFrame !== contents.mainFrame
			)
				return
			const target = chatLinkHref(href)
			if (!target) return
			return shell.openExternal(target)
		}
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
	const setCloseAction = async (next: CloseAction) => {
		closeAction = next
		await persistCloseAction(app.getPath('userData'), next)
		if (library && !library.isDestroyed()) {
			library.webContents.send('novelive:close-action-changed', next)
		}
	}
	ipcMain.handle('novelive:close-action-get', () => closeAction)
	ipcMain.handle('novelive:close-action-set', async (_event, next: unknown) => {
		const parsed = parseCloseAction(next)
		if (!parsed) return
		await setCloseAction(parsed)
	})
	ipcMain.handle(
		'novelive:close-action-respond',
		async (_event, payload: unknown) => {
			if (typeof payload !== 'object' || payload === null) return
			const { choice, remember } = payload as {
				choice?: unknown
				remember?: unknown
			}
			if (choice === 'cancel') return
			if (choice !== 'tray' && choice !== 'quit') return
			if (remember === true) await setCloseAction(choice)
			if (choice === 'quit') {
				await lifecycle.quit()
				return
			}
			if (library && !library.isDestroyed()) {
				await lifecycle.hideToTray(library)
			}
		},
	)
	installWindowControls()
	const rendererOrigin = rendererUrl ? new URL(rendererUrl).origin : 'null'
	protocol.handle('novelive', async (request) => {
		const response = await noveliveResourceResponse(
			{
				cacheRoot: join(app.getPath('userData'), 'cache'),
				range: request.headers.get('range'),
				resolveProjectDir: async (workId) => {
					if (
						!workId ||
						workId === '.' ||
						workId === '..' ||
						workId.includes('/') ||
						workId.includes('\\') ||
						workId.includes('\0')
					) {
						return null
					}
					try {
						const raw = await readFile(
							join(app.getPath('userData'), 'projects', workId),
							'utf8',
						)
						const firstLine = raw.split('\n')[0]?.trim()
						return firstLine || null
					} catch (error) {
						if (isFsError(error, 'ENOENT', 'ENOTDIR')) return null
						throw error
					}
				},
			},
			request.url,
		)
		if (request.headers.get('origin') === rendererOrigin) {
			response.headers.set('access-control-allow-origin', rendererOrigin)
		}
		return response
	})
	session.defaultSession.on('will-download', (_event, item) => {
		if (item.getSavePath()) return
		if (/\.json$/i.test(item.getFilename())) {
			item.setSaveDialogOptions({
				filters: [{ name: 'JSON', extensions: ['json'] }],
			})
		}
	})
	ipcMain.handle('novelive:state', () => appState())
	ipcMain.handle('novelive:pick-folder', async () => {
		const result = await dialog.showOpenDialog({
			properties: ['openDirectory'],
		})
		return result.filePaths[0] ?? null
	})
	ipcMain.handle('novelive:pick-music', async (_event, authorized: unknown) => {
		if (authorized !== true) return null
		const result = await dialog.showOpenDialog({
			properties: ['openFile'],
			filters: [{ name: 'WAV / MP3 / OGG', extensions: ['wav', 'mp3', 'ogg'] }],
		})
		const path = result.filePaths[0]
		if (!path) return null
		const { bytes } = await readLocalMusic(path)
		return {
			path,
			bytes,
			contentId: createHash('sha256').update(bytes).digest('hex'),
		}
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
			properties: ['openFile', 'multiSelections'],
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
	ipcMain.handle('novelive:pick-package-destination', async (_, title) => {
		const name = String(title)
			.replace(/[\\/:*?"<>|]/g, ' ')
			.trim()
		const result = await dialog.showSaveDialog({
			defaultPath: name ? `${name}.novelive` : t('作品.novelive'),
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
	ipcMain.handle('novelive:reveal', async (_event, target: unknown) => {
		if (
			typeof target !== 'object' ||
			target === null ||
			typeof (target as { path?: unknown }).path !== 'string'
		)
			return
		const { path: relative, root } = target as {
			path: string
			root?: unknown
		}
		if (typeof root !== 'string' || !root) return
		// 只揭示工程目录内的文件；越界路径（含符号链接跳出）直接拒绝。
		const resolved = await resolveRevealPath(root, relative)
		if (!resolved) return
		shell.showItemInFolder(resolved)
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

	void openLibrary()
	void checkUpdates(false)
	app.on('activate', () => {
		if (!library) void openLibrary()
		else lifecycle.show()
	})
})
app.on('window-all-closed', () => {
	if (process.platform !== 'darwin') app.quit()
})
