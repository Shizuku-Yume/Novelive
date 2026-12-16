import type { SessionSummaryDto } from '@novelive/creator/contract'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { display } from '../../format/display'
import { humanizeError } from '../../format/errors'
import {
	CREW_ROLE_IDS,
	CREW_ROLE_META,
	RoleAvatar,
	ScrollArea,
	SessionListItem,
	StatusWord,
} from '../../kit'
import { call } from './api'
import { useSessions } from './host'
import { stripRolePrefix } from './presentation'
import s from './Sessions.module.css'

async function list(workId: string) {
	const [series, page] = await Promise.all([
		call('crew.series', { workId }),
		call('session.list', { workId }),
	])
	while (page.nextCursor) {
		const next = await call('session.list', { workId, cursor: page.nextCursor })
		page.sessions.push(...next.sessions)
		page.nextCursor = next.nextCursor
	}
	return { volumes: series.volumes, sessions: page.sessions }
}
export function SwitchList({
	workId,
	sessionId,
	onReturn,
}: {
	workId: string
	sessionId?: string
	onReturn: () => void
}) {
	const { open } = useSessions()
	const { t } = useTranslation('sessions')
	const [data, setData] = useState<Awaited<ReturnType<typeof list>>>()
	const [error, setError] = useState<string>()
	useEffect(() => {
		list(workId).then(setData, (reason) =>
			setError(humanizeError(reason).message),
		)
	}, [workId])
	const chapters = new Map(
		data?.volumes.flatMap((volume) =>
			volume.works
				.filter((work) => work.workId === workId)
				.flatMap((work) =>
					work.chapters.map(
						(chapter) =>
							[
								chapter.chapterId,
								{ title: chapter.title, volume: volume.title },
							] as const,
					),
				),
		),
	)
	const domains = {
		style: t('画风'),
		location: t('地点'),
		character: t('角色'),
		chapter: t('章节插图'),
		cg: t('章节插图'),
	}
	function domain({ anchorKind, anchorId, role }: SessionSummaryDto) {
		if (anchorKind === 'rule_topic') return t('专项讨论')
		if (role === 'painter' || role === 'art_supervisor')
			return domains[anchorKind as keyof typeof domains] ?? t('其他素材')
		if (anchorKind === 'chapter')
			return chapters.get(anchorId)?.volume ?? t('历史章节')
		return CREW_ROLE_META[role].label
	}
	// session.list 按更新时间倒序。每个职务保留最近会话，当前和有待办的对话始终在外面。
	const recent: SessionSummaryDto[] = []
	const history = new Map<string, SessionSummaryDto[]>()
	const roles = new Set<SessionSummaryDto['role']>()
	for (const row of data?.sessions ?? []) {
		if (
			recent.length < CREW_ROLE_IDS.length ||
			!roles.has(row.role) ||
			row.sessionId === sessionId ||
			row.pendingConfirmCount ||
			(row.status !== 'done' && row.status !== 'idle')
		) {
			recent.push(row)
			roles.add(row.role)
		} else {
			const key = domain(row)
			const section = history.get(key) ?? []
			section.push(row)
			history.set(key, section)
		}
	}
	const statusLabels = {
		done: { text: t('已交付'), tone: 'neutral' as const },
		running: { text: t('运行中'), tone: 'accent' as const },
		waiting_confirm: { text: t('待确认'), tone: 'warning' as const },
		interrupted: { text: t('已中断'), tone: 'neutral' as const },
		error: { text: t('出错'), tone: 'danger' as const },
	}
	function entry(row: SessionSummaryDto) {
		const chapter =
			row.anchorKind === 'chapter' ? chapters.get(row.anchorId) : undefined
		const roleLabel = CREW_ROLE_META[row.role].label
		const badge =
			row.status === 'error'
				? statusLabels.error
				: row.pendingConfirmCount
					? statusLabels.waiting_confirm
					: row.status === 'idle'
						? undefined
						: statusLabels[row.status]
		return (
			<SessionListItem
				key={row.sessionId}
				testId={`session-row-${row.sessionId}`}
				leading={<RoleAvatar role={row.role} size="sm" decorative />}
				active={row.sessionId === sessionId}
				title={roleLabel}
				subtitle={
					chapter?.title ?? stripRolePrefix(display(row.title), roleLabel)
				}
				currentAction={display(row.currentAction)}
				status={
					badge ? (
						<StatusWord tone={badge.tone}>{badge.text}</StatusWord>
					) : undefined
				}
				tone={
					row.status === 'error'
						? 'error'
						: row.status === 'waiting_confirm'
							? 'warning'
							: 'default'
				}
				onClick={() =>
					row.sessionId === sessionId
						? onReturn()
						: open({ workId, role: row.role, sessionId: row.sessionId })
				}
			/>
		)
	}
	return (
		<ScrollArea className={s.scroll} testId="session-list">
			{error && (
				<span role="alert" className={s.error}>
					{error}
				</span>
			)}
			{recent.map(entry)}
			{Array.from(history, ([title, rows]) => (
				<SessionListItem
					key={title}
					title={`${title} · ${rows.length}`}
					collapsible
					details={rows.map(entry)}
				/>
			))}
			{data && (
				<div className={s.history}>
					{t('会话历史 · {{n}}', { n: data.sessions.length })}
				</div>
			)}
		</ScrollArea>
	)
}
