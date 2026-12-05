import { useCallback, useSyncExternalStore } from 'react'

/**
 * 游玩门控的旁路事实源（NAV-1）：书库行的 published 计数是防抖重拉的结果，
 * 章节刚发布时落后 production.snapshot 几百毫秒。快照事件经 IPC 即时到达，
 * 这里记下每部作品最近一次快照里的已发布章节数，由 workNavDisabledReason
 * 与书库计数取较大者（发布是终态，只增不减）。
 *
 * 事件频率极高（制作中每秒多次快照），绝不能放进 AppShell 的 React state——
 * 那会让整个 `<Outlet>` 子树跟着重渲染。独立外部存储 + useSyncExternalStore：
 * 只有真正读取计数的组件（侧边栏作品导航）订阅，AppShell 本体与页面子树
 * 完全不感知快照流。
 */
export type SnapshotPublishedStore = {
	/** 当前各作品已发布章节数的只读视图（身份稳定：无变化时返回同一引用）。 */
	getSnapshot(): ReadonlyMap<string, number>
	/** 订阅计数变化；返回取消订阅函数。 */
	subscribe(listener: () => void): () => void
	/** 记入一次快照观察；计数只增不减，未变化时不通知。 */
	observe(workId: string, publishedCount: number): void
}

export function createSnapshotPublishedStore(): SnapshotPublishedStore {
	let published: ReadonlyMap<string, number> = new Map()
	const listeners = new Set<() => void>()
	return {
		getSnapshot() {
			return published
		},
		subscribe(listener) {
			listeners.add(listener)
			return () => {
				listeners.delete(listener)
			}
		},
		observe(workId, publishedCount) {
			if ((published.get(workId) ?? 0) >= publishedCount) return
			const next = new Map(published)
			next.set(workId, publishedCount)
			published = next
			for (const listener of listeners) listener()
		},
	}
}

/** 从 production.snapshot 事件负载提取观察参数（纯函数，便于单测）。 */
export function publishedCountFromSnapshot(snapshot: {
	workId: string
	chapters: readonly { status: string }[]
}): { workId: string; count: number } {
	return {
		workId: snapshot.workId,
		count: snapshot.chapters.filter((chapter) => chapter.status === 'published')
			.length,
	}
}

/**
 * React 侧读取：快照值选定为「这一部作品」的计数原语——
 * useSyncExternalStore 以 Object.is 比较快照值，其他作品的 observe
 * 虽触发通知，但本作品计数未变时组件不重渲染（粒度精确到作品）。
 */
export function useSnapshotPublishedCount(
	store: SnapshotPublishedStore,
	workId: string | undefined,
): number | undefined {
	const subscribe = useCallback(
		(listener: () => void) => store.subscribe(listener),
		[store],
	)
	const getSnapshot = useCallback(
		() => (workId ? store.getSnapshot().get(workId) : undefined),
		[store, workId],
	)
	return useSyncExternalStore(subscribe, getSnapshot)
}

/**
 * ShellOutletContext 的纯构建器：所有输入显式传入，输出按键透传——
 * AppShell 用 useMemo 包住它，输出身份只随真实输入变化，消费页面不因
 * 无关 shell 状态（高频快照、未处理通知）重渲染。公开键与历史版本一致。
 */
export function buildShellOutletContext<T extends object>(input: T): T {
	return { ...input }
}
