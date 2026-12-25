import { ChevronDown, Clapperboard } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocation, useNavigate } from 'react-router-dom'
import { actionLabel } from '../../format/action'
import {
	Button,
	CREW_ROLE_META,
	ErrorNotice,
	RoleAvatar,
	ScrollArea,
} from '../../kit'
import type { LibrarySelection as CurrentWork } from '../library'
import { useSessions } from '../sessions'
import styles from './Crew.module.css'
import { useCrewRoles } from './useCrewRoles'
import { useLiveWork } from './useLiveWork'

export function Crew({
	work,
	onChange,
}: {
	work: CurrentWork
	onChange: (work: CurrentWork) => void
}) {
	const { workId } = work
	useLiveWork(work, onChange)
	const { t } = useTranslation('studio')
	const snapshot = useCrewRoles(workId)
	const { pathname } = useLocation()
	const onStudio = pathname === '/studio'
	const go = useNavigate()
	const { open, closeWork } = useSessions()
	useEffect(() => () => closeWork(workId), [closeWork, workId])
	const [expanded, setExpanded] = useState(false)
	const roles = snapshot?.roles ?? []
	const idle = roles.filter(({ status }) => status === 'idle')
	const working = roles.filter(({ status }) => status !== 'idle')
	const state = {
		idle: t('空闲'),
		running: t('制作中'),
		waiting_confirm: t('待确认'),
		error: t('出错'),
		interrupted: t('已中断'),
	}
	return (
		<div className={styles.crew}>
			<Button
				variant="navigation"
				icon={Clapperboard}
				data-testid="open-studio"
				aria-current={onStudio ? 'page' : undefined}
				onClick={() => go('/studio')}
			>
				{t('制作台')}
			</Button>
			{
				<ScrollArea className={styles.list} viewportTestId="studio-crew-scroll">
					{snapshot?.error && <ErrorNotice error={snapshot.error} />}
					{working.map(({ role, status, activeSessionId, detail, reading }) => (
						<Button
							key={role}
							className={styles.crewButton}
							variant="unstyled"
							onClick={() =>
								open({ workId, role, sessionId: activeSessionId ?? undefined })
							}
						>
							<RoleAvatar role={role} size="sm" />
							<span>{CREW_ROLE_META[role].label}</span>
							<span
								className={
									status === 'error' ? styles.statusError : styles.status
								}
							>
								{detail ? actionLabel(detail) : state[status]}
								{reading && ` ${reading.done}/${reading.total}`}
							</span>
						</Button>
					))}
					{idle.length > 0 && (
						<Button
							variant="unstyled"
							className={styles.idle}
							aria-label={t('空闲成员（{{count}}）', { count: idle.length })}
							aria-expanded={expanded}
							onClick={() => setExpanded(!expanded)}
						>
							<span className={styles.faces}>
								{expanded
									? t('空闲')
									: idle.map(({ role }) => (
											<RoleAvatar key={role} role={role} size="sm" decorative />
										))}
							</span>
							<ChevronDown
								className={styles.chevron}
								size={14}
								aria-hidden="true"
							/>
						</Button>
					)}
					{expanded &&
						idle.map(({ role, status, activeSessionId }) => (
							<Button
								key={role}
								className={styles.crewButton}
								variant="unstyled"
								onClick={() =>
									open({
										workId,
										role,
										sessionId: activeSessionId ?? undefined,
									})
								}
							>
								<RoleAvatar role={role} size="sm" />
								<span>{CREW_ROLE_META[role].label}</span>
								<span className={styles.status}>{state[status]}</span>
							</Button>
						))}
				</ScrollArea>
			}
		</div>
	)
}
