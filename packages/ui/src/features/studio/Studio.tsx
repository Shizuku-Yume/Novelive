import {
	type CrewItem,
	type CrewRoleDto,
	crewRoles,
} from '@novelive/creator/contract'
import {
	Brush,
	CircleStop,
	Info,
	Play,
	RotateCcw,
	Settings,
	Share2,
} from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Navigate, useLocation, useNavigate } from 'react-router-dom'
import { actionLabel } from '../../format/action'
import { display } from '../../format/display'
import {
	type HumanizedError,
	humanizeError,
	placeholderIssue,
} from '../../format/errors'
import { formatPreflightSummary } from '../../hooks/usePreflight'
import {
	Banner,
	Button,
	ChapterNav,
	CREW_ROLE_META,
	ErrorNotice,
	FlowRail,
	IconButton,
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
	Tooltip,
	useToast,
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
import s from './Studio.module.css'
import { type Destination, StudioDialog } from './StudioDialog'
import { useCrewRoles } from './useCrewRoles'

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
		<BoardPage
			key={work.workId}
			work={work}
			back={back}
			onSelectWork={onSelectWork}
		/>
	) : (
		<Navigate to="/" replace />
	)
}

function PictureCount({ pictures }: { pictures: Board['pictures'] }) {
	const { t } = useTranslation('studio')
	const { drawn, initial, initialDrawn, outline, direction, min, max } =
		pictures
	const history = [t('含未采用和重画的图片，不含原文插图和复用的图片。')]
	if (initialDrawn !== undefined)
		history.push(
			t('导入时按原文粗估 {{min}}–{{max}} 张，已画 {{drawn}} 张。', {
				...initial,
				drawn: initialDrawn,
			}),
		)
	if (outline)
		history.push(
			t(
				'确认目录后按人物、造型和地点估计 {{min}}–{{max}} 张，已画 {{drawn}} 张。',
				outline,
			),
		)
	if (direction)
		history.push(
			t(
				'分镜完成后按去重的待画清单估计 {{min}}–{{max}} 张，已画 {{drawn}} 张。',
				direction,
			),
		)
	const hint = history.join('\n')
	const parts = [t('已画 {{drawn}} 张', { drawn })]
	if (max > initial.max) parts.push(t('最初预计 {{min}}–{{max}} 张', initial))
	if (max > drawn) parts.push(t('预计共 {{min}}–{{max}} 张', { min, max }))
	return (
		<span className={`${s.pictures} ${s.preparation} tabular-nums`}>
			<span data-testid="studio-pictures">{parts.join(' · ')}</span>
			<Tooltip text={hint}>
				<IconButton icon={Info} size="sm" label={hint} title={undefined} />
			</Tooltip>
		</span>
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
	const roles = useCrewRoles(workId)?.roles
	const reading = roles?.find(({ role }) => role === 'archivist')?.reading
	const [data, setData] = useState<Board>()
	const toast = useToast()
	const pictures = data?.pictures
	useEffect(() => {
		if (!pictures?.overrun || pictures.max <= pictures.drawn) return
		const key = `novelive.pictureOverrun.${workId}`
		if (localStorage.getItem(key)) return
		toast(
			t('已画 {{drawn}} 张，超过最初预计的 {{min}}–{{max}} 张。制作会继续。', {
				drawn: pictures.drawn,
				...pictures.initial,
			}),
		)
		localStorage.setItem(key, '1')
	}, [pictures, workId, toast, t])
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
				(event.type === 'usage.recorded' &&
					(!event.payload.workId || event.payload.workId === workId)) ||
				((event.type === 'crew.boardChanged' ||
					event.type === 'crew.itemsChanged' ||
					event.type === 'workflow.assetChanged' ||
					event.type === 'asset.changed' ||
					event.type === 'asset.candidatesChanged' ||
					event.type === 'bible.changed' ||
					event.type === 'chapter.changed' ||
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
	const { overview, series, stages, rows, preflight } = data
	// 中断和待核实请求分别汇总，不重复列出同一请求的素材卡。
	const unknownRefs =
		overview.queue.entries
			.find((row) => row.workId === workId)
			?.resumeRefs.filter((ref) => ref.resultUnknown) ?? []
	const resumable = (item: CrewItem) =>
		item.sourceKind === 'interruption' ||
		(!!item.imageDeliveryUnknown &&
			unknownRefs.some(
				(ref) => ref.requestKey === item.imageDeliveryUnknown?.requestKey,
			)) ||
		(item.sourceKind === 'request' && item.actions.includes('retry'))
	const needs = data.needs.filter((item) => !resumable(item))
	// 同一章因为同一个原因停下的图只列一张卡，不重复刷屏。
	const alike = (item: CrewItem) =>
		item.sourceKind === 'asset_failure'
			? needs.filter(
					(other) =>
						other.sourceKind === 'asset_failure' &&
						other.chapterId === item.chapterId &&
						other.issueKind === item.issueKind &&
						other.reason === item.reason,
				)
			: [item]
	const cut = new Set(
		data.needs.filter(resumable).map(({ chapterId }) => chapterId),
	)
	const halted = rows.filter((row) => cut.has(row.chapterId))
	const haltedNames = halted
		.map(({ title }) => t('「{{title}}」', { title }))
		.join('')
	const volumes = series.volumes.map((volume) => {
		const chapters = volume.works
			.flatMap((w) => w.chapters)
			.filter((c) => c.participatesInAdaptation)
		return {
			...volume,
			totalCount: chapters.length,
			publishedCount: chapters.filter((c) => c.published).length,
			pendingCount:
				volume.volumeId === overview.volumeId ? needs.length : undefined,
			pendingLabel:
				volume.volumeId === overview.volumeId &&
				needs.some(
					(item) => !item.proposalId || item.sourceKind === 'review_recovery',
				)
					? t('{{count}} 项待处理', { count: needs.length })
					: undefined,
		}
	})
	const volume = volumes.find((v) => v.volumeId === overview.volumeId)
	const currentWork = volume?.works.find((w) => w.workId === workId)
	const chapters = currentWork?.chapters ?? []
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
	const showFilters = rows.some(
		(row) =>
			row.status !== rows[0].status ||
			row.published !== rows[0].published ||
			Boolean(row.itemIds.length) !== Boolean(rows[0].itemIds.length),
	)
	const filtered =
		!showFilters || filter === 'all'
			? rows
			: rows.filter((row) =>
					filter === 'published'
						? row.published
						: filter === 'issues'
							? row.itemIds.length || row.status === 'needs_attention'
							: filter === 'working'
								? row.steps.some((s) => s.status === 'running')
								: row.status === 'pending',
				)
	const queued = overview.queue.entries.find((row) => row.workId === workId)
	const onlyText =
		unknownRefs.length > 0 &&
		unknownRefs.every((ref) => ref.requestKind === 'text')
			? unknownRefs[0]
			: undefined
	const picturesToReview = unknownRefs.filter(
		(ref) => ref.requestKind === 'image',
	)
	const lostImages = picturesToReview.length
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
			row.status !== 'published' &&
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
	// 没有要人处理的事、流程又在跑：缺的图正在补，不是出了错。
	const redrawing = stop && !needs.length && queued?.state === 'running'
	// 没画成、先用别的图顶着的章节：能玩，但还欠着图。
	const substituted = rows.filter((row) => row.placeholderCount > 0)
	// 报错停下的图和章节：一次全部重来，不用一张张点。
	const errors =
		!reviewRecovery &&
		!redrawing &&
		(needs.some(
			(item) =>
				item.sourceKind === 'asset_failure' &&
				!item.imageDeliveryUnknown &&
				item.actions.includes('same'),
		) ||
			(stopped &&
				!lostImages &&
				roles?.some(({ status }) => status === 'error')) ||
			failed.length > 0 ||
			(!stop && substituted.length > 0))
	const resume = async (retryFailed = false) => {
		const result = await call('crew.resume', {
			workId,
			chapterId: reviewRecovery?.chapterId,
			retryFailed,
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
	const rowsById = new Map(rows.map((row) => [row.chapterId, row]))
	const showAssets = data.needs.some(
		(item) => item.sourceKind === 'asset_failure',
	)
	const currentStage = applicableStages.find(
		(stage) => stage.status === 'current',
	)
	const preparing =
		!stopped &&
		overview.preparation.some(({ status }) =>
			['running', 'failed', 'waiting'].includes(status),
		) &&
		currentStage
	// 停在确认点时没有可停的任务，也不能绕过确认重新开始。
	const awaiting =
		queued?.state === 'waiting_confirm' && !queued.activeTaskIds.length
	const { total, published } = overview.totals
	const finished =
		total > 0 && published === total && overview.totals.outdated === 0
	const showProductionControl =
		!awaiting && (stop || stopped || (preflight.ok && !finished))
	const firstSteps =
		!stop &&
		!stopped &&
		!awaiting &&
		!errors &&
		!needs.length &&
		!published &&
		chapters.some((chapter) => chapter.participatesInAdaptation) &&
		(preflight.ok || (issue && !brokenRoles.has('writer')))
	const hasPictures =
		currentWork?.cover || currentWork?.hasArtwork || showAssets
	const stoppedBanner = stopped && !lostImages
	const productionControl = showProductionControl && (stop || !errors) && (
		<Button
			variant={stop || firstSteps ? 'secondary' : 'primary'}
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
					: stopped || published > 0
						? t('继续制作')
						: t('开始制作')}
		</Button>
	)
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
						onClick={() => go('/work-settings')}
					>
						{t('作品设置')}
					</Button>
					{overview.totals.playable > 0 && (
						<Button
							variant="ghost"
							icon={Share2}
							size="sm"
							onClick={() => go('/export', { state: { from: '/studio' } })}
						>
							{t('导出与分享')}
						</Button>
					)}
					{hasPictures && (
						<Button icon={Brush} size="sm" onClick={() => go('/redraw')}>
							{t('重画')}
						</Button>
					)}
					{errors && !awaiting && (
						<Button
							variant="primary"
							icon={RotateCcw}
							disabled={busy || !preflight.ok}
							size="sm"
							data-testid="retry-all"
							onClick={() => void run(() => resume(true))}
						>
							{t('全部重试')}
						</Button>
					)}
					{!firstSteps && !stoppedBanner && productionControl}
				</div>
			}
			rail={
				<FlowRail
					ariaLabel={t('制作流程')}
					items={applicableStages.map((stage) => ({
						id: stage.stepId,
						label: stageLabels[stage.stepId],
						status: stageStatus[stage.status],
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
							<div className={s.needs} data-testid="needs">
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
												(!item.proposalId ||
													item.sourceKind === 'review_recovery') &&
												alike(item)[0] === item,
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
												const count = alike(item).length
												const issue = item.imageDeliveryUnknown
													? humanizeError('image_delivery_unknown')
													: placeholderIssue(item)
												return {
													id: item.itemId,
													proposalId: item.proposalId,
													role,
													roleLabel: chapter
														? `${CREW_ROLE_META[role].label} · ${chapter.title}`
														: undefined,
													title: review
														? reviewReason
														: (issue?.message ??
															display(item.reason, t('需要处理'))),
													detail: review
														? reviewImpact
														: item.imageDeliveryUnknown
															? t('素材出错')
															: count > 1
																? t('{{count}} 张图因此停下', { count })
																: (issue?.hint ??
																	display(
																		item.impact,
																		item.proposalId
																			? t('打开会话查看提案并确认')
																			: display(item.ownerRoute.focus?.label),
																	)),
													urgent: review || Boolean(item.failedAttemptId),
													picture:
														count > 1
															? undefined
															: item.picture && {
																	src: thumbnail(item.picture.cachePath),
																	portrait: item.picture.portrait,
																},
												}
											})}
											onSelect={(id) => {
												const item = needs.find((item) => item.itemId === id)
												if (!item) return
												if (alike(item).length > 1) go('/assets')
												else visit(item)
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
						{firstSteps && (
							<Banner
								testId="studio-first-steps"
								action={
									<div className={s.actions}>
										{productionControl}
										<Button
											size="sm"
											variant="primary"
											disabled={busy}
											onClick={() =>
												go(`/create?sample=${encodeURIComponent(workId)}`)
											}
										>
											{t('先看样片')}
										</Button>
									</div>
								}
							>
								{t('还没有可玩的章节。')}
							</Banner>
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
										variant={firstSteps ? 'secondary' : 'primary'}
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
						{lostImages > 0 && (
							<Banner
								testId="studio-unknown"
								action={
									<Button
										size="sm"
										onClick={() =>
											go(
												`/queue?${new URLSearchParams({ workId, requestKey: picturesToReview[0].requestKey ?? '' })}`,
											)
										}
									>
										{t('去制作队列')}
									</Button>
								}
							>
								{t(
									'未收到 {{count}} 张图，服务商可能已计费。请逐张确认是否重画。',
									{
										count: lostImages,
									},
								)}
							</Banner>
						)}
						{onlyText?.requestKey && !stopped ? (
							<Banner
								testId="studio-unknown"
								action={
									<Button
										size="sm"
										disabled={busy}
										onClick={() => {
											const { requestKey, executionId } = onlyText
											if (requestKey)
												void run(() =>
													call('crew.request.retry', {
														workId,
														requestKey,
														executionId,
													}),
												)
										}}
									>
										{t('继续这条回复', { ns: 'queue' })}
									</Button>
								}
							>
								{t('有一条回复中断了，已完成的内容会保留。')}
							</Banner>
						) : (
							stoppedBanner && (
								<Banner testId="studio-stopped" action={productionControl}>
									{halted.length
										? [
												// 因报错停下时先说原因，再说会接着做。
												queued?.state === 'needs_attention' &&
													display(queued.reason),
												halted.length &&
													(errors
														? t('{{chapters}}停在半路，重试会接着做。', {
																chapters: haltedNames,
															})
														: t('{{chapters}}停在半路，继续制作会接着做。', {
																chapters: haltedNames,
															})),
											]
												.filter(Boolean)
												.join(' ')
										: reviewRecovery
											? `${reviewReason} · ${reviewImpact}`
											: queued?.manualStop && currentStage
												? t('停在「{{stage}}」，已完成的内容会保留。', {
														stage: stageLabels[currentStage.stepId],
													})
												: display(queued?.reason, t('已停止'))}
								</Banner>
							)
						)}
						{errors && substituted.length > 0 && (
							<Banner testId="studio-substituted">
								{t('{{chapters}}里有图没画成，先用别的图顶着，重试会重新画。', {
									chapters: substituted
										.map(({ title }) => t('「{{title}}」', { title }))
										.join(''),
								})}
							</Banner>
						)}
						{/* 停在需要处理却没有对应的卡：把原因写出来，不只在章节上标红。 */}
						{!stopped &&
							!needs.length &&
							queued?.state === 'needs_attention' &&
							queued.reason && (
								<Banner testId="studio-reason">
									{queued.issueKind
										? humanizeError(queued.issueKind).message
										: display(queued.reason)}
								</Banner>
							)}
						{preparing && (
							<p className={s.preparation}>
								{t('准备中')} · {stageLabels[preparing.stepId]}
								{reading &&
									` · ${t('通读原文 {{done}} / {{total}} 章', reading)}`}
							</p>
						)}
						<div className={s.chapters}>
							<div className={s.title}>
								<h2>{t('章节看板')}</h2>
								<PictureCount pictures={data.pictures} />
								<Button
									size="sm"
									variant="ghost"
									onClick={() =>
										go(`/usage?${new URLSearchParams({ workId })}`)
									}
								>
									{t('全书用量', { ns: 'usage' })}
								</Button>
								{showAssets && (
									<Button
										icon={Brush}
										variant="ghost"
										onClick={() => go('/assets')}
									>
										{t('素材出错')}
									</Button>
								)}
								{showFilters && (
									<SegmentedTabs
										value={filter}
										items={tabs}
										onChange={setFilter}
									/>
								)}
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
												: stopped && cut.has(row.chapterId)
													? t('已中断')
													: redrawing && row.status === 'needs_attention'
														? t('制作中')
														: row.status === 'illustrating' && row.paint.total
															? `${states.illustrating} ${row.paint.done} / ${row.paint.total}`
															: states[row.status],
											statusTone: row.published
												? 'success'
												: (stopped && cut.has(row.chapterId)) ||
														(!redrawing && row.status === 'needs_attention')
													? 'danger'
													: 'neutral',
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
									const own = needs.filter((item) =>
										row.itemIds.includes(item.itemId),
									)
									const flag = own.length
										? own.some((item) => !item.proposalId)
											? t('需要处理')
											: t('待确认')
										: undefined
									const art = row.thumbnail
									return (
										<span className={s.columns}>
											<span className={s.flags}>
												{flag &&
													(row.published ||
														row.status !== 'needs_attention') && (
														<StatusWord tone="danger">{flag}</StatusWord>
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
