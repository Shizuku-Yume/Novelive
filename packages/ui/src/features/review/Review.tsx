import type { DecisionRef } from '@novelive/creator/contract'
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Navigate, useLocation } from 'react-router-dom'
import { useJob } from '../../hooks/useJob'
import { Button, ErrorNotice, Pane, Skeleton, WorkbenchPage } from '../../kit'
import type { LibrarySelection } from '../library'
import { type ReviewData, readReview, type Section, watchReview } from './api'
import { Illustrations } from './Illustrations'
import { Outline } from './Outline'
import { Visual } from './Visual'

export function Review({
	selectedWork,
	back,
}: {
	selectedWork?: LibrarySelection
	back: () => void
}) {
	const { pathname, state } = useLocation()
	const review: DecisionRef | undefined =
		state?.review?.workId === selectedWork?.workId ? state?.review : undefined
	const section = pathname.split('/').at(-1) as Section
	return selectedWork && !selectedWork.imported ? (
		<Page
			key={selectedWork.workId + section + (review?.proposalId ?? '')}
			review={review}
			workId={selectedWork.workId}
			title={selectedWork.title}
			section={section}
			back={back}
		/>
	) : (
		<Navigate to="/" replace />
	)
}
function Page({
	review,
	workId,
	title,
	section,
	back,
}: {
	workId: string
	review?: DecisionRef
	title: string
	section: Section
	back: () => void
}) {
	const { t } = useTranslation('review')
	const [version, reload] = useState(0)
	const refresh = useCallback(() => reload((n) => n + 1), [])
	const { fail } = useJob()
	const [error, setError] = useState(false)
	const [data, set] = useState<ReviewData>()
	useEffect(() => watchReview(workId, refresh), [workId, refresh])
	useEffect(() => {
		let live = true
		void version
		void readReview(workId, section, review).then(
			(result) => {
				if (live) {
					set(result)
					setError(false)
				}
			},
			(reason) => {
				if (live) {
					fail(reason)
					setError(true)
				}
			},
		)
		return () => {
			live = false
		}
	}, [workId, section, review, version, fail])
	if (!data || error)
		return (
			<WorkbenchPage title={title} onBack={back}>
				<Pane>
					{error ? (
						<>
							<ErrorNotice error={{ message: t('未能读取审阅内容') }} />
							<Button onClick={refresh}>{t('重试')}</Button>
						</>
					) : (
						<Skeleton />
					)}
				</Pane>
			</WorkbenchPage>
		)
	const props = { workId, title, back, data, refresh }
	const key = data.item?.proposalId ?? String(data.revisit)
	if (section === 'outline' || section === 'import')
		return (
			<Outline
				key={
					key +
					data.shape.baseRevisions.find((r) => r.workId === workId)
						?.outlineRevision
				}
				{...props}
				imported={section === 'import'}
			/>
		)
	if (section === 'illustrations') return <Illustrations key={key} {...props} />
	return <Visual key={key} {...props} style={section === 'style'} />
}
