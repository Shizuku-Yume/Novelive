import type { SessionEntryDto } from '@novelive/creator/contract'
import { useTranslation } from 'react-i18next'
import { Button, CREW_ROLE_META, RoleAvatar } from '../../kit'
import s from './Handoff.module.css'
import { useSessions } from './host'

type Link = NonNullable<SessionEntryDto['handoff']>

export function Handoff({ workId, link }: { workId: string; link: Link }) {
	const { t } = useTranslation('sessions')
	const { open } = useSessions()
	const verb = {
		dispatch: t('派给'),
		report: t('汇报给'),
		proposal: t('提请'),
		workflow: t('流程转交'),
	}[link.kind]
	const member = ({ role, sessionId }: Link['from']) => (
		<Button
			variant="unstyled"
			className={s.member}
			data-session-id={sessionId}
			onClick={() => open({ workId, role, sessionId })}
		>
			<RoleAvatar role={role} size="sm" decorative />
			{link.kind === 'dispatch' &&
			link.from.role === link.to.role &&
			sessionId === link.to.sessionId
				? t('子助手')
				: CREW_ROLE_META[role].label}
		</Button>
	)
	return (
		<div
			className={s.handoffRow}
			data-testid="session-handoff"
			data-kind={link.kind}
		>
			<div className={s.people}>
				{member(link.from)}
				<span>{verb}</span>
				{member(link.to)}
			</div>
			<span title={link.summary} className={s.summary}>
				{link.summary}
			</span>
		</div>
	)
}
