import { lookName } from '@novelive/format/model'
import { scoped } from '../../i18n'
import { KvRow } from '../../kit'
import type { Archive } from './api'
import s from './Bible.module.css'

const t = scoped('bible')

/** 分开列出未画的立绘和只在插画里出现的造型。 */
export function PlannedLooks({
	looks,
	chapter,
}: {
	looks: NonNullable<Archive['bible']['character'][number]['costumes']>
	chapter: (id?: string) => string | undefined
}) {
	if (!looks.length) return null
	const group = (title: string, items: typeof looks) =>
		items.length > 0 && (
			<section>
				<h3>{title}</h3>
				{items.map(({ id, name, description, fromChapter }) => (
					<KvRow key={id} align="start" label={lookName({ name, description })}>
						{description}
						{chapter(fromChapter) && (
							<span className={s.hint}>
								{t('{{chapter}}起', { chapter: chapter(fromChapter) })}
							</span>
						)}
					</KvRow>
				))}
			</section>
		)
	return (
		<>
			{group(
				t('还没画的造型'),
				looks.filter((look) => !look.eventOnly),
			)}
			{group(
				t('仅用于事件插画'),
				looks.filter((look) => look.eventOnly),
			)}
		</>
	)
}
