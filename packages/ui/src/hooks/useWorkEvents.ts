import {
	type BibleChangedEvent,
	bibleChangedEvent,
	type ChapterChangedEvent,
	chapterChangedEvent,
} from '@novelive/creator/contract'
import { useEffect, useRef } from 'react'

const validators = {
	'chapter.changed': chapterChangedEvent,
	'bible.changed': bibleChangedEvent,
} as const

export type WorkEventKind = keyof typeof validators

type WorkEventPayload = {
	'chapter.changed': ChapterChangedEvent['payload']
	'bible.changed': BibleChangedEvent['payload']
}

/**
 * 作品级失效事件的订阅钩子（chapter.changed / bible.changed）：
 * 创作端的每个写入路径（编辑、撤销、重写应用、提议确认、综合提交、章节发布）
 * 都会发布对应事件；界面按 workId 过滤后触发 handler 重新加载，
 * 替代原先渲染进程内部转发、跨界面就丢失的 DOM CustomEvent。
 * handler 经 ref 跟随最新渲染，订阅只随 kind/workId 重建。
 */
export function useWorkEvent<K extends WorkEventKind>(
	kind: K,
	workId: string | undefined,
	handler: (payload: WorkEventPayload[K]) => void,
) {
	const handlerRef = useRef(handler)
	handlerRef.current = handler
	useEffect(() => {
		if (!workId) return
		return window.novelive.on('event', (envelope) => {
			if (envelope.scope !== 'work' || envelope.scopeId !== workId) return
			if (!validators[kind].check(envelope.event)) return
			handlerRef.current(envelope.event.payload as WorkEventPayload[K])
		})
	}, [kind, workId])
}
