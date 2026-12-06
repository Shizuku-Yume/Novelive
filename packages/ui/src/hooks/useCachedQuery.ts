import { useEffect, useRef, useState } from 'react'

/** 轻量内存 SWR 缓存：路由切换时立即用陈旧数据渲染、后台重验，
    避免 bare <Outlet> 冷挂载带来的 spinner 闪屏与重复 IPC。 */

export type CacheEntry<T> = {
	data: T | undefined
	error: unknown
	/** 最近一次成功/失败落盘的时间戳（ms）；0 表示从未完成 */
	updatedAt: number
}

export type QueryCache = {
	get<T>(key: string): CacheEntry<T> | undefined
	set<T>(key: string, entry: CacheEntry<T>): void
	/** 精确命中删除；以 `prefix` 结尾（`keyOrPrefix` 无精确命中且按前缀匹配到条目）时整段失效。
	    失效同时递增命中 key 的 epoch：进行中的请求被取代——下一次 mutate/revalidate
	    必定发起新 fetch 而不是并入失效前的 in-flight，被取代的迟到响应也不写回缓存。 */
	invalidate(keyOrPrefix: string): void
	clear(): void
	/** 每个 key 的去重 in-flight Promise 与其启动时的 epoch；外部只读用于测试断言 */
	inflight: Map<string, { promise: Promise<unknown>; epoch: number }>
	/** 每个 key 的世代计数：invalidate/clear 递增，响应只在捕获世代仍匹配时落盘 */
	epochOf(key: string): number
	bumpEpoch(key: string): void
}

/** 纯缓存核心（无 React 依赖，可单测）：模块级共享实例与 hook 都基于它。 */
export function createQueryCache(): QueryCache {
	const entries = new Map<string, CacheEntry<unknown>>()
	const inflight = new Map<
		string,
		{ promise: Promise<unknown>; epoch: number }
	>()
	const epochs = new Map<string, number>()
	const bump = (key: string) => epochs.set(key, (epochs.get(key) ?? 0) + 1)
	return {
		get<T>(key: string) {
			return entries.get(key) as CacheEntry<T> | undefined
		},
		set<T>(key: string, entry: CacheEntry<T>) {
			entries.set(key, entry)
		},
		invalidate(keyOrPrefix: string) {
			if (entries.delete(keyOrPrefix) || inflight.has(keyOrPrefix)) {
				bump(keyOrPrefix)
				inflight.delete(keyOrPrefix)
				return
			}
			for (const key of new Set([...entries.keys(), ...inflight.keys()])) {
				if (key.startsWith(keyOrPrefix)) {
					entries.delete(key)
					inflight.delete(key)
					bump(key)
				}
			}
		},
		clear() {
			for (const key of new Set([...entries.keys(), ...inflight.keys()])) {
				bump(key)
			}
			entries.clear()
			inflight.clear()
		},
		inflight,
		epochOf(key: string) {
			return epochs.get(key) ?? 0
		},
		bumpEpoch: bump,
	}
}

const sharedCache = createQueryCache()

/** 让某个 key（或前缀）的缓存失效；下次挂载/聚焦时重新拉取 */
export function invalidateCachedQuery(keyOrPrefix: string): void {
	sharedCache.invalidate(keyOrPrefix)
}

/** 清空全部缓存（如登出/切换工作区时） */
export function clearCachedQueries(): void {
	sharedCache.clear()
}

export function useCachedQuery<T>(
	key: string | null,
	fetcher: () => Promise<T>,
	options?: { staleMs?: number },
): {
	data: T | undefined
	error: unknown
	/** true 表示还没有任何数据（首次加载）；有陈旧数据后台重验时为 false */
	isLoading: boolean
	/** true 表示正在后台重验（无论是否已有数据） */
	isValidating: boolean
	/** 手动触发重验 */
	mutate: () => Promise<void>
} {
	const staleMs = options?.staleMs ?? 0
	const cached = key === null ? undefined : sharedCache.get<T>(key)
	const [snapshot, setSnapshot] = useState<{
		key: string | null
		data: T | undefined
		error: unknown
		updatedAt: number
	}>(() => ({
		key,
		data: cached?.data,
		error: cached?.error,
		updatedAt: cached?.updatedAt ?? 0,
	}))
	const [isValidating, setIsValidating] = useState(false)

	// key 变化时立刻呈现新 key 的陈旧快照（无则为空），避免把上一个 key 的数据错配到新页面
	if (snapshot.key !== key) {
		const nextCached = key === null ? undefined : sharedCache.get<T>(key)
		setSnapshot({
			key,
			data: nextCached?.data,
			error: nextCached?.error,
			updatedAt: nextCached?.updatedAt ?? 0,
		})
	}

	const fetcherRef = useRef(fetcher)
	fetcherRef.current = fetcher
	// 当前 key 的 ref：fetch 启动后 key 可能变化，过期响应据此丢弃
	const keyRef = useRef(key)
	keyRef.current = key
	// 组件存活标记：卸载后忽略迟到的响应，杜绝 setState-on-unmounted 与过期写入
	const aliveRef = useRef(true)
	useEffect(() => {
		aliveRef.current = true
		return () => {
			aliveRef.current = false
		}
	}, [])

	const revalidateRef = useRef<() => Promise<void>>(async () => {})
	revalidateRef.current = async () => {
		const currentKey = keyRef.current
		if (currentKey === null) return
		// invalidate/clear 会递增 epoch 并摘除 inflight：失效前启动的请求即使仍在
		// 途也不被并入——这里捕获的世代与入站记录不一致时直接另起新 fetch，
		// 被取代的迟到响应在下方世代比对处被丢弃，不写回缓存。
		const epoch = sharedCache.epochOf(currentKey)
		const pending = sharedCache.inflight.get(currentKey)
		let promise: Promise<T>
		if (pending && pending.epoch === epoch) {
			promise = pending.promise as Promise<T>
		} else {
			promise = fetcherRef.current()
			sharedCache.inflight.set(currentKey, { promise, epoch })
		}
		if (aliveRef.current) setIsValidating(true)
		const superseded = () => sharedCache.epochOf(currentKey) !== epoch
		try {
			const data = await promise
			if (!superseded()) {
				const entry = { data, error: undefined, updatedAt: Date.now() }
				sharedCache.set(currentKey, entry)
				// key 已变或已卸载时不写本地 state（缓存仍保留，供下次挂载使用）
				if (aliveRef.current && currentKey === keyRef.current) {
					setSnapshot({ key: currentKey, ...entry })
				}
			}
		} catch (error) {
			if (!superseded()) {
				const prev = sharedCache.get<T>(currentKey)
				const entry = {
					data: prev?.data,
					error,
					updatedAt: Date.now(),
				}
				sharedCache.set(currentKey, entry)
				if (aliveRef.current && currentKey === keyRef.current) {
					setSnapshot({ key: currentKey, ...entry })
				}
			}
		} finally {
			const record = sharedCache.inflight.get(currentKey)
			if (record?.promise === promise) sharedCache.inflight.delete(currentKey)
			if (aliveRef.current && currentKey === keyRef.current) {
				setIsValidating(false)
			}
		}
	}

	useEffect(() => {
		if (key === null) return
		const entry = sharedCache.get<T>(key)
		const fresh = entry && Date.now() - entry.updatedAt < staleMs
		if (!fresh) void revalidateRef.current()
	}, [key, staleMs])

	return {
		data: snapshot.data,
		error: snapshot.error,
		isLoading: snapshot.data === undefined && snapshot.error === undefined,
		isValidating,
		mutate: () => revalidateRef.current(),
	}
}
