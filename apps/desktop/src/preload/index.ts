import {
	type ClientFrame,
	type CommandError,
	checkShareResponse,
	creatorFrame,
	type DesktopShareInput,
	type EventEnvelope,
	formatAttachmentUrl,
	type HostState,
	isSoftTimeoutCommand,
	type Novelive,
	type NoveliveEvents,
	resolveSoftTimeoutMs,
	type ShareProgress,
	type WindowState,
} from '@novelive/creator/contract'
import {
	contextBridge,
	type IpcRendererEvent,
	ipcRenderer,
	webUtils,
} from 'electron'
import { chatLinkHref } from '../chat-link'
import { armSoftTimeout } from './soft-timeouts'

const inspectedPackages = new Map<string, string>()
let generation = 0
let nextRequest = 0
let port: MessagePort | undefined
/** 本代创作端是否已经报告过「响应异常缓慢」——每代只通知一次。 */
let slowNotified = false
// 软超时时长在进程生命周期内不变：e2e 用 NL_SOFT_TIMEOUT_MS 压缩到亚秒级。
const softTimeoutMs = resolveSoftTimeoutMs(process.env)
const pending = new Map<
	number,
	{
		resolve(value: unknown): void
		reject(error: CommandError): void
		soft?: { cancel(): void; dispose(): void }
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
		call.soft?.dispose()
		call.reject({ code: 'creator_down', message: '创作端未连接' })
	}
	pending.clear()
}

/** 卡死通知每代只发一次；软超时与主进程看门狗殊途同归。 */
function notifySlow() {
	if (slowNotified) return
	slowNotified = true
	emit('creator.slow', { generation })
}

function reportNetwork() {
	port?.postMessage({
		type: 'network',
		generation,
		online: navigator.onLine,
	} satisfies ClientFrame)
}
window.addEventListener('online', reportNetwork)
window.addEventListener('offline', reportNetwork)

ipcRenderer.on('novelive:port', (event, current: number) => {
	if (current <= generation) {
		event.ports[0].close()
		return
	}
	disconnect()
	generation = current
	slowNotified = false
	const [connection] = event.ports
	port = connection
	reportNetwork()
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
			if (data.envelope.event.type === 'crew.alert')
				ipcRenderer.send('novelive:crew-alert', data.envelope.event)
			emit('event', data.envelope)
			return
		}
		const call = pending.get(data.requestId)
		if (!call) return
		pending.delete(data.requestId)
		call.soft?.dispose()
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
ipcRenderer.on(
	'novelive:slow',
	(_event, frame: NoveliveEvents['creator.slow']) => {
		// 看门狗判定创作端卡死：主进程随即会杀掉它并走断线重启路径，
		// 这里只负责让界面立刻给出「响应异常缓慢」的提示与重启入口。
		if (frame.generation === generation) notifySlow()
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
		const { promise, resolve, reject } = Promise.withResolvers<never>()
		if (!port) {
			reject({ code: 'creator_down', message: '创作端未连接' })
		} else {
			const entry: {
				resolve(value: unknown): void
				reject(error: CommandError): void
				soft?: { cancel(): void; dispose(): void }
			} = {
				resolve: (value) => resolve(value as never),
				reject,
			}
			pending.set(requestId, entry)
			// 快读命令的软超时（白名单见 creator/contract/slow.ts）：超过
			// 15 秒没有响应意味着创作端事件循环卡住，本地按 creator_slow
			// 失败并通知界面；生成、导入、模型命令永远不进白名单。
			if (isSoftTimeoutCommand(command))
				entry.soft = armSoftTimeout({
					ms: softTimeoutMs,
					reject: (error) => {
						if (!pending.delete(requestId)) return
						reject(error as never)
					},
					onSlow: notifySlow,
				})
			port.postMessage({
				type: 'call',
				generation,
				requestId,
				command,
				payload,
			} satisfies ClientFrame)
		}
		return {
			promise,
			cancel() {
				const call = pending.get(requestId)
				if (!call || current !== generation) return
				pending.delete(requestId)
				call.soft?.cancel()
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
	attachmentUrl: (workId, path) => formatAttachmentUrl(workId, path),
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
	async pickMusic(authorized) {
		const picked = await ipcRenderer.invoke('novelive:pick-music', authorized)
		if (!picked) return null
		// 用播放器所在平台的解码器静默试读，不创建输出设备或把音频交给页面。
		const decoder = new OfflineAudioContext(1, 1, 8000)
		const track = await decoder.decodeAudioData(picked.bytes.buffer)
		if (!track.length) throw new Error('无法解码配乐。')
		return { path: picked.path, contentId: picked.contentId }
	},
	pickPackageDestination: (title) =>
		ipcRenderer.invoke('novelive:pick-package-destination', title),
	host: {
		share: {
			async call<Request extends DesktopShareInput>(request: Request) {
				const response: unknown = await ipcRenderer.invoke(
					'novelive:share',
					request.operation === 'import'
						? {
								...request,
								packageId:
									request.packageId ??
									inspectedPackages.get(request.packagePath),
							}
						: request,
				)
				if (
					!checkShareResponse<Request['operation']>(request.operation, response)
				)
					throw new Error('无效的作品包响应')
				if (
					request.operation === 'inspectImport' &&
					response.ok &&
					'packageId' in response.result
				)
					inspectedPackages.set(request.packagePath, response.result.packageId)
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
			outline: (workId, version) =>
				ipcRenderer.invoke('novelive:installed-outline', workId, version),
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
			hasOpenFile: () => ipcRenderer.invoke('novelive:has-open-package'),
		},
		about: {
			info: () => ipcRenderer.invoke('novelive:about'),
			open: (kind) => ipcRenderer.invoke('novelive:about-open', kind),
			checkUpdates: () => ipcRenderer.invoke('novelive:check-updates'),
		},
		captureStage: (rect) =>
			ipcRenderer.invoke('novelive:progress', {
				operation: 'captureStage',
				rect,
			}),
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
			rebuild: (workId) =>
				ipcRenderer.invoke('novelive:progress', {
					operation: 'rebuild',
					workId,
				}),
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
		closeAction: {
			get: () => ipcRenderer.invoke('novelive:close-action-get'),
			set: (action) => ipcRenderer.invoke('novelive:close-action-set', action),
			respond: (choice, remember) =>
				ipcRenderer.invoke('novelive:close-action-respond', {
					choice,
					remember,
				}),
		},
		revealPath: (target) => ipcRenderer.invoke('novelive:reveal', target),
		openLogDir: () => ipcRenderer.invoke('novelive:open-log-dir'),
		restartCreator: () => ipcRenderer.invoke('novelive:restart'),
	},
}

contextBridge.exposeInMainWorld('novelive', api)

ipcRenderer.on('novelive:package-open', () => emit('package.open', undefined))
ipcRenderer.on('novelive:close-prompt', () =>
	emit('window.closePrompt', undefined),
)
ipcRenderer.on(
	'novelive:close-action-changed',
	(_event, action: 'ask' | 'tray' | 'quit') =>
		emit('window.closeActionChanged', action),
)

ipcRenderer.on('novelive:locate', (_event, path: string) => {
	// 不直接改写 hash：宿主只是想“带用户过去”，而正在播放/编辑的页面
	// 被硬拽走会丢上下文。交给界面决定——给出可点击的提示或直接导航。
	if (typeof path === 'string') emit('shell.navigate', { path })
})
// 不把打开任意地址的方法暴露给渲染层。公开的 about.open 仍只转发 kind；
// 只有隔离世界内的真实鼠标 / 键盘激活才能带上独立的地址参数。
window.addEventListener('click', (event) => {
	if (event.defaultPrevented || !(event.target instanceof Element)) return
	const link = event.target.closest('a[data-chat-link]')
	if (!link) return
	event.preventDefault()
	if (!event.isTrusted || event.button !== 0) return
	const href = chatLinkHref(link.getAttribute('href'))
	if (!href) return
	void ipcRenderer
		.invoke('novelive:about-open', 'chat', href)
		.catch((error: unknown) =>
			console.error('Novelive could not open the chat link', error),
		)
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
