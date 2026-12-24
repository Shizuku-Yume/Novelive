import { lookName } from '@novelive/format/model'
import { scoped } from '../../i18n'
import { KvRow } from '../../kit'
import type { Archive } from './api'
import s from './Bible.module.css'

const t = scoped('bible')

/** 设定里写好、还没画出来的造型。 */
export function PlannedLooks({
	looks,
	chapter,
}: {
	looks: NonNullable<Archive['bible']['character'][number]['costumes']>
	chapter: (id?: string) => string | undefined
}) {
	if (!looks.length) return null
	return (
		<section>
			<h3>{t('还没画的造型')}</h3>
			{looks.map(({ id, name, description, fromChapter }) => (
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
}
