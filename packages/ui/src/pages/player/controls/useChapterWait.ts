import { productionSnapshotEvent } from '@novelive/creator/contract'
import { useEffect } from 'react'
import type { PlaybackMode } from '../../../../../player/src/contract/progress'
import { formatErrorText, humanizeError } from '../../../format/errors'
import { scoped } from '../../../i18n'
import type { ControlChapter } from './PlayerControls'

const t = scoped('player')

type PlayerChapterList = {
	chapters: readonly {
		chapterId: string
		title: string
		published: boolean
		progress: string
	}[]
}

/**
 * 章末等待下一章发布（IPC-13）：事件驱动，不再轮询。
 * - 初始一次性 `production.playerStatus` 取当前发布状态；
 * - 之后订阅创作端 `production.snapshot` 作品事件，快照里的章节
 *   `status === 'published'` 就是发布的唯一事实来源（与制作页一致）；
 * - 下一章发布时自动载入开头。无间隔、无后台空转，窗口隐藏也没有请求。
 */
export function useChapterWait({
	workId,
	current,
	ended,
	nextChapterId,
	nextChapterPublished,
	nextChapterRead,
	directory,
	loadChapter,
	setChapters,
	onError,
	offline = false,
}: {
	offline?: boolean
	workId?: string
	current?: { chapterId: string; mode: PlaybackMode }
	ended: boolean
	nextChapterId?: string
	nextChapterPublished: boolean
	nextChapterRead: boolean
	directory?: string
	loadChapter(
		directory: undefined,
		chapterId: string,
		mode: PlaybackMode,
		waitForClick: boolean,
	): Promise<unknown>
	setChapters(update: (chapters: ControlChapter[]) => ControlChapter[]): void
	onError(message: string): void
}) {
	const waiting = !offline && ended && !nextChapterPublished
	useEffect(() => {
		if (!waiting || !nextChapterId || !workId) return
		window.dispatchEvent(
			new CustomEvent('novelive:player-waiting', { detail: workId }),
		)
		return () => {
			window.dispatchEvent(
				new CustomEvent('novelive:player-waiting', { detail: null }),
			)
		}
	}, [waiting, nextChapterId, workId])
	useEffect(() => {
		if (!ended || !current || !workId || !nextChapterId) return
		const mode = nextChapterRead ? 'reread' : 'main'
		if (nextChapterPublished) {
			void loadChapter(undefined, nextChapterId, mode, true)
			return
		}
		if (!waiting) return
		const work = workId
		let cancelled = false
		let loading = false
		function applyChapters(result: PlayerChapterList) {
			if (cancelled) return
			const ready = result.chapters.find(
				(chapter) => chapter.chapterId === nextChapterId,
			)
			if (ready?.published) {
				if (loading) return
				loading = true
				cancelled = true
				void loadChapter(undefined, ready.chapterId, mode, true)
			} else
				setChapters((previous) =>
					result.chapters.map((chapter) => ({
						...chapter,
						read:
							previous.find((item) => item.chapterId === chapter.chapterId)
								?.read ?? false,
					})),
				)
		}
		// 初始一次性拉取：覆盖事件订阅建立之前已经发布的边界。
		window.novelive
			.call('production.playerStatus', {
				workId: work,
				...(directory ? { directory } : {}),
			})
			.promise.then(applyChapters, (error: unknown) => {
				if (!cancelled)
					onError(
						`${t('无法更新章节制作进度，请重试。')} ${formatErrorText(humanizeError(error))}`,
					)
			})
		// 之后纯事件驱动：制作快照是发布状态的唯一事实来源（spec 规则 5）。
		const off = window.novelive.on('event', ({ scope, scopeId, event }) => {
			if (scope !== 'work' || scopeId !== work) return
			if (!productionSnapshotEvent.check(event)) return
			applyChapters({
				chapters: event.payload.chapters.map((chapter) => ({
					chapterId: chapter.chapterId,
					title: event.payload.chapterTitles?.[chapter.chapterId] ?? '',
					published: chapter.status === 'published',
					progress:
						chapter.status === 'producing'
							? t('制作中')
							: chapter.status === 'published'
								? t('已发布')
								: t('等待'),
				})),
			})
		})
		return () => {
			cancelled = true
			off()
		}
	}, [
		ended,
		current,
		workId,
		nextChapterId,
		nextChapterPublished,
		nextChapterRead,
		waiting,
		directory,
		loadChapter,
		setChapters,
		onError,
	])
}
