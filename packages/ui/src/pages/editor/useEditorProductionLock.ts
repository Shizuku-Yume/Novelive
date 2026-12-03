import { productionSnapshotEvent } from '@novelive/creator/contract'
import { useEffect, useState } from 'react'
import { scoped } from '../../i18n'

const t = scoped('editor')

export type ProductionLock = {
	chapterId: string
	reason: string
}

/**
 * 编辑器 vs 制作流水线的冲突守卫（ED-2）：打开的章节正在制作/重做时，
 * 编辑会被中途覆盖或撞 stale_revision，编辑器在期间转入只读提示。
 * 状态来源唯一：production.get 快照 + production.snapshot 事件，
 * 与制作页、侧栏队列读同一份后端数据。
 */
export function useEditorProductionLock({
	workId,
	chapterId,
}: {
	workId: string
	chapterId: string | undefined
}): ProductionLock | null {
	const [producing, setProducing] = useState<string[]>([])
	useEffect(() => {
		if (!workId) return
		let active = true
		let revision = 0
		const apply = (chapters: { chapterId: string; status: string }[]) => {
			setProducing(
				chapters
					.filter((chapter) => chapter.status === 'producing')
					.map((chapter) => chapter.chapterId),
			)
		}
		const load = () => {
			const current = ++revision
			void window.novelive.call('production.get', { workId }).promise.then(
				(snapshot) => {
					if (active && current === revision) apply(snapshot.chapters)
				},
				() => {
					// 制作状态读不到时宁可不锁：编辑本身有修订号乐观锁兜底，
					// 锁错人比没锁更糟；读取失败在制作页有自己的错误面。
				},
			)
		}
		const offEvent = window.novelive.on('event', (envelope) => {
			if (envelope.scope !== 'work' || envelope.scopeId !== workId) return
			if (!productionSnapshotEvent.check(envelope.event)) return
			revision++
			apply(envelope.event.payload.chapters)
		})
		const offReady = window.novelive.on('creator.ready', load)
		load()
		return () => {
			active = false
			offEvent()
			offReady()
		}
	}, [workId])
	if (!chapterId || !producing.includes(chapterId)) return null
	return {
		chapterId,
		reason: t('本章正在重新制作，编辑可能在制作完成时被覆盖'),
	}
}
