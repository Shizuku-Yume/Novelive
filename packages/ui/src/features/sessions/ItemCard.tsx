import type { CrewItem, SessionEntryDto } from '@novelive/creator/contract'
import { useTranslation } from 'react-i18next'
import { type NavigateFunction, useNavigate } from 'react-router-dom'
import { display } from '../../format/display'
import { ActionCard, Button, Details } from '../../kit'
import { type Target, useSessions } from './host'
import s from './Sessions.module.css'

export function itemProposal(target: Target) {
	return (
		target.proposalId ??
		target.decisionRef?.proposalId ??
		target.item?.proposalId
	)
}

export function itemEntry(entries: SessionEntryDto[], item: CrewItem) {
	return entries.findLast(({ card, executionId }) => {
		if (!card) return false
		if (item.ownerRoute.cardId) return card.cardId === item.ownerRoute.cardId
		if (item.failedAttemptId)
			return (
				card.kind === 'asset_preview' &&
				card.status === 'error' &&
				card.assetIds?.includes(item.target.id)
			)
		if (item.sourceKind === 'review_recovery')
			return card.kind === 'review' && card.status === 'warning'
		return (
			item.target.kind === 'execution' &&
			(card.error || card.status === 'error') &&
			(card.error?.execution?.executionId ?? executionId) === item.target.id
		)
	})
}

export function openItemAction(go: NavigateFunction, item: CrewItem) {
	const {
		workId,
		itemId,
		sourceKind,
		failedAttemptId,
		groupId,
		target,
		chapterId,
	} = item
	const key =
		sourceKind === 'request' ? item.sourceId : item.ownerRoute.requestKey
	if (key || sourceKind === 'interruption') {
		const params = new URLSearchParams({ workId })
		if (key) params.set('requestKey', key)
		go(`/queue?${params}`)
	} else if (failedAttemptId)
		go('/assets', { state: { itemId, attemptId: failedAttemptId, groupId } })
	else if (target.kind === 'asset' || sourceKind === 'candidates')
		go('/redraw', { state: { assetId: target.id } })
	else go('/script', { state: { position: { chapterId } } })
}

export function ItemCard({
	item,
	attached,
	verifiedDetails,
}: {
	item: CrewItem
	attached?: boolean
	verifiedDetails?: boolean
}) {
	const { t } = useTranslation('sessions')
	const { closeWork } = useSessions()
	const go = useNavigate()
	const { sourceKind, failedAttemptId, target, itemId } = item
	const request = sourceKind === 'request'
	const queue =
		request ||
		sourceKind === 'interruption' ||
		Boolean(item.ownerRoute.requestKey)
	function open() {
		closeWork(item.workId)
		openItemAction(go, item)
	}
	if (attached && sourceKind === 'review_recovery') return null
	const action =
		request && !item.actions.includes('retry') ? (
			!verifiedDetails && (
				<Details summary={t('核对本次请求')} size="compact">
					{t('交付情况未核实，请先核对服务商记录，避免重复发送。')}
				</Details>
			)
		) : (
			<Button onClick={open}>
				{queue
					? t('去制作队列', { ns: 'studio' })
					: failedAttemptId
						? t('处理素材')
						: target.kind === 'asset' || sourceKind === 'candidates'
							? t('重画', { ns: 'studio' })
							: t('打开本章剧本')}
			</Button>
		)
	return (
		<div data-item-id={itemId}>
			{attached ? (
				action
			) : (
				<ActionCard
					title={display(item.reason, t('需要处理'))}
					summary={
						<div className={s.decisionActions}>
							{display(item.impact)}
							{action}
						</div>
					}
				/>
			)}
		</div>
	)
}
