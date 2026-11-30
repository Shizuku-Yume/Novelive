import { CircleAlert } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { ToastFn } from '../../components/Toast'
import { formatVolumeLabel } from '../../format/chapter'
import { formatErrorText, humanizeError } from '../../format/errors'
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
	toast,
}: {
	id: string
	chapterIdParam: string | null
	setError(error: EditorPageError | null): void
	toast: ToastFn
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
			(cause) => {
				setWorkEyebrow(undefined)
				setWorkVolumeId(undefined)
				setError(toPageError(cause))
			},
		)
		return () => pending.cancel()
	}, [id, setError])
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
				// 章节清单读取失败必须始终可见：没有深层链接时它是进入编辑器的
				// 唯一入口，用阻塞性错误层如实报错，不谎称「这部作品还没有章节」；
				// 有深层链接时编辑器仍能经 editor.open 打开，但章节切换器会退化，
				// 以 toast 提示创作者，workChapters 留在 undefined（读取中/未知），
				// 绝不伪装成空清单。
				if (!chapterIdParam) setError(toPageError(cause))
				else
					toast(
						`${t('无法读取章节清单，请重试。')} ${formatErrorText(humanizeError(cause))}`,
						CircleAlert,
					)
			},
		)
		return () => pending.cancel()
	}, [id, chapterIdParam, setError, toast])

	return { workEyebrow, workVolumeId, workChapters }
}
