import type {
	CrewItem,
	UiCardDto,
	UiCardFieldDto,
} from '@novelive/creator/contract'
import { useTranslation } from 'react-i18next'
import { displayReply } from '../../format/display'
import { Button, Card, CREW_ROLE_META } from '../../kit'
import { call } from './api'
import { useSessions } from './host'
import s from './Sessions.module.css'

type Jump = NonNullable<UiCardFieldDto['jump']>

// 一个门禁里可能有多次决定。同一条待办换了提案或素材版本，旧入口即失效。
function matches(item: CrewItem, ref: Jump) {
	return (
		item.status === 'open' &&
		!item.supersededBy &&
		item.actions.length > 0 &&
		item.itemId === ref.itemId &&
		item.proposalId === ref.proposalId &&
		(item.sessionId ?? item.ownerRoute.sessionId) === ref.sessionId &&
		item.failedAttemptId === ref.failedAttemptId &&
		item.groupId === ref.groupId &&
		item.target.id === ref.targetId &&
		item.target.revision === ref.revision
	)
}

export function MemberCard({
	workId,
	card,
	items,
	busy,
	run,
}: {
	workId: string
	card: UiCardDto
	items: CrewItem[]
	busy: boolean
	run: (action: () => Promise<void>) => void
}) {
	const { t } = useTranslation('sessions')
	const { open } = useSessions()
	const stale = t('事项已处理或已变化。')
	function visit(ref: Jump, button: HTMLButtonElement) {
		run(async () => {
			const item = await call('crew.item', { workId, itemId: ref.itemId })
			if (!button.isConnected) return
			if (item.workId !== workId || !matches(item, ref)) throw new Error(stale)
			open({
				workId,
				role: ref.role,
				sessionId: ref.sessionId,
				item,
				proposalId: item.proposalId,
				decisionRef: item.decisionRef,
			})
		})
	}
	return (
		<Card padding="compact" data-testid="member-card">
			<div className={s.memberGroup}>
				<div className={s.heading}>{displayReply(card.title)}</div>
				<div>{displayReply(card.summary)}</div>
				{Array.from(
					(card.fields ?? []).entries(),
					([index, { label, value, jump }]) => {
						const valid =
							jump &&
							items.some(
								(item) => item.workId === workId && matches(item, jump),
							)
						return (
							<div key={jump?.itemId ?? `${index}:${label}`}>
								<strong>{displayReply(label)}</strong>
								{jump && !valid ? (
									<div className={s.hint}>{stale}</div>
								) : (
									<div>{displayReply(value)}</div>
								)}
								{jump && valid && (
									<div className={s.actions}>
										<span className={s.hint}>
											{CREW_ROLE_META[jump.role].label}
										</span>
										<Button
											size="sm"
											disabled={busy}
											onClick={(event) => visit(jump, event.currentTarget)}
										>
											{t('查看原卡')}
										</Button>
									</div>
								)}
							</div>
						)
					},
				)}
			</div>
		</Card>
	)
}
