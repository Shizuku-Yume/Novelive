import { Bell, CheckCheck } from 'lucide-react'
import { createContext, useContext, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { display } from '../../format/display'
import { humanizeError } from '../../format/errors'
import { useCachedQuery } from '../../hooks/useCachedQuery'
import {
	Button,
	CandidateCompare,
	EmptyState,
	ErrorNotice,
	NoticeGroup,
	NoticeRow,
	Popover,
	type PopoverProps,
	Skeleton,
	StandardPage,
	WorkCover,
} from '../../kit'
import type { LibrarySelection } from '../library'
import { decisionSection, useJob } from '../review'
import { useSessions } from '../sessions'
import { call, onCreatorEvent, thumbnail } from '../studio'
import { list, locate, markAll, type Notice, workCovers } from './api'

function path(workId: string, alert: string) {
	return '/notification?' + new URLSearchParams({ workId, alert })
}
export function notificationPath(pathname: string, search: string) {
	const match = /^\/work\/([^/]+)\/(crew|play)$/.exec(pathname)
	const alert = new URLSearchParams(search).get('alert')
	// Ignore the serialized snapshot: creator resolves the live item again.
	return match && alert ? path(decodeURIComponent(match[1]), alert) : undefined
}
function useLabels() {
	const { t } = useTranslation('alerts')
	return {
		pending: t('待处理'),
		in_progress: t('处理中'),
		resolved: t('已处理'),
		expired: t('已过期'),
		superseded: t('已替代'),
		cancelled: t('已取消'),
		published: t('已发布'),
	}
}
const AlertGroups = createContext<Awaited<ReturnType<typeof list>>['groups']>(
	[],
)

export function AlertPopover({ open, children, ...props }: PopoverProps) {
	const { t } = useTranslation('alerts')
	const { run, busy } = useJob()
	const { data, error, mutate } = useCachedQuery(
		open ? 'alerts:list' : null,
		list,
	)
	useEffect(() => {
		if (!open) return
		return onCreatorEvent(({ event }) => {
			if (event.type === 'crew.alert' || event.type === 'crew.itemsChanged')
				void mutate()
		})
	}, [open, mutate])
	return (
		<Popover
			{...props}
			open={open}
			footerAlign="center"
			footer={
				!error && data?.groups.length ? (
					<Button
						icon={CheckCheck}
						variant="ghost"
						disabled={busy || !data.unreadCount}
						onClick={() =>
							void run(async () => {
								await markAll()
								await mutate()
							})
						}
					>
						{t('全部标为已读')}
					</Button>
				) : null
			}
		>
			{error ? (
				<ErrorNotice error={{ message: humanizeError(error).message }} />
			) : !data ? (
				<Skeleton />
			) : !data.groups.length ? (
				<EmptyState
					icon={Bell}
					title={t('暂无通知')}
					text={t('开始制作后，在这里查看待确认事项和发布消息。')}
				/>
			) : (
				<AlertGroups.Provider value={data.groups}>
					{children}
				</AlertGroups.Provider>
			)}
		</Popover>
	)
}

export function Alerts({ close }: { close: () => void }) {
	const { t, i18n } = useTranslation('alerts')
	const labels = useLabels()
	const navigate = useNavigate()
	const groups = useContext(AlertGroups)
	const covers = useCachedQuery('alerts:art', workCovers)
	const [now, tick] = useState(Date.now)
	useEffect(() => {
		const timer = setInterval(() => tick(Date.now()), 60000)
		return () => clearInterval(timer)
	}, [])
	const relative = new Intl.RelativeTimeFormat(i18n.language, {
		numeric: 'auto',
		style: 'short',
	})
	function row(n: Notice) {
		const minutes = Math.trunc((n.createdAt - now) / 60000)
		const time =
			minutes === 0
				? t('刚刚')
				: minutes <= -1440
					? relative.format(Math.trunc(minutes / 1440), 'day')
					: minutes <= -60
						? relative.format(Math.trunc(minutes / 60), 'hour')
						: relative.format(minutes, 'minute')
		const step: Record<string, string> = {
			asset_failure: t('出图失败'),
			candidates: t('挑选候选图'),
			rewrite: t('改写'),
			outline: t('章节大纲'),
			style: t('画风'),
			characters: t('角色'),
			illustrations: t('插图'),
			import: t('导入'),
		}
		const summary =
			n.kind === 'attention' && n.route.view === 'review_recovery'
				? t('本章审稿重复要求返修，但剧本没有变化。')
				: n.kind === 'attention' && n.route.view === 'review_downstream'
					? t('本章有待处理的舞台或画面返工。', { ns: 'studio' })
					: n.kind === 'chapter_ready'
						? t('章节已发布')
						: n.kind === 'work_done'
							? t('制作完成')
							: display(
									n.summary,
									n.kind === 'confirm' ? t('需要确认') : t('需要处理'),
								)
		const parts = [
			n.status === 'pending' ? undefined : labels[n.status],
			step[n.stepId ?? ''],
			n.chapterTitle,
			summary,
			n.route.focus?.kind === 'scene'
				? display(n.route.focus.label, t('场景'))
				: undefined,
		]
		return (
			<NoticeRow
				key={n.alertId}
				role={n.role ?? n.route.role ?? 'producer'}
				resolved={!['pending', 'in_progress'].includes(n.status)}
				unread={n.readAt === null}
				title={Array.from(new Set(parts.filter(Boolean))).join(' · ')}
				time={time}
				onClick={() => {
					close()
					navigate(path(n.workId, n.alertId))
				}}
				testId="notice-row"
			/>
		)
	}
	if (covers.error)
		return (
			<ErrorNotice error={{ message: humanizeError(covers.error).message }} />
		)
	return (
		<>
			{groups.map((g) => (
				<NoticeGroup
					key={g.workId}
					testId="notice-group"
					title={g.title}
					pendingLabel={
						g.pendingCount
							? g.pending.filter(
									(notice) =>
										notice.status === 'pending' && notice.kind === 'confirm',
								).length === g.pendingCount
								? t('{{n}} 项待确认', { n: g.pendingCount })
								: t('{{n}} 项待处理', { n: g.pendingCount })
							: undefined
					}
					cover={
						<WorkCover
							size="notice"
							seed={g.workId}
							title={g.title}
							coverUrl={covers.data?.get(g.workId)}
						/>
					}
					resolvedLabel={t('已处理与变更 · {{n}}', { n: g.processed.length })}
					resolvedChildren={
						g.processed.length ? g.processed.map(row) : undefined
					}
				>
					{g.pending.map(row)}
				</NoticeGroup>
			))}
		</>
	)
}

export function AlertTarget({
	onSelectWork,
}: {
	onSelectWork: (work: LibrarySelection) => void
}) {
	const { t } = useTranslation('alerts')
	const [params] = useSearchParams()
	const workId = params.get('workId') ?? ''
	const alert = params.get('alert') ?? ''
	const decision = params.get('decision') ?? undefined
	const navigate = useNavigate()
	const { open } = useSessions()
	const labels = useLabels()
	const select = useRef(onSelectWork)
	select.current = onSelectWork
	const [status, show] = useState<Notice['status']>()
	const [groupId, group] = useState<string>()
	const [error, fail] = useState<string>()
	useEffect(() => {
		let current = true
		show(undefined)
		group(undefined)
		fail(undefined)
		void locate(workId, alert, decision).then(
			({ work, status, route, item, ref, hasResult }) => {
				if (!current) return
				select.current(work)
				if (
					status === 'pending' &&
					(item?.status !== 'open' ||
						item.workId !== workId ||
						item.proposalId !== route.proposalId)
				) {
					show('superseded')
					return
				}
				const section = decisionSection(ref?.decisionKind)
				if (ref && section) {
					navigate('/review/' + section, {
						replace: true,
						state: { review: ref },
					})
					return
				}
				if (ref?.decisionKind === 'playtest') {
					navigate('/player', {
						replace: true,
						state: {
							player: {
								workId,
								chapterId: ref.target.chapterId ?? ref.target.id,
							},
						},
					})
					return
				}
				if (item?.failedAttemptId) {
					navigate('/assets', {
						replace: true,
						state: {
							itemId: item.itemId,
							attemptId: item.failedAttemptId,
							groupId: item.groupId,
						},
					})
					return
				}
				if (status === 'pending' && item?.groupId) {
					group(item.groupId)
					return
				}
				if (status === 'published' && route.publicationRef) {
					navigate('/player', {
						replace: true,
						state: {
							player: route.chapterId
								? { workId, chapterId: route.chapterId }
								: { workId },
						},
					})
					return
				}
				if (item || hasResult) {
					if (route.sessionId || route.role || ref) {
						open({
							workId,
							role: route.role ?? item?.ownerRoute.role ?? 'producer',
							sessionId: route.sessionId,
							decisionRef: ref,
							proposalId: route.proposalId,
							page: route,
							focus: route.focus,
							anchorKind: route.anchorKind,
							anchorId: route.anchorId,
							item,
						})
					}
					navigate('/studio', {
						replace: true,
						state: { chapterId: route.chapterId ?? route.focus?.chapterId },
					})
					return
				}
				show(status)
			},
			(reason) => {
				if (current) fail(humanizeError(reason).message)
			},
		)
		return () => {
			current = false
		}
	}, [workId, alert, decision, navigate, open])
	return (
		<StandardPage
			title={t('通知')}
			parentLabel={t('书库')}
			onBack={() => navigate('/')}
			testId="notification-target"
		>
			{error ? (
				<ErrorNotice error={{ message: error }} />
			) : groupId ? (
				<Group workId={workId} groupId={groupId} />
			) : status ? (
				<EmptyState
					placement="page"
					icon={Bell}
					title={labels[status]}
					text={t('这条通知无需再次处理，可到制作台查看最新进展。')}
					actions={
						<Button onClick={() => navigate('/studio')}>
							{t('查看制作台')}
						</Button>
					}
				/>
			) : (
				<Skeleton />
			)}
		</StandardPage>
	)
}
function Group({ workId, groupId }: { workId: string; groupId: string }) {
	const { t } = useTranslation('alerts')
	const { run, busy } = useJob()
	const { data, error, mutate } = useCachedQuery(
		'alerts:group:' + workId + ':' + groupId,
		() => call('bibleAssets.candidateGroup', { workId, groupId }),
	)
	const [chosen, pick] = useState<Record<string, string>>({})
	if (error)
		return <ErrorNotice error={{ message: humanizeError(error).message }} />
	if (!data) return <Skeleton />
	const pending = data.targets.filter((x) => x.decision === 'pending')
	if (!pending.length)
		return (
			<EmptyState
				placement="page"
				icon={Bell}
				title={t('这组候选图已处理。')}
			/>
		)
	return (
		<>
			{pending.map((target, n) => {
				const option = target.candidates.find(
					(c) => c.candidateId === chosen[target.assetId],
				)
				const options = target.candidates.flatMap((c, i) =>
					c.state === 'pending' && c.cachePath
						? [
								{
									id: c.candidateId,
									label: t('候选 {{n}}', { n: i + 1 }),
									src: thumbnail(c.cachePath),
								},
							]
						: [],
				)
				return (
					<section key={target.assetId}>
						<CandidateCompare
							testId="notice-candidates"
							items={[
								{
									id: target.assetId,
									label: t('画面 {{n}}', { n: n + 1 }),
									options,
									selectedOptionId: chosen[target.assetId],
								},
							]}
							onSelect={(id, value) => pick({ ...chosen, [id]: value })}
						/>
						<Button
							disabled={!option || busy}
							onClick={() =>
								option &&
								void run(async () => {
									await call('bibleAssets.adoptCandidate', {
										workId,
										assetId: target.assetId,
										candidateId: option.candidateId,
										targetRevision: option.targetRevision,
									})
									await mutate()
								})
							}
						>
							{t('采用所选图片')}
						</Button>
					</section>
				)
			})}
		</>
	)
}

export function ExpiredAttempt() {
	const { t } = useTranslation('alerts')
	return t('原出图尝试已失效，请查看最新事项。')
}
