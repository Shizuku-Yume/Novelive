import type { CrewRoleDto, SessionSummaryDto } from '@novelive/creator/contract'
import { Plus } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { display } from '../../format/display'
import { humanizeError } from '../../format/errors'
import {
	Button,
	CREW_ROLE_META,
	ExpandableSearch,
	RoleAvatar,
	ScrollArea,
	SessionListItem,
	Skeleton,
	StatusWord,
} from '../../kit'
import { call } from './api'
import { useSessions } from './host'
import { stripRolePrefix } from './presentation'
import s from './Sessions.module.css'

async function roles(workId: string) {
	const { roles } = await call('crew.overview', { workId })
	return Promise.all(
		roles.map(async ({ role, status, activeSessionId, activities }) => {
			// 有活动时概览优先展示活动会话，未必是最近更新的那条。
			const latest = activeSessionId
				? (await call('session.list', { workId, role, limit: 1 })).sessions[0]
				: activities?.[0]
			return { role, status, latest }
		}),
	)
}

function topic(session: SessionSummaryDto) {
	const label = CREW_ROLE_META[session.role].label
	const title = stripRolePrefix(display(session.title), label)
	if (title) return title
	return (
		display(session.lastTextPreview) ||
		display(session.focus?.label) ||
		display(session.currentAction)
	)
}

export function SwitchList({
	view,
	workId,
	role,
	sessionId,
	busy,
	run,
	onReturn,
}: {
	view: 'list' | 'roles'
	workId: string
	role: CrewRoleDto
	sessionId?: string
	busy: boolean
	run: (action: () => Promise<void>) => void
	onReturn: () => void
}) {
	const { open, active } = useSessions()
	const { t, i18n } = useTranslation('sessions')
	const [members, setMembers] =
		useState<
			{
				role: CrewRoleDto
				status: SessionSummaryDto['status']
				latest?: SessionSummaryDto
			}[]
		>()
	const [history, setHistory] = useState<{
		sessions: SessionSummaryDto[]
		total: number
		loading: boolean
	}>()
	const [query, setQuery] = useState('')
	const [error, setError] = useState<string>()
	const follow = useRef(false)
	useLayoutEffect(() => {
		if (!active) return
		return () => {
			follow.current = false
		}
	}, [active])
	function create() {
		follow.current = true
		run(async () => {
			const { session } = await call('session.create', { workId, role })
			if (follow.current)
				open({ workId, role, sessionId: session.sessionId, focusInput: true })
		})
	}
	const visible = Boolean(active)
	useEffect(() => {
		if (!visible) return
		let current = true
		async function load() {
			if (view === 'roles') {
				const members = await roles(workId)
				if (current) setMembers(members)
				return
			}
			const page = await call('session.list', { workId, role })
			if (!current) return
			const { sessions, groupCounts } = page
			let cursor = page.nextCursor
			if (cursor) {
				// 先让最近的会话可选；后续页按服务端游标顺序接续，只再渲染一次。
				const total = groupCounts[0].count
				setHistory({ sessions: sessions.slice(), total, loading: true })
				while (cursor) {
					const next: typeof page = await call('session.list', {
						workId,
						role,
						cursor,
					})
					if (!current) return
					sessions.push(...next.sessions)
					cursor = next.nextCursor
				}
			}
			setHistory({ sessions, total: sessions.length, loading: false })
		}
		load().catch((reason) => {
			if (current) setError(humanizeError(reason).message)
		})
		return () => {
			current = false
		}
	}, [visible, view, workId, role])
	const statusLabels = {
		idle: { text: t('空闲', { ns: 'studio' }), tone: 'neutral' },
		done: { text: t('已完成', { ns: 'studio' }), tone: 'neutral' },
		running: { text: t('运行'), tone: 'accent' },
		waiting_confirm: { text: t('待确认'), tone: 'warning' },
		interrupted: { text: t('中断'), tone: 'neutral' },
		error: { text: t('出错'), tone: 'danger' },
	} as const
	function badge(status: SessionSummaryDto['status']) {
		const { tone, text } = statusLabels[status]
		return <StatusWord tone={tone}>{text}</StatusWord>
	}
	const search = query.trim().toLocaleLowerCase()
	const date = new Intl.DateTimeFormat(i18n.language, {
		dateStyle: 'medium',
		timeStyle: 'short',
		hourCycle: 'h23',
	})
	const list = (
		<ScrollArea
			className={s.scroll}
			testId={view === 'roles' ? 'session-roles' : 'session-list'}
		>
			{error ? (
				<span role="alert" className={s.error}>
					{error}
				</span>
			) : (
				!members && !history && <Skeleton delay={150} />
			)}
			{members && <div className={s.history}>{t('切换角色')}</div>}
			{members?.map(({ role: member, status, latest }) => (
				<SessionListItem
					key={member}
					testId={`session-role-${member}`}
					leading={<RoleAvatar role={member} size="sm" decorative />}
					active={member === role}
					title={CREW_ROLE_META[member].label}
					subtitle={latest && topic(latest)}
					status={badge(status)}
					onClick={() =>
						member === role
							? onReturn()
							: open({ workId, role: member, sessionId: latest?.sessionId })
					}
				/>
			))}
			{history?.sessions.map((row) => {
				const title = topic(row)
				if (search && !title.toLocaleLowerCase().includes(search)) return null
				const updated = date.format(row.updatedAt)
				const status =
					row.status !== 'error' && row.pendingConfirmCount
						? 'waiting_confirm'
						: row.status
				return (
					<SessionListItem
						key={row.sessionId}
						testId={`session-row-${row.sessionId}`}
						active={row.sessionId === sessionId}
						title={title || updated}
						subtitle={title ? updated : undefined}
						status={badge(status)}
						tone={
							status === 'error'
								? 'error'
								: status === 'waiting_confirm'
									? 'warning'
									: 'default'
						}
						onClick={() =>
							row.sessionId === sessionId
								? onReturn()
								: open({ workId, role, sessionId: row.sessionId })
						}
					/>
				)
			})}
			{history?.loading && !error && <Skeleton delay={150} />}
		</ScrollArea>
	)
	if (view === 'roles') return list
	return (
		<>
			<div className={s.actions}>
				<strong className={s.historyTitle}>
					{history && t('会话历史 · {{n}}', { n: history.total })}
				</strong>
				<Button variant="primary" icon={Plus} loading={busy} onClick={create}>
					{t('新建会话')}
				</Button>
				{history && history.total > 20 && (
					<ExpandableSearch size="header" value={query} onChange={setQuery} />
				)}
			</div>
			{list}
		</>
	)
}
