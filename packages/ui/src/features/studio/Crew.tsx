import { ChevronDown, ChevronRight, Clapperboard } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocation, useNavigate } from 'react-router-dom'
import { display } from '../../format/display'
import { msg, scoped } from '../../i18n'
import {
	Button,
	CREW_ROLE_META,
	ErrorNotice,
	RoleAvatar,
	ScrollArea,
} from '../../kit'
import { useSessions } from '../sessions'
import styles from './Crew.module.css'
import { useCrewRoles } from './useCrewRoles'

// 只翻译内置制作动作，用户命名的检查步骤按原名展示。
const presetActions = new Set([
	msg('卷大纲与资料整理'),
	msg('首章视觉与画风定调'),
	msg('第一章试玩验收'),
	msg('第 2 章起自动编剧'),
	msg('章节自动编剧'),
	msg('忠实度自动审校'),
	msg('舞台分镜调度'),
	msg('后续章节自动出图'),
	msg('章节自动出图'),
	msg('美术视觉验收'),
	msg('发布本章'),
	msg('章末复核'),
	msg('绘制素材'),
	msg('检查画面'),
])
const translateAction = scoped('studio')

export function actionLabel(action?: string) {
	const text = display(action)
	return presetActions.has(text) ? translateAction(text) : text
}

export function Crew({ workId }: { workId: string }) {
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
					{working.map(({ role, status, activeSessionId, detail }) => (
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
							</span>
						</Button>
					))}
					{idle.length > 0 && (
						<Button
							size="sm"
							variant="unstyled"
							className={styles.idle}
							icon={expanded ? ChevronDown : ChevronRight}
							aria-label={t('空闲成员（{{count}}）', { count: idle.length })}
							aria-expanded={expanded}
							onClick={() => setExpanded(!expanded)}
						>
							{t('空闲 · {{count}}', { count: idle.length })}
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
