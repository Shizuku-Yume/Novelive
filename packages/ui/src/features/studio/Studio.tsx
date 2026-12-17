import {
	type CrewItem,
	type CrewRoleDto,
	crewRoles,
} from '@novelive/creator/contract'
import {
	Brush,
	CircleStop,
	Play,
	RotateCcw,
	Settings,
	Share2,
} from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Navigate, useLocation, useNavigate } from 'react-router-dom'
import { display } from '../../format/display'
import { type HumanizedError, humanizeError } from '../../format/errors'
import { formatPreflightSummary } from '../../hooks/usePreflight'
import {
	Banner,
	Button,
	ChapterNav,
	CREW_ROLE_META,
	ErrorNotice,
	FlowRail,
	ModelPreflightBanner,
	NeedGrid,
	Pane,
	ReadingColumn,
	RoleAvatar,
	ScrollArea,
	SegmentedTabs,
	Skeleton,
	StatusWord,
	Tile,
	VolumeList,
	WorkbenchPage,
} from '../../kit'
import type { LibrarySelection as CurrentWork } from '../library'
import { ProducerDock, useSessions } from '../sessions'
import {
	type Board,
	call,
	onCreatorEvent,
	onCreatorReady,
	readBoard,
	thumbnail,
} from './api'
import { ChapterChain } from './ChapterChain'
import { actionLabel } from './Crew'
import { queueTarget } from './queueTarget'
import s from './Studio.module.css'
import { type Destination, StudioDialog } from './StudioDialog'

export const studioRoute = {
	path: '/studio',
	parent: '/',
	Component: Studio,
} as const
const stageStatus = {
	current: 'current',
	completed: 'done',
	skipped: 'skipped',
	future: 'upcoming',
} as const
function Studio({
	work,
	back,
	onSelectWork,
}: {
	work?: CurrentWork
	back: () => void
	onSelectWork: (value: CurrentWork) => void
}) {
	return work && !work.imported ? (
		<BoardPage work={work} back={back} onSelectWork={onSelectWork} />
	) : (
		<Navigate to="/" replace />
	)
}

function BoardPage({
	work,
	back,
	onSelectWork,
}: {
	work: CurrentWork
	back: () => void
	onSelectWork: (value: CurrentWork) => void
}) {
	const { workId } = work
	const { t } = useTranslation('studio')
	const { open } = useSessions()
	const go = useNavigate()
	const [data, setData] = useState<Board>()
	const [error, setError] = useState<HumanizedError>()
	const [loadError, setLoadError] = useState<HumanizedError>()
	const [version, setVersion] = useState(0)
	const [busy, setBusy] = useState(false)
	const { state } = useLocation()
	const [active, setActive] = useState<string | undefined>(state?.chapterId)
	useEffect(() => {
		if (!data?.overview.workId || !state?.chapterId) return
		setActive(state.chapterId)
		document
			.querySelector('[data-chapter-id="' + CSS.escape(state.chapterId) + '"]')
			?.scrollIntoView({ block: 'nearest' })
	}, [state, data?.overview.workId])
	const [filter, setFilter] = useState('all')
	const [dialog, setDialog] = useState<Destination>()
	const refresh = useCallback(() => setVersion((n) => n + 1), [])
	useEffect(() => {
		if (!data) return
		const { overview } = data
		if (
			work.published !== overview.totals.published ||
			work.chapters !== overview.totals.total ||
			work.title !== overview.title
		)
			onSelectWork({
				...work,
				published: overview.totals.published,
				chapters: overview.totals.total,
				title: overview.title,
			})
	}, [data, work, onSelectWork])
	const producer = useCallback(
		() => open({ workId, role: 'producer', page: { workId, view: 'studio' } }),
		[workId, open],
	)
	useEffect(() => {
		function shortcut(event: KeyboardEvent) {
			if (
				(event.ctrlKey || event.metaKey) &&
				event.key.toLowerCase() === 'j' &&
				!document.querySelector('[aria-modal="true"]')
			) {
				event.preventDefault()
				producer()
			}
		}
		window.addEventListener('keydown', shortcut)
		const off = onCreatorEvent(({ event }) => {
			if (
				event.type === 'config.changed' ||
				event.type === 'crew.queueChanged' ||
				((event.type === 'crew.boardChanged' ||
					event.type === 'crew.itemsChanged' ||
					event.type === 'workflow.assetChanged' ||
					event.type === 'asset.changed' ||
					event.type === 'crew.decisionChanged' ||
					event.type === 'crew.settingsChanged' ||
					event.type === 'crew.reworkChanged') &&
					event.payload.workId === workId)
			)
				refresh()
		})
		const offReady = onCreatorReady(refresh)
		return () => {
			off()
			offReady()
			window.removeEventListener('keydown', shortcut)
		}
	}, [producer, workId, refresh])
	useEffect(() => {
		let live = true
		const timer = setTimeout(
			() => {
				readBoard(workId).then(
					(board) => {
						if (live) {
							setData(board)
							setLoadError(undefined)
						}
					},
					(reason) => {
						if (live) setLoadError(humanizeError(reason))
					},
				)
			},
			version === 0 ? 0 : 60,
		)
		return () => {
			live = false
			clearTimeout(timer)
		}
	}, [workId, version])
	const run = async (fn: () => Promise<unknown>) => {
		setBusy(true)
		setError(undefined)
		try {
			await fn()
		} catch (cause) {
			setError(humanizeError(cause))
		} finally {
			setBusy(false)
			refresh()
		}
	}
	const heading = t('制作台')
	if (!data)
		return (
			<WorkbenchPage title={heading} onBack={back}>
				<Pane>
					{loadError ? (
						<ErrorNotice error={{ message: loadError.message }} />
					) : (
						<Skeleton />
					)}
				</Pane>
			</WorkbenchPage>
		)
	const { overview, series, stages, rows, needs, preflight } = data
	const volumes = series.volumes.map((volume) => {
		const chapters = volume.works.flatMap((w) => w.chapters)
		return {
			...volume,
			totalCount: chapters.length,
			publishedCount: chapters.filter((c) => c.published).length,
			pendingCount:
				volume.volumeId === overview.volumeId ? needs.length : undefined,
		}
	})
	const volume = volumes.find((v) => v.volumeId === overview.volumeId)
	const chapters =
		volume?.works.find((w) => w.workId === workId)?.chapters ?? []
	function select(id: string) {
		const vol = volumes.find((v) => v.works.some((w) => w.workId === id))
		const next = vol?.works.find((w) => w.workId === id)
		if (next)
			onSelectWork({
				workId: id,
				title: next.title,
				chapters: next.chapters.length,
				published: next.chapters.filter((c) => c.published).length,
				imported: false,
				volumeTitle: vol?.title,
				coverUrl: next.cover ? thumbnail(next.cover.src) : undefined,
			})
	}
	const stageLabels = {
		import: t('导入'),
		outline: t('目录'),
		illustrations: t('插图'),
		style: t('画风'),
		characters: t('主要角色'),
		first_chapter: t('首章'),
		production: t('连续制作'),
	}
	const states = {
		pending: t('等待'),
		writing: t('编剧中'),
		reviewing: t('审稿中'),
		directing: t('演出中'),
		illustrating: t('绘制中'),
		ready: t('就绪'),
		published: t('已发布'),
		needs_attention: t('需要处理'),
	}
	const tabs = [
		{ value: 'all', label: t('全部') },
		{ value: 'published', label: t('已发布') },
		{ value: 'working', label: t('制作中') },
		{ value: 'issues', label: t('需要处理') },
		{ value: 'waiting', label: t('等待') },
	]
	const filtered = rows.filter(
		(row) =>
			filter === 'all' ||
			(filter === 'published'
				? row.published
				: filter === 'issues'
					? row.itemIds.length || row.status === 'needs_attention'
					: filter === 'working'
						? row.steps.some((s) => s.status === 'running')
						: row.status === 'pending'),
	)
	const queued = overview.queue.entries.find((row) => row.workId === workId)
	const unknownRefs =
		queued?.resumeRefs.filter((ref) => ref.resultUnknown) ?? []
	const unknown = unknownRefs.length > 0
	const onlyText =
		unknownRefs.length === 1 && unknownRefs[0]?.requestKind === 'text'
			? unknownRefs[0]
			: undefined
	const reviewRecovery = needs.find(
		(item) => item.sourceKind === 'review_recovery',
	)
	const downstream = reviewRecovery?.ownerRoute.view === 'review_downstream'
	const reviewReason = downstream
		? t('本章有待处理的舞台或画面返工。')
		: t('本章审稿重复要求返修，但剧本没有变化。')
	const reviewImpact = downstream
		? t('请在制片会话确认返工，应用修改后继续复审。')
		: t('查看审稿要求，应用本章修改后再复审。')
	const failed = rows.filter(
		(row) =>
			row.chapterId !== reviewRecovery?.chapterId &&
			row.steps.some((step) => step.status === 'failed') &&
			!unknownRefs.some(
				(ref) => !ref.chapterId || ref.chapterId === row.chapterId,
			),
	)
	const stopped =
		overview.controls.stopped ||
		overview.controls.resumeRequired ||
		Boolean(reviewRecovery)
	const stop = overview.controls.requested && !stopped
	const resume = async () => {
		const result = await call('crew.resume', {
			workId,
			chapterId: reviewRecovery?.chapterId,
		})
		if (!result.resumed) {
			const reason = result.queue.entries.find(
				(row) => row.workId === workId,
			)?.reason
			setError({
				message: display(
					reason,
					reviewRecovery
						? t('请先应用实际修改，再继续复审。')
						: t('未能继续制作，请检查此步骤的待办或当前状态。', {
								ns: 'sessions',
							}),
				),
			})
		}
	}
	function owner(item: CrewItem): CrewRoleDto {
		return (
			item.ownerRoute.role ??
			(item.failedAttemptId
				? 'painter'
				: item.groupId
					? 'art_supervisor'
					: 'producer')
		)
	}
	function visit(item: CrewItem) {
		void run(async () => {
			const latest = await call('crew.item', { workId, itemId: item.itemId })
			if (
				latest.status !== 'open' ||
				latest.workId !== workId ||
				latest.failedAttemptId !== item.failedAttemptId ||
				latest.groupId !== item.groupId ||
				latest.proposalId !== item.proposalId
			) {
				setError({ message: t('事项已变化，请重新选择。') })
				return
			}
			open({
				workId,
				role: owner(latest),
				sessionId: latest.sessionId,
				decisionRef: latest.decisionRef,
				proposalId: latest.proposalId,
				page: latest.ownerRoute,
				focus: latest.ownerRoute.focus,
				anchorKind: latest.ownerRoute.anchorKind,
				anchorId: latest.ownerRoute.anchorId,
				item: latest,
			})
		})
	}
	const issue = preflight.problems?.[0]
	const broken = crewRoles.find((role) => role === issue?.role)
	const brokenRoles = new Set(
		preflight.problems
			?.filter(
				(problem) =>
					problem.role !== 'image' && problem.code !== 'tool_disabled',
			)
			.map((problem) => problem.role),
	)
	const preflightDetails = formatPreflightSummary({
		...preflight,
		roles: preflight.steps ?? [],
	})
	const preflightHeadline =
		issue?.role === 'image'
			? t('请在模型与供应商设置中配置图片模型')
			: issue?.code === 'tool_disabled' && broken
				? t('请在「{{role}}」的职务设置中启用必需的交付工具', {
						role: CREW_ROLE_META[broken].label,
					})
				: brokenRoles.size === 1 && broken
					? t('「{{role}}」尚未完成模型配置', {
							role: CREW_ROLE_META[broken].label,
						})
					: brokenRoles.size > 1
						? t('{{count}} 个职务尚未完成模型配置', {
								count: brokenRoles.size,
							})
						: t('请检查模型设置')
	const context =
		volume?.title && volume.title !== overview.title
			? `${overview.title} · ${volume.title}`
			: overview.title
	const applicableStages = stages.filter((stage) => stage.applicable)
	const hasCurrentStage = applicableStages.some(
		(stage) => stage.status === 'current',
	)
	const lastCompletedIndex =
		!hasCurrentStage && preflight.ok
			? applicableStages.findLastIndex((stage) => stage.status === 'completed')
			: -1
	const rowsById = new Map(rows.map((row) => [row.chapterId, row]))
	const showAssets = needs.some((item) => item.sourceKind === 'asset_failure')
	const preparing =
		overview.preparation.some(({ status }) =>
			['running', 'failed', 'waiting'].includes(status),
		) && applicableStages.find((stage) => stage.status === 'current')
	const showProductionControl = stop || (!unknown && (stopped || preflight.ok))
	return (
		<WorkbenchPage
			title={heading}
			testId="studio"
			context={context}
			actions={
				<div className={s.actions}>
					{state?.returnSession?.workId === workId && (
						<Button
							variant="ghost"
							size="sm"
							onClick={() => {
								go(-1)
								open(state.returnSession)
							}}
						>
							{t('返回会话', { ns: 'sessions' })}
						</Button>
					)}
					<Button
						variant="ghost"
						icon={Settings}
						size="sm"
						onClick={() =>
							setDialog({ type: 'settings', title: t('作品设置') })
						}
					>
						{t('作品设置')}
					</Button>
					<Button
						variant="ghost"
						icon={Share2}
						size="sm"
						onClick={() => go('/export', { state: { from: 'studio' } })}
					>
						{t('导出与分享')}
					</Button>
					<Button icon={Brush} size="sm" onClick={() => go('/redraw')}>
						{t('重画')}
					</Button>
					{showProductionControl && (
						<Button
							variant={stop ? 'secondary' : 'primary'}
							icon={stop ? CircleStop : Play}
							disabled={busy || (!stop && !preflight.ok)}
							size="sm"
							data-testid="production-control"
							onClick={() =>
								void run(() =>
									stop
										? call('crew.stop', { workId })
										: stopped
											? resume()
											: call('crew.start', { workId, autoStart: true }),
								)
							}
						>
							{stop
								? t('立即停止')
								: reviewRecovery
									? t('继续复审')
									: stopped
										? t('继续制作')
										: t('开始制作')}
						</Button>
					)}
				</div>
			}
			rail={
				<FlowRail
					ariaLabel={t('制作流程')}
					items={applicableStages.map((stage, index) => ({
						id: stage.stepId,
						label: stageLabels[stage.stepId],
						status:
							index === lastCompletedIndex
								? 'current'
								: stageStatus[stage.status],
						disabled: !stage.applicable || stage.status === 'future',
						onClick: () =>
							[
								'import',
								'outline',
								'illustrations',
								'style',
								'characters',
							].includes(stage.stepId)
								? go('/review/' + stage.stepId)
								: setDialog({
										type: 'stage',
										stage,
										title: stageLabels[stage.stepId],
									}),
					}))}
				/>
			}
		>
			<Pane width={240} padding="compact">
				<VolumeList
					heading={t('分卷')}
					items={volumes}
					activeVolumeId={overview.volumeId}
					activeWorkId={workId}
					onSelectWork={select}
					onSelectVolume={(id) => {
						const next = volumes.find((v) => v.volumeId === id)?.works[0]
						if (next) select(next.workId)
					}}
				/>
			</Pane>
			<Pane scroll={false} padding="none">
				<ScrollArea
					className={s.scroll}
					viewportClassName={s.boardViewport}
					viewportTestId="board-scroll"
				>
					<ReadingColumn width="board" className={s.board}>
						{needs.length > 0 && (
							<div data-testid="needs">
								{[
									{
										heading: t('需要你'),
										items: needs.filter(
											(item) =>
												item.proposalId &&
												item.sourceKind !== 'review_recovery',
										),
									},
									{
										heading: t('需要处理'),
										items: needs.filter(
											(item) =>
												!item.proposalId ||
												item.sourceKind === 'review_recovery',
										),
									},
								]
									.filter((group) => group.items.length > 0)
									.map((group) => (
										<NeedGrid
											key={group.heading}
											heading={group.heading}
											items={group.items.map((item) => {
												const role = owner(item)
												const chapterId =
													item.chapterId ?? item.ownerRoute.chapterId
												const chapter = chapterId
													? rowsById.get(chapterId)
													: undefined
												const review = item.sourceKind === 'review_recovery'
												return {
													id: item.itemId,
													proposalId: item.proposalId,
													role,
													roleLabel: chapter
														? `${CREW_ROLE_META[role].label} · ${chapter.title}`
														: undefined,
													title: review
														? reviewReason
														: display(item.reason, t('需要处理')),
													detail: review
														? reviewImpact
														: display(
																item.impact,
																item.proposalId
																	? t('打开会话查看提案并确认')
																	: display(item.ownerRoute.focus?.label),
															),
													urgent: review || Boolean(item.failedAttemptId),
												}
											})}
											onSelect={(id) => {
												const item = needs.find((item) => item.itemId === id)
												if (item) visit(item)
											}}
										/>
									))}
							</div>
						)}
						{(loadError || error) && (
							<ErrorNotice
								error={{ message: (loadError ?? error)?.message ?? '' }}
							/>
						)}
						{!preflight.ok && (
							<ModelPreflightBanner
								testId="preflight"
								summary={preflightHeadline}
								details={preflightDetails}
								detailsLabel={t('查看明细')}
								action={
									<Button
										size="sm"
										variant={stopped ? 'secondary' : 'primary'}
										icon={Settings}
										onClick={() => {
											if (issue?.code === 'tool_disabled') go('/work-settings')
											else if (broken)
												open({ workId, role: broken, settings: true })
											else go('/settings/models')
										}}
									>
										{t('前往设置')}
									</Button>
								}
							/>
						)}
						{unknown ? (
							<Banner
								testId="studio-unknown"
								action={
									<Button
										size="sm"
										onClick={() => {
											if (onlyText?.requestKey) {
												const { requestKey, executionId } = onlyText
												void run(async () => {
													await call('crew.request.retry', {
														workId,
														requestKey,
														executionId,
													})
												})
											} else go(queueTarget(workId, unknownRefs))
										}}
									>
										{onlyText
											? t('继续文字请求', { ns: 'queue' })
											: t('去制作队列')}
									</Button>
								}
							>
								{onlyText
									? t(
											'只继续未交付的文字请求，已完成内容会保留。重发可能产生额外用量。',
											{ ns: 'sessions' },
										)
									: t('请求结果不明，请在制作队列核对。')}
							</Banner>
						) : (
							stopped && (
								<Banner testId="studio-stopped">
									{reviewRecovery
										? reviewReason
										: display(queued?.reason, t('已停止'))}
									{' · '}
									{reviewRecovery ? reviewImpact : t('继续制作后执行')}
								</Banner>
							)
						)}
						{preparing && (
							<p className={s.preparation}>
								{t('准备中')} · {stageLabels[preparing.stepId]}
							</p>
						)}
						<div className={s.chapters}>
							<div className={s.title}>
								<h2>{t('章节看板')}</h2>
								{showAssets && (
									<Button
										icon={Brush}
										variant="ghost"
										onClick={() => go('/assets')}
									>
										{t('素材出错')}
									</Button>
								)}
								<Button
									icon={RotateCcw}
									variant="ghost"
									disabled={busy || !failed.length}
									onClick={() =>
										setDialog({ type: 'retry', title: t('批量重试'), failed })
									}
								>
									{t('批量重试')}
								</Button>
								<SegmentedTabs
									value={filter}
									items={tabs}
									onChange={setFilter}
								/>
							</div>
							<ChapterNav
								height="auto"
								divided
								testId="chapter-board"
								activeChapterId={active}
								onSelectChapter={(id) =>
									setActive(id === active ? undefined : id)
								}
								volumes={[
									{
										volumeId: overview.volumeId,
										title: volume?.title ?? overview.title,
										chapters: filtered.map((row) => ({
											chapterId: row.chapterId,
											title: row.title,
											numberLabel: String(row.seq).padStart(2, '0'),
											status: row.published
												? states.published
												: states[row.status],
											excluded:
												chapters.find((c) => c.chapterId === row.chapterId)
													?.participatesInAdaptation === false,
										})),
									},
								]}
								renderExtra={({ chapterId }) => {
									const row = rowsById.get(chapterId)
									if (!row) return null
									const step = row.steps.find(
										(step) => step.status === 'running',
									)
									const actor = step?.role && CREW_ROLE_META[step.role].label
									const activity = [actor, actionLabel(step?.action)]
										.filter(Boolean)
										.join(' · ')
									const art = row.thumbnails[0]
									return (
										<span className={s.columns}>
											<span className={s.flags}>
												{row.itemIds.length > 0 &&
													(row.published ||
														row.status !== 'needs_attention') && (
														<StatusWord tone="danger">
															{t('需要处理')}
														</StatusWord>
													)}
											</span>
											<span className={s.activity}>
												{step?.role && (
													<>
														<RoleAvatar role={step.role} size="sm" decorative />
														<span title={activity}>{activity}</span>
													</>
												)}
											</span>
											<span className={s.thumbnail}>
												{art && (
													<Tile
														variant="thumb"
														src={thumbnail(art.cachePath)}
														alt={row.title}
													/>
												)}
											</span>
										</span>
									)
								}}
								renderDetail={({ chapterId, excluded }) => {
									const row = rowsById.get(chapterId)
									if (!row) return null
									if (excluded) return <span>{t('仅供参考，不参与改编')}</span>
									return (
										<ChapterChain
											key={chapterId}
											row={row}
											reviewReason={
												reviewRecovery?.chapterId === chapterId
													? reviewReason
													: undefined
											}
											stopped={stopped}
											canRetry={failed.includes(row)}
											refresh={refresh}
											canResume={
												stopped &&
												!unknown &&
												Boolean(
													queued?.resumeRefs.some(
														(ref) => ref.chapterId === chapterId,
													),
												)
											}
											show={setDialog}
										/>
									)
								}}
							/>
						</div>
					</ReadingColumn>
				</ScrollArea>
				<div className={s.dock}>
					<ProducerDock workId={workId} onOpen={producer} />
				</div>
			</Pane>
			{dialog && (
				<StudioDialog
					target={dialog}
					board={data}
					close={() => {
						setDialog(undefined)
						refresh()
					}}
				/>
			)}
		</WorkbenchPage>
	)
}
