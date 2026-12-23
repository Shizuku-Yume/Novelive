import { useEffect, useState } from 'react'
import { display } from '../../format/display'
import { scoped } from '../../i18n'
import { ZoomTile } from '../../kit'
import { image, type Original, readOriginals } from './api'
import s from './Bible.module.css'

const t = scoped('bible')

export function useOriginals(
	workId: string,
	version: number,
	fail: (error: unknown) => void,
) {
	const [rows, set] = useState<Original[]>([])
	// biome-ignore lint/correctness/useExhaustiveDependencies: fail 只在出错时用，换引用不必重读
	useEffect(() => {
		void version
		let live = true
		void readOriginals(workId).then(
			(value) => {
				if (live) set(value)
			},
			(error) => {
				if (live) fail(error)
			},
		)
		return () => {
			live = false
		}
	}, [workId, version])
	return rows
}

/** 原书插图；给了 `of` 时只列画着这个角色或地点的。 */
export function Originals({
	rows,
	names,
	of,
}: {
	rows: Original[]
	names: ReadonlyMap<string, string>
	of?: string
}) {
	const shown = of
		? rows.filter((row) => row.subjects?.some(({ id }) => id === of))
		: rows
	if (!shown.length) return null
	return (
		<section>
			<h3>{t('原书插图')}</h3>
			<div className={s.grid}>
				{shown.map((row) => (
					<ZoomTile
						key={row.illustrationId}
						variant="portrait"
						fit="contain"
						src={image(row.cachePath)}
						alt={display(row.note, t('原书插图'))}
						caption={
							(row.subjects ?? [])
								.flatMap(({ id }) => names.get(id) ?? [])
								.join(t('、')) || row.chapterTitle
						}
					/>
				))}
			</div>
		</section>
	)
}
