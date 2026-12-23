import type { OutlineSnapshot } from '@novelive/creator/contract'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { call } from './api'
import s from './OutlineBrief.module.css'

const shownChapters = 6

/** 目录确认卡里直接摆出要确认的东西：讲什么、有谁、每章发生什么。 */
export function OutlineBrief({ workId }: { workId: string }) {
	const { t } = useTranslation('sessions')
	const [outline, set] = useState<OutlineSnapshot>()
	useEffect(() => {
		let live = true
		void call('workflow.outline.get', { workId, limit: 40 }).then(
			(next) => live && set(next),
			() => {},
		)
		return () => {
			live = false
		}
	}, [workId])
	if (!outline?.overview) return null
	const chapters = outline.chapters.filter((c) => c.participatesInAdaptation)
	return (
		<div className={s.brief} data-testid="outline-brief">
			<p>{outline.overview}</p>
			{!!outline.cast?.length && (
				<p>
					<strong>{t('主要人物')}</strong> {outline.cast.join(t('、'))}
				</p>
			)}
			<ol>
				{chapters.slice(0, shownChapters).map((chapter) => (
					<li key={chapter.chapterId}>
						<strong>{chapter.title}</strong>
						{chapter.summary && <span>{chapter.summary}</span>}
					</li>
				))}
			</ol>
			{outline.adaptationCount > shownChapters && (
				<p className={s.more}>
					{t('一共 {{count}} 章，其余在「查看内容」里。', {
						count: outline.adaptationCount,
					})}
				</p>
			)}
		</div>
	)
}
