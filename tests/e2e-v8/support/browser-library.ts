// Entry for the isolated Vite test server only. Ordinary dev and Electron use their original hosts.
import type { ShareProgress } from '@novelive/creator/contract'
import { connectDevBridge } from '../../../tools/dev-bridge/src/client'

const ports = new URL(import.meta.url).searchParams
const { api } = connectDevBridge({
	wsUrl: `ws://127.0.0.1:${ports.get('ws')}`,
	httpUrl: location.origin,
})
declare function libraryHost<T>(
	operation: string,
	...args: unknown[]
): Promise<T>
const onProgress = new Set<(p: ShareProgress) => void>()
window.addEventListener('share-progress', (e) => {
	if (e instanceof CustomEvent)
		for (const listener of onProgress) listener(e.detail)
})
window.novelive = api
api.pickPackageDestination = async () => window.prompt()
api.host.share = {
	call: (request) => libraryHost('share', request),
	onProgress: (fn) => {
		onProgress.add(fn)
		return () => onProgress.delete(fn)
	},
}
api.host.installed = {
	list: () => libraryHost('list'),
	outline: (...args) => libraryHost('outline', ...args),
	chapter: (...args) => libraryHost('chapter', ...args),
	remove: (...args) => libraryHost('remove', ...args),
	hasOpenFile: () => libraryHost('pending'),
	takeOpenFile: () => libraryHost('take'),
}
api.host.progress = {
	load: (workId) => libraryHost('progress', { operation: 'load', workId }),
	save: (workId, progress) =>
		libraryHost('progress', { operation: 'save', workId, progress }),
	saveSlot: (workId, slot, snapshot, rect) =>
		libraryHost('progress', {
			operation: 'saveSlot',
			workId,
			slot,
			snapshot,
			rect,
		}),
	thumbnail: (workId, slot) =>
		libraryHost('progress', { operation: 'thumbnail', workId, slot }),
	deleteSlot: (workId, slot) =>
		libraryHost('progress', { operation: 'deleteSlot', workId, slot }),
	renameSlot: (workId, slot, label) =>
		libraryHost('progress', { operation: 'renameSlot', workId, slot, label }),
	listLegacy: (workId) =>
		libraryHost('progress', { operation: 'listLegacy', workId }),
	deleteLegacy: (workId, version, slot) =>
		libraryHost('progress', {
			operation: 'deleteLegacy',
			workId,
			version,
			slot,
		}),
}
