import type { SessionEntryDto } from '@novelive/creator/contract'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { humanizeError } from '../../format/errors'
import { Details, ErrorNotice, Spinner } from '../../kit'
import { CandidateList, useCandidates } from '../candidates'
import { AutoImageReview } from '../settings'
import { useSessions } from './host'
import s from './Sessions.module.css'

export const hasEntryResults = (entry: SessionEntryDto) =>
	Boolean(entry.scriptDraft || entry.card?.candidateIds?.length)

function CardCandidates({
	workId,
	assetId,
	ids,
}: {
	workId: string
	assetId: string
	ids: string[]
}) {
	const { t } = useTranslation('assets')
	const navigate = useNavigate()
	const { closeWork } = useSessions()
	const { rows, error, isLoading, refresh } = useCandidates(workId, assetId)
	const shown = rows.filter((c) => ids.includes(c.candidateId))
	if (error)
		return <ErrorNotice error={{ message: humanizeError(error).message }} />
	if (isLoading) return <Spinner />
	if (!shown.length) return <p>{t('部分候选未能读取')}</p>
	return (
		<CandidateList
			workId={workId}
			assetId={assetId}
			rows={shown}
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
	const tAsset = useTranslation('assets').t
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
						<ErrorNotice error={{ message: tAsset('部分候选未能读取') }} />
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
