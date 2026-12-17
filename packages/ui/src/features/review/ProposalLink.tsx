import type { DecisionRef } from '@novelive/creator/contract'
import { MessageSquareText, Undo2 } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocation, useNavigate } from 'react-router-dom'
import { Button, Modal, Textarea } from '../../kit'
import { useSessions } from '../sessions'
import { type ReviewData, type ReviewDraft, resolve } from './api'

export function ProposalLink({
	decision,
	item,
	draft,
}: {
	decision?: DecisionRef
	item: ReviewData['item']
	draft: ReviewDraft
}) {
	const { t } = useTranslation('review')
	const { open } = useSessions()
	const go = useNavigate()
	const { state } = useLocation()
	if (!decision || !item) return null
	const { workId, proposalId } = decision
	const origin = state?.returnSession
	const returning =
		origin?.workId === workId && origin.proposalId === proposalId
	return (
		<Button
			variant="ghost"
			icon={MessageSquareText}
			disabled={draft.busy || !draft.content}
			onClick={() =>
				void draft.run(async () => {
					await draft.flush()
					if (returning) {
						go(-1)
						open(origin)
						return
					}
					open({
						workId,
						role: 'producer',
						sessionId: item.sessionId,
						proposalId,
						decisionRef: decision,
						item,
					})
				})
			}
		>
			{returning ? t('返回会话', { ns: 'sessions' }) : t('查看提案')}
		</Button>
	)
}

export function ReturnForRevision({
	decision,
	draft,
	back,
}: {
	decision: DecisionRef
	draft: ReviewDraft
	back: () => void
}) {
	const { t } = useTranslation('review')
	const [open, setOpen] = useState(false)
	const [reason, setReason] = useState('')
	if (!decision.allowedActions.includes('return')) return null

	return (
		<>
			<Button
				icon={Undo2}
				variant="ghost"
				disabled={draft.busy || !draft.content}
				onClick={() => setOpen(true)}
			>
				{t('退回修改')}
			</Button>
			<Modal
				open={open}
				title={t('退回给资料员')}
				onClose={() => setOpen(false)}
				closeDisabled={draft.busy}
				footer={
					<>
						<Button
							variant="ghost"
							disabled={draft.busy}
							onClick={() => setOpen(false)}
						>
							{t('取消')}
						</Button>
						<Button
							variant="primary"
							disabled={!reason.trim()}
							loading={draft.busy}
							onClick={() =>
								void draft.run(async () => {
									await draft.flush()
									await resolve(decision, undefined, 'return', reason.trim())
									back()
								})
							}
						>
							{t('提交意见')}
						</Button>
					</>
				}
			>
				<Textarea
					aria-label={t('修改意见')}
					placeholder={t('修改意见')}
					value={reason}
					onChange={setReason}
					disabled={draft.busy}
				/>
			</Modal>
		</>
	)
}
