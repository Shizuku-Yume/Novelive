import { useEffect, useState } from 'react'
import { formatVolumeLabel } from '../../format/chapter'
import { scoped } from '../../i18n'
import type { EditorPageError } from './page-error'
import { toPageError } from './page-error'

const t = scoped('editor')

export interface WorkChapterEntry {
	chapterId: string
	index: number
	title: string
	published: boolean
}

export function useEditorWorkInfo({
	id,
	chapterIdParam,
	setError,
}: {
	id: string
	chapterIdParam: string | null
	setError(error: EditorPageError | null): void
}) {
	const [workEyebrow, setWorkEyebrow] = useState<string>()
	const [workVolumeId, setWorkVolumeId] = useState<string>()
	const [workChapters, setWorkChapters] = useState<WorkChapterEntry[]>()

	useEffect(() => {
		const pending = window.novelive.call('library.list', {})
		pending.promise.then(
			(library) => {
				const item = library.works.find((entry) => entry.workId === id)
				setWorkEyebrow(
					item &&
						(item.project
							? t('{{series}} · {{volume}}', {
									series: item.project.seriesTitle,
									volume: formatVolumeLabel({
										index: item.project.volumeIndex,
									}),
								})
							: item.title),
				)
				setWorkVolumeId(item?.project?.volumeId)
			},
			() => {
				setWorkEyebrow(undefined)
				setWorkVolumeId(undefined)
			},
		)
		return () => pending.cancel()
	}, [id])
	// biome-ignore lint/correctness/useExhaustiveDependencies: setError 是稳定的 state setter，依赖保持与原内联效果一致
	useEffect(() => {
		const pending = window.novelive.call('production.playerStatus', {
			workId: id,
		})
		pending.promise.then(
			(status) =>
				setWorkChapters(
					status.chapters.map((item, index) => ({
						chapterId: item.chapterId,
						index: index + 1,
						title: item.title,
						published: item.published,
					})),
				),
			(cause) => {
				setWorkChapters([])
				// 没有深层链接时章节清单是唯一入口；拉不到就如实报错，
				// 不谎称「这部作品还没有章节」。
				if (!chapterIdParam) setError(toPageError(cause))
			},
		)
		return () => pending.cancel()
	}, [id, chapterIdParam])

	return { workEyebrow, workVolumeId, workChapters }
}
