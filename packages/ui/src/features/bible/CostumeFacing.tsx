import type { CommandInput } from '@novelive/creator/contract'
import { useState } from 'react'
import { humanizeError } from '../../format/errors'
import { scoped } from '../../i18n'
import { SegmentedTabs } from '../../kit'
import { call } from '../source'
import { ArtView } from './Art'
import type { Art } from './api'
import s from './Bible.module.css'

const t = scoped('bible')
type Facing = CommandInput<'bibleAssets.setCostumeFacing'>['facing']

type Registration = {
	workId: string
	volumeId: string
	facings?: Facing[]
	fail: (message: string) => void
}

export function CostumeTrays({
	visual,
	lookLabel,
	refresh,
	...registration
}: Registration & {
	visual: Art[]
	lookLabel: (art: Art) => string
	refresh: () => void
}) {
	return (['character', 'expression'] as const).map((kind) => {
		const items = visual.filter((a) => a.kind === kind && a.currentContent)
		if (!items.length) return null
		return (
			<section key={kind}>
				<h3>{kind === 'character' ? t('造型') : t('表情')}</h3>
				<div className={s.grid}>
					{items.map((art) => {
						const name = lookLabel(art)
						return (
							<div className={s.tools} key={art.assetId}>
								<ArtView
									art={art}
									name={name}
									variant={kind === 'character' ? 'look' : 'expression'}
									refresh={refresh}
								/>
								{kind === 'character' &&
									art.status === 'drawn' &&
									art.currentContent && (
										<CostumeFacing
											{...registration}
											name={name}
											assetId={art.assetId}
											contentId={art.currentContent.contentId}
										/>
									)}
							</div>
						)
					})}
				</div>
			</section>
		)
	})
}

function CostumeFacing({
	workId,
	volumeId,
	name,
	assetId,
	contentId,
	facings,
	fail,
}: Registration & {
	name: string
	assetId: string
	contentId: string
}) {
	const [pending, setPending] = useState(0)
	const current = facings?.find(
		(row) => row.assetId === assetId && row.contentId === contentId,
	)
	const direction = current?.direction ?? 'unknown'
	const asymmetric = current?.asymmetric
	const detail =
		asymmetric === undefined ? 'unknown' : asymmetric ? 'yes' : 'no'
	async function save(
		field: 'direction' | 'asymmetric',
		direction: Facing['direction'],
		asymmetric?: boolean,
	) {
		setPending((count) => count + 1)
		try {
			await call('bibleAssets.setCostumeFacing', {
				workId,
				volumeId,
				field,
				facing: {
					assetId,
					contentId,
					direction,
					...(asymmetric !== undefined ? { asymmetric } : {}),
				},
			})
		} catch (error) {
			fail(humanizeError(error).message)
		} finally {
			setPending((count) => count - 1)
		}
	}
	const label = `${name} · ${t('画面朝向')}`
	return (
		<div className={s.facing} aria-busy={pending > 0}>
			<span className={s.hint}>{t('画面朝向')}</span>
			<SegmentedTabs<Facing['direction']>
				size="sm"
				ariaLabel={label}
				value={direction}
				items={[
					{ value: 'unknown', label: t('未知') },
					{ value: 'left', label: t('朝左') },
					{ value: 'front', label: t('正面') },
					{ value: 'right', label: t('朝右') },
				]}
				onChange={(value) => {
					if (value !== direction) void save('direction', value)
				}}
			/>
			<span className={s.hint}>{t('非对称细节')}</span>
			<SegmentedTabs<'unknown' | 'yes' | 'no'>
				size="sm"
				ariaLabel={`${name} · ${t('非对称细节')}`}
				value={detail}
				items={[
					{ value: 'unknown', label: t('未判断') },
					{ value: 'yes', label: t('有') },
					{ value: 'no', label: t('无') },
				]}
				onChange={(value) => {
					if (value !== detail)
						void save(
							'asymmetric',
							direction,
							value === 'unknown' ? undefined : value === 'yes',
						)
				}}
			/>
		</div>
	)
}
