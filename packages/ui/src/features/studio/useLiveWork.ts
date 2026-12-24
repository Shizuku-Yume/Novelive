import { useEffect, useRef } from 'react'
import type { LibrarySelection as CurrentWork } from '../library'
import {
	call,
	onCreatorEvent,
	onCreatorReady,
	readRoles,
	thumbnail,
} from './api'

/** 侧栏里的当前作品是选中时的快照；改名、发布新章或画好主视觉后跟着更新。 */
export function useLiveWork(
	work: CurrentWork,
	onChange: (work: CurrentWork) => void,
) {
	const latest = useRef({ work, onChange })
	latest.current = { work, onChange }
	const { workId, imported } = work
	useEffect(() => {
		if (imported) return
		let revision = 0
		const load = async () => {
			const current = ++revision
			const [overview, series] = await Promise.all([
				readRoles(workId),
				call('crew.series', { workId }),
			])
			if (current !== revision) return
			const { work, onChange } = latest.current
			const volume = series.volumes.find((v) =>
				v.works.some((w) => w.workId === workId),
			)
			const cover = volume?.works.find((w) => w.workId === workId)?.cover
			const next = {
				...work,
				title: overview.title,
				published: overview.totals.published,
				chapters: overview.totals.total,
				volumeTitle: volume?.title ?? work.volumeTitle,
				coverUrl: work.coverUrl ?? (cover ? thumbnail(cover.src) : undefined),
			}
			if (
				(Object.keys(next) as (keyof CurrentWork)[]).some(
					(key) => next[key] !== work[key],
				)
			)
				onChange(next)
		}
		// 读不到时保留原来的快照；同一故障由制作组列表显示。
		const refresh = () => void load().catch(() => {})
		const off = onCreatorEvent(({ event }) => {
			if (event.type === 'crew.boardChanged' && event.payload.workId === workId)
				refresh()
		})
		const offReady = onCreatorReady(refresh)
		refresh()
		return () => {
			revision++
			off()
			offReady()
		}
	}, [workId, imported])
}
