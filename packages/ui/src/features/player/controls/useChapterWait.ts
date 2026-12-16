import {
	chapterChangedEvent,
	crewSummaryEvent,
} from '@novelive/creator/contract'
import type { PlaybackMode } from '@novelive/player/contract'
import { useEffect } from 'react'
import { formatErrorText, humanizeError } from '../../../format/errors'
import { scoped } from '../../../i18n'
import type { ControlChapter } from './PlayerControls'

const t = scoped('player')

type PlayerChapterList = {
	chapters: readonly {
		chapterId: string
		title: string
		published: boolean
		playable?: boolean
		progress: string
	}[]
}

/**
 * 章末等待下一章发布（IPC-13）：事件驱动，不再轮询。
 * - 初始一次性 `production.playerStatus` 取当前发布状态；
 * - 之后订阅章节与制作摘要变化，重读实际可玩状态。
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
			if (ready?.playable ?? ready?.published) {
				if (loading) return
				loading = true
				cancelled = true
				void loadChapter(undefined, ready.chapterId, mode, true)
			} else
				setChapters((previous) =>
					result.chapters.map((chapter) => ({
						...chapter,
						published: chapter.playable ?? chapter.published,
						read:
							previous.find((item) => item.chapterId === chapter.chapterId)
								?.read ?? false,
					})),
				)
		}
		const fetchStatus = () => {
			if (cancelled) return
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
		}
		// 初始一次性拉取：覆盖事件订阅建立之前已经发布的边界。
		fetchStatus()
		// 之后事件驱动：收到章节变更或制作组摘要事件时刷新发布状态。
		const off = window.novelive.on('event', ({ scope, scopeId, event }) => {
			if (scope !== 'work' || scopeId !== work) return
			if (!chapterChangedEvent.check(event) && !crewSummaryEvent.check(event))
				return
			fetchStatus()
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
