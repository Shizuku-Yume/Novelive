import {
	type ClientFrame,
	type CommandError,
	checkShareResponse,
	creatorFrame,
	type EventEnvelope,
	type HostState,
	type Novelive,
	type NoveliveEvents,
	type ShareProgress,
	type ShareRequest,
	type WindowState,
} from '@novelive/creator/contract'
import {
	contextBridge,
	type IpcRendererEvent,
	ipcRenderer,
	webUtils,
} from 'electron'

let generation = 0
let nextRequest = 0
let port: MessagePort | undefined
const pending = new Map<
	number,
	{
		resolve(value: unknown): void
		reject(error: CommandError): void
	}
>()
const bus = new EventTarget()

function emit<K extends keyof NoveliveEvents>(
	type: K,
	detail: NoveliveEvents[K],
) {
	bus.dispatchEvent(new CustomEvent(type, { detail }))
}

function disconnect() {
	port?.close()
	port = undefined
	for (const call of pending.values()) {
		call.reject({ code: 'creator_down', message: '创作端未连接' })
	}
	pending.clear()
}

ipcRenderer.on('novelive:port', (event, current: number) => {
	if (current <= generation) {
		event.ports[0].close()
		return
	}
	disconnect()
	generation = current
	const [connection] = event.ports
	port = connection
	connection.addEventListener('close', () => {
		if (connection === port) disconnect()
	})
	connection.onmessage = ({ data }) => {
		if (connection !== port) return
		if (!creatorFrame.check(data)) {
			console.error('Invalid creator response frame')
			return
		}
		if (data.generation !== generation) return
		if (data.type === 'event') {
			if (data.envelope.event.type === 'production.snapshot')
				ipcRenderer.send('novelive:production-event', data.envelope.event)
			emit('event', data.envelope)
			return
		}
		const call = pending.get(data.requestId)
		if (!call) return
		pending.delete(data.requestId)
		if (data.type === 'result') call.resolve(data.result)
		else call.reject(data.error)
	}
})
ipcRenderer.on(
	'novelive:ready',
	(_event, frame: NoveliveEvents['creator.ready']) => {
		if (frame.generation === generation) emit('creator.ready', frame)
	},
)
ipcRenderer.on(
	'novelive:down',
	(_event, frame: NoveliveEvents['creator.down']) => {
		if (frame.generation !== generation) return
		disconnect()
		emit('creator.down', frame)
	},
)

// 宿主代发的书库成员事件（导入为工程注册、卸载已安装包不经过创作端
// 命令管道）：形状与创作端 event 帧的 envelope 一致，经同一 'event'
// 通道分发——共享书库 store 的 library.changed 防抖重读因此覆盖
// 宿主侧的绑定变化。envelope 来自主进程自有代码，非外部输入。
ipcRenderer.on('novelive:host-event', (_event, envelope: EventEnvelope) => {
	emit('event', envelope)
})

const api: Novelive = {
	call(command, payload) {
		const requestId = ++nextRequest
		const current = generation
		const promise = new Promise<never>((resolve, reject) => {
			if (!port) {
				reject({ code: 'creator_down', message: '创作端未连接' })
				return
			}
			pending.set(requestId, {
				resolve: (value) => resolve(value as never),
				reject,
			})
			port.postMessage({
				type: 'call',
				generation,
				requestId,
				command,
				payload,
			} satisfies ClientFrame)
		})
		return {
			promise,
			cancel() {
				const call = pending.get(requestId)
				if (!call || current !== generation) return
				pending.delete(requestId)
				port?.postMessage({
					type: 'cancel',
					generation,
					requestId,
				} satisfies ClientFrame)
				call.reject({ code: 'cancelled', message: '已取消' })
			},
		}
	},
	on(type, handler) {
		const listener: EventListener = (event) =>
			handler((event as CustomEvent).detail)
		bus.addEventListener(type, listener)
		return () => bus.removeEventListener(type, listener)
	},
	resourceUrl: (path) =>
		`novelive://cache/${path.split('/').map(encodeURIComponent).join('/')}`,
	// 拖放文件的系统路径：webUtils 是 Electron 唯一支持的方式；
	// 解不出来（非本地文件）返回空串，调用方忽略。
	filePathForFile: (file) => {
		try {
			return webUtils.getPathForFile(file)
		} catch {
			return ''
		}
	},
	pickFolder: () => ipcRenderer.invoke('novelive:pick-folder'),
	pickFiles: (kind) => ipcRenderer.invoke('novelive:pick-files', kind),
	pickPackageDestination: () =>
		ipcRenderer.invoke('novelive:pick-package-destination'),
	host: {
		share: {
			async call<Request extends ShareRequest>(request: Request) {
				const response: unknown = await ipcRenderer.invoke(
					'novelive:share',
					request,
				)
				if (
					!checkShareResponse<Request['operation']>(request.operation, response)
				)
					throw new Error('无效的作品包响应')
				return response
			},
			onProgress(handler) {
				const listener = (_event: IpcRendererEvent, progress: ShareProgress) =>
					handler(progress)
				ipcRenderer.on('novelive:share-progress', listener)
				return () => {
					ipcRenderer.off('novelive:share-progress', listener)
				}
			},
		},
		installed: {
			list: () => ipcRenderer.invoke('novelive:installed-list'),
			chapter: (workId, version, chapterId) =>
				ipcRenderer.invoke(
					'novelive:installed-chapter',
					workId,
					version,
					chapterId,
				),
			remove: (workId, version) =>
				ipcRenderer.invoke('novelive:installed-remove', workId, version),
			takeOpenFile: () => ipcRenderer.invoke('novelive:take-open-package'),
		},
		about: {
			info: () => ipcRenderer.invoke('novelive:about'),
			open: (kind) => ipcRenderer.invoke('novelive:about-open', kind),
			checkUpdates: () => ipcRenderer.invoke('novelive:check-updates'),
		},
		progress: {
			listLegacy: (workId) =>
				ipcRenderer.invoke('novelive:progress', {
					operation: 'listLegacy',
					workId,
				}),
			deleteLegacy: (workId, version, slot) =>
				ipcRenderer.invoke('novelive:progress', {
					operation: 'deleteLegacy',
					workId,
					version,
					slot,
				}),
			load: (workId) =>
				ipcRenderer.invoke('novelive:progress', { operation: 'load', workId }),
			deleteSlot: (workId, slot) =>
				ipcRenderer.invoke('novelive:progress', {
					operation: 'deleteSlot',
					workId,
					slot,
				}),
			renameSlot: (workId, slot, label) =>
				ipcRenderer.invoke('novelive:progress', {
					operation: 'renameSlot',
					workId,
					slot,
					label,
				}),
			save: (workId, progress) =>
				ipcRenderer.invoke('novelive:progress', {
					operation: 'save',
					workId,
					progress,
				}),
			saveSlot: (workId, slot, snapshot, rect) =>
				ipcRenderer.invoke('novelive:progress', {
					operation: 'saveSlot',
					workId,
					slot,
					snapshot,
					rect,
				}),
			thumbnail: (workId, slot) =>
				ipcRenderer.invoke('novelive:progress', {
					operation: 'thumbnail',
					workId,
					slot,
				}),
		},
		appState: (): Promise<HostState> => ipcRenderer.invoke('novelive:state'),
		window: {
			platform: process.platform as 'darwin' | 'win32' | 'linux',
			state: () => ipcRenderer.invoke('novelive:window-state'),
			onState(handler) {
				const listener = (_event: IpcRendererEvent, state: WindowState) =>
					handler(state)
				ipcRenderer.on('novelive:window-state', listener)
				return () => ipcRenderer.off('novelive:window-state', listener)
			},
			minimize: () => ipcRenderer.send('novelive:window', 'minimize'),
			toggleMaximize: () =>
				ipcRenderer.send('novelive:window', 'toggle-maximize'),
			close: () => ipcRenderer.send('novelive:window', 'close'),
		},
		onboarding: {
			done: () => ipcRenderer.invoke('novelive:onboarding-done'),
		},
		openLogDir: () => ipcRenderer.invoke('novelive:open-log-dir'),
		restartCreator: () => ipcRenderer.invoke('novelive:restart'),
	},
}

contextBridge.exposeInMainWorld('novelive', api)

ipcRenderer.on('novelive:package-open', () => emit('package.open', undefined))

ipcRenderer.on('novelive:locate', (_event, path: string) => {
	window.location.hash = path
})
window.addEventListener('novelive:player-waiting', (event) => {
	ipcRenderer.send('novelive:player-waiting', (event as CustomEvent).detail)
})
window.addEventListener('novelive:language', (event) => {
	ipcRenderer.send('novelive:language', (event as CustomEvent).detail)
})
window.addEventListener('hashchange', () => {
	ipcRenderer.send('novelive:player-waiting', null)
})
