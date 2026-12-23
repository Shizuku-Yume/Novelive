import type { SessionEntryDto } from '@novelive/creator/contract'
import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { display } from '../../format/display'
import { humanizeError } from '../../format/errors'
import { useCachedQuery } from '../../hooks/useCachedQuery'
import { Details, ErrorNotice, Spinner, ZoomTile } from '../../kit'
import { CandidateList, useCandidates } from '../candidates'
import { AutoImageReview } from '../settings'
import { imageUrl } from './api'
import { useSessions } from './host'
import s from './Sessions.module.css'

export const hasEntryResults = (entry: SessionEntryDto) =>
	Boolean(entry.scriptDraft || entry.card?.candidateIds?.length)

function useCardAsset(workId: string, assetId: string) {
	return useCachedQuery(
		JSON.stringify(['card-asset', workId, assetId]),
		async () =>
			(
				await window.novelive.call('bibleAssets.get', {
					workId,
					assetId,
					limit: 1,
				}).promise
			).asset,
	)
}

/** 待确认的就是现用图时，直接摆在确认卡里。 */
/** 等着选的几张候选；能点开看大图。 */
export function CandidatePicks({
	candidates,
	value,
	pick,
	cast,
}: {
	/** 立绘竖着摆全身，其余按横幅画面。 */
	cast: boolean
	candidates: readonly { candidateId: string; cachePath?: string | null }[]
	value?: string
	pick?: (candidateId: string) => void
}) {
	const { t } = useTranslation('sessions')
	return (
		<div className={s.actions}>
			{candidates.map(({ candidateId, cachePath }, i) => {
				const label = t('候选 {{n}}', { n: i + 1 })
				return (
					<ZoomTile
						variant={cast ? 'look' : 'scene'}
						fit={cast ? 'contain' : undefined}
						key={candidateId}
						src={cachePath ? imageUrl(cachePath) : undefined}
						caption={label}
						ariaLabel={label}
						selected={candidateId === value}
						onClick={pick && (() => pick(candidateId))}
					/>
				)
			})}
		</div>
	)
}
export function CurrentPicture({
	workId,
	assetId,
}: {
	workId: string
	assetId: string
}) {
	const { data: asset } = useCardAsset(workId, assetId)
	if (!asset?.cachePath) return null
	const cast = asset.kind === 'character' || asset.kind === 'expression'
	const label = display(asset.name)
	return (
		<ZoomTile
			variant={cast ? 'portrait' : 'scene'}
			fit={cast ? 'contain' : undefined}
			src={imageUrl(asset.cachePath)}
			alt={label}
			ariaLabel={label}
		/>
	)
}

function CardCandidates({
	workId,
	assetId,
	ids,
}: {
	workId: string
	assetId: string
	ids: string[]
}) {
	const { t } = useTranslation('sessions')
	const navigate = useNavigate()
	const { closeWork } = useSessions()
	const { rows, error, isLoading, refresh } = useCandidates(workId, assetId)
	const { data: asset, mutate } = useCardAsset(workId, assetId)
	// 在对话里口头采用后，“正在用”也要跟着换。
	const adopted = rows.findLast((c) => c.state === 'adopted')?.candidateId
	useEffect(() => {
		if (adopted) void mutate()
	}, [adopted, mutate])
	const shown = rows.filter((c) => ids.includes(c.candidateId))
	const cast = asset?.kind === 'character' || asset?.kind === 'expression'
	if (error)
		return <ErrorNotice error={{ message: humanizeError(error).message }} />
	if (isLoading) return <Spinner />
	if (!shown.length) return <p>{t('部分候选未能读取')}</p>
	return (
		<CandidateList
			workId={workId}
			assetId={assetId}
			rows={shown}
			large={cast ? 'portrait' : 'scene'}
			aside={
				asset?.cachePath &&
				asset.status !== 'placeholder' &&
				!shown.some((c) => c.state === 'adopted') && (
					<ZoomTile
						variant={cast ? 'look' : 'strip'}
						fit="contain"
						src={imageUrl(asset.cachePath)}
						alt={t('正在用')}
						caption={t('正在用')}
					/>
				)
			}
			afterWrite={refresh}
			testId="card-candidates"
			redraw={(c) => {
				closeWork(workId)
				navigate('/redraw', { state: { assetId, candidateId: c.candidateId } })
			}}
		/>
	)
}

export function EntryResults({
	workId,
	entry,
}: {
	workId: string
	entry: SessionEntryDto
}) {
	const { t } = useTranslation('sessions')
	const { card } = entry
	const ids = card?.candidateIds
	const assets = new Set(card?.assetIds)
	return (
		<>
			{ids?.length ? (
				<div className={s.reviewNotes}>
					{[...assets].map((assetId) => (
						<CardCandidates
							key={assetId}
							workId={workId}
							assetId={assetId}
							ids={ids}
						/>
					))}
					{card?.kind === 'review' && (
						<AutoImageReview workId={workId} shortcut />
					)}
					{!assets.size && (
						<ErrorNotice error={{ message: t('部分候选未能读取') }} />
					)}
				</div>
			) : null}
			{entry.scriptDraft && (
				<Details testId="script-draft" summary={t('剧本原稿')}>
					<pre className={s.scriptDraft}>{entry.scriptDraft}</pre>
				</Details>
			)}
		</>
	)
}
