import { type CommandOutput, commandError } from '@novelive/creator/contract'
import { useCallback, useEffect, useRef, useState } from 'react'

/**
 * 书库的唯一事实来源：AppShell 挂一次 `useLibraryStore`，经 outlet context
 * 分发给所有页面（`ShellOutletContext['library']`），替代每个页面各自的
 * `library.list` 拉取。
 *
 * 实时性：
 * - `production.snapshot` / `production.queue` 事件说明作品状态变了
 *   （发布计数、卷合并、导入核对都会改书库行），触发一次防抖刷新；
 * - `creator.ready`（创作端重连）全量重读；
 * - `creator.down` 进入 error 之外的中断态由 shell 横幅表达，这里保留
 *   最后一次成功的数据（书库内容不因断开而消失）。
 *
 * `library.changed` 事件（library.relocate/remove、导入注册、卸载等
 * 绑定层变化在创作端广播）同样触发防抖刷新——播放器路由在 AppShell
 * 之外、调不到 refresh() 的改动也靠它保持新鲜；其余改动由调用方触发
 * `refresh()`（或事件流自然覆盖）。
 */

export type LibraryWorks = CommandOutput<'library.list'>['works']
export type LibraryWork = LibraryWorks[number]
export type LibraryUnreadable = CommandOutput<'library.list'>['unreadable']

export type LibraryStore = {
	status: 'loading' | 'ready' | 'error'
	works: LibraryWorks
	unreadable: LibraryUnreadable
	error: string | null
	refresh(): Promise<void>
}

/** 事件密集时（制作中每秒多次快照）合并成一次拉取。 */
const refreshDebounceMs = 400

export function useLibraryStore(): LibraryStore {
	const [status, setStatus] = useState<LibraryStore['status']>('loading')
	const [works, setWorks] = useState<LibraryWorks>([])
	const [unreadable, setUnreadable] = useState<LibraryUnreadable>([])
	const [error, setError] = useState<string | null>(null)
	// 单实例事实源：同时最多一个在途请求；事件触发的新请求等它落地后再说，
	// 避免书库行在并发响应间来回抖动。
	const generation = useRef(0)
	const inFlight = useRef<Promise<void> | undefined>(undefined)
	const queued = useRef(false)
	const debounceTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
		undefined,
	)

	const fetchNow = useCallback((): Promise<void> => {
		if (inFlight.current) {
			// 已有在途请求时排一次尾随重读。返回的 promise 必须链到那次
			// 尾随 fetch 本身——否则 mutation 之后 await refresh() 的调用方
			// 拿到的是 mutation 之前就发出的旧数据，界面把刚删掉的作品又
			// 渲染回来一拍（可见的闪烁）。在途请求落地时它的 finally 已经
			// 把尾随 fetch 启动并写回 inFlight.current，所以这里直接取回；
			// 取不到（理论上队列已被消费）才退化为立刻自己拉一次。
			// 注意绝不能在这里再调一次裸 fetchNow()：那会对尾随 fetch 再排
			// 一次队，链式等待永远落在「再下一次」上，refresh 永不兑现。
			queued.current = true
			return inFlight.current.then(
				() => inFlight.current ?? fetchNow(),
				() => inFlight.current ?? fetchNow(),
			)
		}
		const current = ++generation.current
		const request = window.novelive.call('library.list', {})
		const running = request.promise.then(
			(value) => {
				if (generation.current < current) return
				setWorks(value.works)
				setUnreadable(value.unreadable)
				setError(null)
				setStatus('ready')
			},
			(cause: unknown) => {
				if (generation.current < current) return
				// 取消与创作端断开不算失败：断开已有醒目的中断横幅，
				// 书库保留最后一次数据，重连后 creator.ready 触发重读。
				if (
					commandError.check(cause) &&
					(cause.code === 'cancelled' || cause.code === 'creator_down')
				)
					return
				setError(
					cause instanceof Error && cause.message
						? cause.message
						: String(cause),
				)
				setStatus('error')
			},
		)
		const tracked = running.finally(() => {
			if (inFlight.current === tracked) {
				inFlight.current = undefined
				if (queued.current) {
					queued.current = false
					void fetchNow()
				}
			}
		})
		inFlight.current = tracked
		// finally 返回的 promise 不消费 rejection：错误已在 running 的拒绝
		// 分支里变成状态，这里吞掉只是避免浮空 promise 噪音。
		tracked.catch(() => {})
		return tracked
	}, [])

	const scheduleRefresh = useCallback(() => {
		clearTimeout(debounceTimer.current)
		debounceTimer.current = setTimeout(() => {
			debounceTimer.current = undefined
			void fetchNow()
		}, refreshDebounceMs)
	}, [fetchNow])

	useEffect(() => {
		const onEvent = (envelope: { scope: string; event: { type: string } }) => {
			if (
				envelope.event.type === 'production.snapshot' ||
				envelope.event.type === 'production.queue' ||
				// library.relocate/remove 与导入注册路径在创作端广播
				// library.changed——绑定层的变化不经过 production 事件，
				// 播放器（AppShell 之外）里的重新定位也靠它保持新鲜。
				envelope.event.type === 'library.changed'
			)
				scheduleRefresh()
		}
		const offEvent = window.novelive.on('event', onEvent)
		const offReady = window.novelive.on('creator.ready', () => void fetchNow())
		let active = true
		void window.novelive.host.appState().then(
			(state) => {
				if (active && state.creator === 'ready') void fetchNow()
			},
			() => {
				// 主机状态都读不到时靠 creator.ready / 首次事件触发；
				// 书库停在 loading，shell 的中断横幅说明原因。
			},
		)
		return () => {
			active = false
			offEvent()
			offReady()
			clearTimeout(debounceTimer.current)
			generation.current++
		}
	}, [fetchNow, scheduleRefresh])

	const refresh = useCallback(async () => {
		await fetchNow()
	}, [fetchNow])

	return { status, works, unreadable, error, refresh }
}
