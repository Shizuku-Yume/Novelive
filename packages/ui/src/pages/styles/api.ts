import type {
	StyleDto,
	StyleLibraryProgressEvent,
} from '@novelive/creator/contract'
import {
	commandError,
	styleLibraryChangedEvent,
	styleLibraryProgressEvent,
} from '@novelive/creator/contract'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { invalidateCachedQuery, useCachedQuery } from '../../components'

/** 步骤名/状态类型契约里没有单独导出具名类型，从 progress 事件 payload 推导。 */
export type StyleStepName = StyleLibraryProgressEvent['payload']['step']
export type StyleStepState = StyleLibraryProgressEvent['payload']['state']

/**
 * 画风库的界面数据层：list/detail 走 useCachedQuery 的 SWR 缓存，
 * `styleLibrary.changed` 事件与 `creator.ready` 重连触发重读；
 * 参考图字节经 `styleLibrary.readFile` 读成 blob URL 并模块级缓存，
 * 同一 (styleId, file) 重复挂载不重复走 IPC。
 */

export type { StyleDto }
export type StyleStepProgress = {
	state: StyleStepState
	detail?: string
	imagesDone?: number
	imagesTotal?: number
}

const listKey = 'styles.list'

function isCreatorDown(error: unknown): boolean {
	return (
		commandError.check(error) &&
		(error.code === 'cancelled' || error.code === 'creator_down')
	)
}

/** 订阅画风库变更/重连事件，触发传入的重读回调（list 与 detail 共用一份缓存）。 */
function useStyleEvents(reload: () => void) {
	const reloadRef = useRef(reload)
	reloadRef.current = reload
	useEffect(() => {
		const offEvent = window.novelive.on('event', (envelope) => {
			if (
				envelope.scope !== 'app' ||
				!styleLibraryChangedEvent.check(envelope.event)
			)
				return
			invalidateCachedQuery(listKey)
			reloadRef.current()
		})
		const offReady = window.novelive.on('creator.ready', () => {
			reloadRef.current()
		})
		return () => {
			offEvent()
			offReady()
		}
	}, [])
}

export function useStyles(): {
	styles: StyleDto[] | undefined
	reload(): void
} {
	const { data, mutate } = useCachedQuery(
		listKey,
		async () =>
			(await window.novelive.call('styleLibrary.list', {}).promise).styles,
	)
	useStyleEvents(() => void mutate())
	return { styles: data, reload: () => void mutate() }
}

/**
 * 单个画风的快照：detail 页用。`undefined` 表示尚未加载，
 * `null` 表示库里没有这个画风（not_found）。
 */
export function useStyle(styleId: string): {
	style: StyleDto | undefined | null
	reload(): void
} {
	// 契约没有单条 get：detail 与 list 共用同一份 styles.list 缓存查询，
	// 一次 IPC 喂两个页面，变更事件只需失效一个 key。
	const { data, mutate } = useCachedQuery(
		listKey,
		async () =>
			(await window.novelive.call('styleLibrary.list', {}).promise).styles,
	)
	useStyleEvents(() => void mutate())
	if (data === undefined)
		return { style: undefined, reload: () => void mutate() }
	return {
		style: data.find((entry) => entry.id === styleId) ?? null,
		reload: () => void mutate(),
	}
}

/* 模块级实时步骤进度：在列表页与详情页之间来回切换时保留进行中的
   detail / imagesDone / imagesTotal，避免回到详情页时短暂丢失进度；
   若测试替换了 window.novelive stub，则自动重置并重新订阅。 */
export type StyleProgressMap = Partial<Record<StyleStepName, StyleStepProgress>>
const emptyProgress: StyleProgressMap = {}
const progressByStyle = new Map<string, StyleProgressMap>()
const progressListeners = new Set<() => void>()
let boundNovelive: unknown
let offProgressBus: (() => void) | undefined
function resetProgressOnNewHost() {
	if (boundNovelive === window.novelive) return
	offProgressBus?.()
	offProgressBus = undefined
	progressByStyle.clear()
	boundNovelive = window.novelive
}

function ensureProgressSubscription() {
	resetProgressOnNewHost()
	if (offProgressBus || typeof window === 'undefined' || !window.novelive)
		return
	const offEvent = window.novelive.on('event', (envelope) => {
		if (
			envelope.scope !== 'app' ||
			!styleLibraryProgressEvent.check(envelope.event)
		)
			return
		const { payload } = envelope.event
		const prev = progressByStyle.get(payload.styleId) ?? {}
		progressByStyle.set(payload.styleId, {
			...prev,
			[payload.step]: {
				state: payload.state,
				detail: payload.detail,
				imagesDone: payload.imagesDone,
				imagesTotal: payload.imagesTotal,
			},
		})
		for (const listener of progressListeners) listener()
	})
	const offReady = window.novelive.on('creator.ready', () => {
		progressByStyle.clear()
		for (const listener of progressListeners) listener()
	})
	offProgressBus = () => {
		offEvent()
		offReady()
	}
}

function subscribeProgress(listener: () => void) {
	ensureProgressSubscription()
	progressListeners.add(listener)
	return () => {
		progressListeners.delete(listener)
		if (progressListeners.size === 0) {
			offProgressBus?.()
			offProgressBus = undefined
		}
	}
}

/**
 * 单个画风的实时步骤进度：消费 `styleLibrary.progress` 事件流。
 * 进度只是增量信号——步骤的最终状态以 style.steps（落盘/内存态）为准，
 * 这里只叠加 running 过程中的颗粒进度（detail、imagesDone/Total）。
 */
export function useStyleProgress(styleId: string): StyleProgressMap {
	return useSyncExternalStore(
		subscribeProgress,
		() => {
			resetProgressOnNewHost()
			return progressByStyle.get(styleId) ?? emptyProgress
		},
		() => emptyProgress,
	)
}

/* 参考图 blob URL 缓存：键 `styleId/file`。图片内容按文件路径区分版本
   （trials 按 id 命名、样本/原图按 refId 命名），同一路径重写不存在——
   确认样本/重画都产生新路径，所以缓存不需要随 version 失效。 */
const imageCache = new Map<
	string,
	{ url: string; refs: number; pending?: Promise<string | undefined> }
>()

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
	const binary = atob(base64)
	const bytes = new Uint8Array(binary.length)
	for (let index = 0; index < binary.length; index++)
		bytes[index] = binary.charCodeAt(index)
	return bytes
}

async function loadStyleImage(
	styleId: string,
	file: string,
): Promise<string | undefined> {
	try {
		const result = await window.novelive.call('styleLibrary.readFile', {
			styleId,
			file,
		}).promise
		const blob = new Blob([base64ToBytes(result.bytesBase64)], {
			type: result.mimeType,
		})
		return URL.createObjectURL(blob)
	} catch (error) {
		// 文件被删掉（弃用样本、删除参考）是预期内的竞争：返回空而不是错误，
		// 界面下一次 styleLibrary.changed 重读后自然不再引用这张图的 URL。
		if (commandError.check(error) && error.code === 'not_found')
			return undefined
		throw error
	}
}

function acquireStyleImage(
	styleId: string,
	file: string,
): {
	promise: Promise<string | undefined>
	release(): void
} {
	const key = `${styleId}/${file}`
	let entry = imageCache.get(key)
	if (!entry) {
		entry = { url: '', refs: 0 }
		imageCache.set(key, entry)
	}
	entry.refs += 1
	if (!entry.pending && !entry.url) {
		entry.pending = loadStyleImage(styleId, file)
			.then((url) => {
				const current = imageCache.get(key)
				if (url && current) current.url = url
				if (url && current && current.refs === 0) {
					// 加载途中所有订阅者都卸载了：立刻回收，不留在缓存里漏 URL。
					URL.revokeObjectURL(url)
					imageCache.delete(key)
					return undefined
				}
				return url
			})
			.finally(() => {
				const current = imageCache.get(key)
				if (current) current.pending = undefined
			})
	}
	const promise = entry.url
		? Promise.resolve(entry.url)
		: (entry.pending as Promise<string | undefined>)
	let released = false
	return {
		promise,
		release() {
			if (released) return
			released = true
			const current = imageCache.get(key)
			if (!current) return
			current.refs -= 1
			// 没有订阅者且不在加载中才回收：加载中的留给 finally 段处理，
			// 避免 URL 还没生成缓存项先丢、生成后无人 revoke 的泄漏。
			if (current.refs <= 0 && !current.pending) {
				if (current.url) URL.revokeObjectURL(current.url)
				imageCache.delete(key)
			}
		},
	}
}

export type StyleImageState = {
	url: string | undefined
	loading: boolean
}

/**
 * 读画风目录内一张图片的 blob URL 及加载状态；卸载时释放引用，
 * 最后一个订阅者离开时 revoke。文件不存在（已弃用/删除）返回 url: undefined, loading: false。
 */
export function useStyleImageState(
	styleId: string,
	file: string,
): StyleImageState {
	const [state, setState] = useState<StyleImageState>(() => ({
		url: undefined,
		loading: Boolean(file),
	}))
	useEffect(() => {
		if (!file) {
			setState({ url: undefined, loading: false })
			return
		}
		const cached = imageCache.get(`${styleId}/${file}`)
		if (cached?.url) {
			setState({ url: cached.url, loading: false })
		} else {
			setState({ url: undefined, loading: true })
		}
		let active = true
		const lease = acquireStyleImage(styleId, file)
		void lease.promise.then(
			(loaded) => {
				if (active) setState({ url: loaded, loading: false })
			},
			(error: unknown) => {
				if (isCreatorDown(error)) {
					if (active) setState({ url: undefined, loading: false })
					return
				}
				throw error
			},
		)
		return () => {
			active = false
			lease.release()
		}
	}, [styleId, file])
	return state
}

/**
 * 读画风目录内一张图片的 blob URL；卸载时释放引用，
 * 最后一个订阅者离开时 revoke。文件不存在（已弃用/删除）返回 undefined。
 */
export function useStyleImage(
	styleId: string,
	file: string,
): string | undefined {
	return useStyleImageState(styleId, file).url
}
