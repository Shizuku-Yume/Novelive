import type { ProductionSnapshot } from '@novelive/creator/contract'
import {
	ChevronRight,
	ChevronsDown,
	ChevronsUp,
	CircleStop,
	Ellipsis,
	History,
	ImageOff,
	Play,
	RotateCcw,
	Settings2,
	SquarePen,
	TriangleAlert,
} from 'lucide-react'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
	Button,
	ButtonLink,
	Chip,
	ConfirmDialog,
	Dropdown,
	EmptyState,
	ModelPreflightNotice,
	Page,
	ProgressBar,
	usePreflight,
	useToast,
} from '../../components'
import {
	formatChapterLabel,
	formatChapterNumeral,
	formatVolumeLabel,
} from '../../format/chapter'
import { formatCost } from '../../format/cost'
import { formatErrorText, humanizeError } from '../../format/errors'
import { i18n, msg, scoped } from '../../i18n'
import { workRoute } from '../../routes/production'
import { queuePosition, useProductionQueue } from '../work/queue'
import { chapterTitle, useWorkProduction } from '../work/WorkProduction'
import { AttentionAssets } from './AttentionAssets'
import {
	productionPrimaryAction,
	retryAllSummary,
	stopConfirmCopy,
	stopResultCopy,
} from './actions'
import {
	ChapterState,
	drawProgressText,
	stepName,
	stepProgress,
	steps,
} from './ChapterState'
import { PreparationPanel } from './PreparationPanel'
import styles from './Production.module.css'
import { ProductionNotice } from './ProductionNotice'
import { StaleAssetsDrawer, useStaleAssets } from './StaleAssets'
import { volumeLabelUnlessOrdinal } from './volumeLabel'

const t = scoped('production')

const workStatus = {
	idle: msg('空闲'),
	producing: msg('制作中'),
	stopped: msg('已停止'),
	confirm: msg('待确认'),
}

const formatInt = (value: number) =>
	new Intl.NumberFormat(i18n.language).format(value)

type Chapter = ProductionSnapshot['chapters'][number]

/** 四步流水线：写 › 审稿 › 演出 › 出图；当前步墨水微扫光 + 2px 下划条，已完成 / 未到的步用字重与颜色分层 */
const StepChain = memo(function StepChain({
	chapter,
	live,
}: {
	chapter: Chapter
	live: boolean
}) {
	if (chapter.status !== 'producing') return null
	const current = steps.indexOf(chapter.step)
	return (
		<span className={styles.steps}>
			{steps.map((step, index) => {
				const isCurrent = index === current
				const isDone = index < current
				return (
					<span className={styles.stepItem} key={step}>
						{index > 0 ? (
							<span className={styles.stepSep}>
								<ChevronRight aria-hidden="true" size={11} strokeWidth={1.8} />
							</span>
						) : null}
						{isCurrent ? (
							<span className={styles.stepActive}>
								<span className={live ? 'ink-shimmer' : styles.stepActiveIdle}>
									{t(stepName[step])}
								</span>
							</span>
						) : (
							<span className={isDone ? styles.stepDone : styles.stepUpcoming}>
								{t(stepName[step])}
							</span>
						)}
					</span>
				)
			})}
		</span>
	)
})

/**
 * 单行章节：memo 的生效前提是全部 props 引用稳定——快照经
 * reconcileDeep 合并后未变的 chapter/previous 行保留原引用，
 * title/pendingFlags 由父级按 id 缓存，操作回调在父级按 id 参数化。
 * 行内不再订阅 outlet context：快照洪流只重渲染真正变的那一行。
 */
const ChapterRow = memo(function ChapterRow({
	chapter,
	index,
	previous,
	title,
	live,
	workId,
	phase,
	blocked,
	pendingFlags,
	onOpenRuns,
	onRetry,
	onPrioritize,
	onUnprioritize,
	hasProducing,
	onRedo,
}: {
	chapter: Chapter
	index: number
	previous?: Chapter
	title: string
	live: boolean
	workId: string
	phase: ProductionSnapshot['phase']
	blocked: boolean
	pendingFlags: {
		retry: boolean
		redo: boolean
		prioritize: boolean
		unprioritize: boolean
	}
	/** 队列中是否真有章节在制作：priority 章的「等上一章」只在有制作进行时成立。 */
	hasProducing: boolean
	onRetry(workId: string, chapterId: string): void
	onPrioritize(workId: string, chapterId: string): void
	onUnprioritize(workId: string, chapterId: string): void
	onOpenRuns(workId: string, chapterId: string): void
	onRedo(chapter: Chapter): void
}) {
	const { chapterId, issue, priority, status } = chapter
	// 第一章没有上一章（previous 缺席）时永不显示「等上一章」；
	// 有上一章时只在它还在制作、或本章被提优先且队列里确有在制作章时显示。
	const waitForPrev =
		status === 'waiting' &&
		previous !== undefined &&
		(previous.status === 'producing' || (priority && hasProducing))
	const canPrioritize =
		phase === 'producing' && status === 'waiting' && !priority && !blocked
	const drawText = drawProgressText(chapter)

	return (
		<li aria-label={title} className="hover-row">
			<div className={styles.chapterRow}>
				<span className={styles.index}>{formatChapterNumeral(index)}</span>
				<span className={styles.name}>{title}</span>
				{priority ? (
					<span className={styles.priorityMark}>{t('优先')}</span>
				) : null}
				{waitForPrev ? (
					<span className={styles.waitChip}>{t('等上一章')}</span>
				) : null}
				<StepChain chapter={chapter} live={live} />
				{drawText ? <span className={styles.drawCount}>{drawText}</span> : null}
				<span className={styles.spacer} />
				{status === 'producing' && (
					<span className={styles.stepBar}>
						<ProgressBar
							value={stepProgress(chapter)}
							height={4}
							active={live}
							label={t('章节制作进度')}
						/>
					</span>
				)}
				{status !== 'waiting' || chapter.issue ? (
					<ChapterState chapter={chapter} />
				) : null}
				<span className={`row-actions ${styles.rowActions}`}>
					{status === 'published' && (
						<ButtonLink
							variant="ghost"
							size="sm"
							icon={Play}
							to={`${workRoute('play', workId)}?chapter=${encodeURIComponent(chapterId)}`}
						>
							{t('游玩')}
						</ButtonLink>
					)}
					{blocked && (
						<Button
							variant="ghost"
							size="sm"
							icon={RotateCcw}
							disabled={pendingFlags.retry}
							onClick={() => onRetry(workId, chapterId)}
						>
							{t('重试')}
						</Button>
					)}
					{status === 'published' && (
						<ButtonLink
							variant="ghost"
							size="sm"
							icon={SquarePen}
							to={`${workRoute('editor', workId)}?chapterId=${encodeURIComponent(chapterId)}`}
						>
							{t('编辑')}
						</ButtonLink>
					)}
					<Dropdown
						label={t('更多')}
						trigger={
							<Ellipsis aria-hidden="true" size={17} strokeWidth={1.8} />
						}
						items={[
							{
								label: t('重做本章'),
								icon: RotateCcw,
								disabled: pendingFlags.redo || status === 'producing',
								onSelect: () => onRedo(chapter),
							},
							...(canPrioritize
								? [
										{
											label: t('优先制作'),
											icon: ChevronsUp,
											disabled: pendingFlags.prioritize,
											onSelect: () => onPrioritize(workId, chapterId),
										},
									]
								: []),
							...(priority
								? [
										{
											label: t('取消优先'),
											icon: ChevronsDown,
											disabled: pendingFlags.unprioritize,
											onSelect: () => onUnprioritize(workId, chapterId),
										},
									]
								: []),
							{
								label: t('运行记录'),
								icon: History,
								onSelect: () => onOpenRuns(workId, chapterId),
							},
						]}
					/>
				</span>
			</div>
			{issue ? (
				<p className={`${styles.muted} ${styles.issueLine}`}>
					{formatErrorText(humanizeError(issue))}
				</p>
			) : null}
		</li>
	)
})

/** 等待章占位行：准备期还没有 chapter 行，按 work.chapterIds 合成，全部「等待」。 */
const WaitingRow = memo(function WaitingRow({
	title,
	index,
}: {
	title: string
	index: number
}) {
	return (
		<li aria-label={title}>
			<div className={styles.chapterRow}>
				<span className={styles.index}>{formatChapterNumeral(index)}</span>
				<span className={styles.name}>{title}</span>
				<span className={styles.spacer} />
				<ChapterState
					chapter={{
						chapterId: `waiting-${index}`,
						priority: false,
						status: 'waiting',
					}}
				/>
			</div>
		</li>
	)
})

/** 暂停原因逐条实话：crashed / stopped / chapter_failed / image_unsupported 各一句。 */
function pauseNoticeCopy(reason: string | undefined): string {
	switch (reason) {
		case 'crashed':
			return t('上次异常退出，制作已停止')
		case 'chapter_failed':
			return t('有章节失败，制作已暂停，请在失败的章节中重试。')
		case 'image_unsupported':
			return t(
				'出图所需的模型能力不足，制作已暂停，请在设置中更换支持识图的模型。',
			)
		case 'budget_paused':
			return t('已暂停：模型预算不足')
		default:
			return t('制作已停止')
	}
}

export function ProductionPage() {
	const { snapshot, run, pending, project, actionError } = useWorkProduction()
	const toast = useToast()
	const { workId, phase, status, blockedChapterId, chapters, preparation } =
		snapshot
	const primary = productionPrimaryAction(snapshot)
	const queue = useProductionQueue()
	const { preflight } = usePreflight()
	const {
		assets: staleAssets,
		error: staleError,
		resolve: resolveStale,
		retry: retryStale,
	} = useStaleAssets(workId)
	const [staleOpen, setStaleOpen] = useState(false)
	const [confirmStop, setConfirmStop] = useState(false)
	const [redoTarget, setRedoTarget] = useState<Chapter>()
	const navigate = useNavigate()

	// 行内操作回调按 (workId, chapterId) 参数化并用 useCallback 固定：
	// 快照流不换引用，memo 的 ChapterRow 才不会被回调翻新击穿。
	const retryChapter = useCallback(
		(work: string, chapterId: string) => {
			void run('production.retryChapter', { workId: work, chapterId })
		},
		[run],
	)
	const prioritizeChapter = useCallback(
		(work: string, chapterId: string) => {
			void run('production.prioritizeChapter', { workId: work, chapterId })
		},
		[run],
	)
	const unprioritizeChapter = useCallback(
		(work: string, chapterId: string) => {
			void run('production.unprioritizeChapter', { workId: work, chapterId })
		},
		[run],
	)
	const openChapterRuns = useCallback(
		(work: string, chapterId: string) => {
			navigate(
				`${workRoute('runs', work)}?chapter=${encodeURIComponent(chapterId)}`,
			)
		},
		[navigate],
	)
	// onRedo 直接转发 setRedoTarget：dispatch 本身引用恒定。
	const redoChapter = setRedoTarget

	// 进行中标记与行标题都按值缓存：内容没变就保留旧引用，
	// memo 的行 props 不因同值新对象而失效。
	const retryPending = pending('production.retryChapter')
	const redoPending = pending('production.redoChapter')
	const prioritizePending = pending('production.prioritizeChapter')
	const unprioritizePending = pending('production.unprioritizeChapter')
	const pendingFlags = useMemo(
		() => ({
			retry: retryPending,
			redo: redoPending,
			prioritize: prioritizePending,
			unprioritize: unprioritizePending,
		}),
		[retryPending, redoPending, prioritizePending, unprioritizePending],
	)
	const titleCache = useRef(new Map<string, string>())
	const chapterTitles = new Map<string, string>()
	for (const chapter of chapters) {
		const next = chapterTitle(snapshot, chapter.chapterId)
		const cached = titleCache.current.get(chapter.chapterId)
		chapterTitles.set(chapter.chapterId, cached === next ? cached : next)
	}
	titleCache.current = chapterTitles

	const published = chapters.filter(
		(chapter) => chapter.status === 'published',
	).length
	const flagged = chapters.filter((chapter) => chapter.issue)
	// 「等上一章」的判定事实：优先章只在队列确实有章节在制作时才显示等待。
	const hasProducingChapter = chapters.some(
		(chapter) => chapter.status === 'producing',
	)
	const writing = chapters.find(
		(chapter) => chapter.status === 'producing' && chapter.step !== 'draw',
	)
	const painting = chapters.find(
		(chapter) => chapter.status === 'producing' && chapter.step === 'draw',
	)
	const current = writing ?? painting
	const currentIndex = current
		? chapters.findIndex((chapter) => chapter.chapterId === current.chapterId)
		: -1
	// 视觉设定工作台（task 06）：confirm_visual 相位已死——章节行只在
	// firstChapterReady 成立时提交并当场恢复，confirm-visual 相位永不可观测。
	// 工作台入口与概览页同一份快照事实：工作台存在且第一章放行门还没开时，
	// 制作被视觉设定挡着，头部必须给出进工作台的主链接——与相位无关。
	const visualPending =
		snapshot.visual !== null && !snapshot.visual.gates.firstChapterReady
	const gate = visualPending
		? 'visual'
		: phase === 'confirm-first'
			? 'confirmFirst'
			: undefined
	const running = status === 'producing'
	const inactive = queue?.inactive.find(
		(work) =>
			(work.status === 'paused' || work.status === 'preparing') &&
			work.link.workId === workId,
	)
	const pauseReason =
		inactive?.status === 'paused'
			? inactive.reason
			: inactive?.status === 'preparing'
				? inactive.preparation.status === 'failed'
					? 'chapter_failed'
					: inactive.preparation.status === 'stopped'
						? 'stopped'
						: undefined
				: undefined
	const position = queuePosition(queue, workId)
	const isActiveWork = queue?.active?.link.workId === workId
	const live = queue ? isActiveWork && running : running
	const prepRunning = preparation?.status === 'running'
	const prepActionable =
		preparation &&
		(preparation.status === 'stopped' ||
			preparation.status === 'failed' ||
			preparation.status === 'blocked')
	// 已花费：整部作品跨准备与章节制作的累计用量（快照的 spend 字段由
	// 后端无时间窗汇总 usage 表，重启后依然完整）；各阶段分列仍在准备面板。
	const spendCost =
		snapshot.spend.referenceCostUsd !== null &&
		snapshot.spend.referenceCostUsd > 0
			? formatCost(snapshot.spend.referenceCostUsd)
			: undefined
	const spendTokens = snapshot.spend.inputTokens + snapshot.spend.outputTokens

	// 操作失败一律 toast（不替换页面）；成功提示由调用方按命令给。
	useEffect(() => {
		if (!actionError) return
		const failure = humanizeError(actionError.error)
		toast(formatErrorText(failure), TriangleAlert)
	}, [actionError, toast])

	async function resume() {
		if (await run('production.continue', { workId }))
			toast(
				prepActionable
					? t('继续准备，已完成的单元不会重做')
					: t('继续制作，被中断的任务会重做一遍'),
				Play,
			)
	}

	async function retryAll() {
		const failed: string[] = []
		for (const chapter of flagged) {
			const ok = await run('production.retryChapter', {
				workId,
				chapterId: chapter.chapterId,
			})
			if (!ok) failed.push(chapterTitle(snapshot, chapter.chapterId))
		}
		// 逐章汇总：哪些重试成功进队、哪些失败要单独看（PRD-9）。
		const summary = retryAllSummary(flagged.length, failed)
		toast(summary.text, summary.failed ? TriangleAlert : RotateCcw)
	}

	const hasChapterRows = chapters.length > 0
	// D5：准备期 / 章节行未建时，用 chapterTitles 合成等待列表，绝不出现「暂无章节」。
	const waitingTitles = !hasChapterRows
		? Object.entries(snapshot.chapterTitles ?? {}).map(([id, title], i) => ({
				id,
				title: title || formatChapterLabel({ index: i + 1 }),
			}))
		: []
	const totalChapters = hasChapterRows ? chapters.length : waitingTitles.length

	const stopCopy = stopConfirmCopy({
		prepRunning: prepRunning ?? false,
		chaptersRunning: running,
	})

	return (
		<Page
			eyebrow={
				project &&
				t('{{series}} · {{volume}}', {
					series: project.seriesTitle,
					volume: formatVolumeLabel({ index: project.volumeIndex }),
				})
			}
			title={t('制作')}
			actions={
				<div className={styles.actions}>
					<ButtonLink
						variant="ghost"
						icon={History}
						to={workRoute('runs', workId)}
					>
						{t('运行记录')}
					</ButtonLink>
					{primary.id === 'stop' && (
						<Button
							variant="danger"
							icon={CircleStop}
							disabled={pending('production.stop')}
							onClick={() => setConfirmStop(true)}
						>
							{stopCopy.title}
						</Button>
					)}
					{primary.id === 'start' &&
						(() => {
							const startBlocked = preflight !== undefined && !preflight.ok
							if (startBlocked)
								return (
									<ButtonLink
										variant="primary"
										icon={Settings2}
										to="/settings/models?tab=roles"
									>
										{t('前往模型设置')}
									</ButtonLink>
								)
							return (
								<Button
									variant="primary"
									icon={Play}
									disabled={pending('production.start')}
									onClick={() =>
										void run('production.start', { workId }).then((done) => {
											if (done) toast(t('开始制作'), Play)
										})
									}
								>
									{t('开始制作')}
								</Button>
							)
						})()}
					{primary.id === 'continuePreparation' && (
						<Button
							variant="primary"
							icon={Play}
							disabled={pending('production.continue')}
							onClick={() => void resume()}
						>
							{t('继续准备')}
						</Button>
					)}
					{primary.id === 'continueProduction' && (
						<Button
							variant="primary"
							icon={Play}
							disabled={pending('production.continue')}
							onClick={() => void resume()}
						>
							{t('继续制作')}
						</Button>
					)}
					{gate && (
						<ButtonLink variant="primary" to={workRoute(gate, workId)}>
							{gate === 'visual' ? t('视觉设定') : t('确认第一章')}
						</ButtonLink>
					)}
				</div>
			}
		>
			<div className={styles.flow}>
				<ModelPreflightNotice hideAction />
				<PreparationPanel />
				{/* 暂停提示条只解释原因，不放动作：恢复制作的入口在头部主操作
				    （stopped/crashed）或失败章节的行内重试（chapter_failed），
				    同页重复同一动作违反一页一个主操作。 */}
				{pauseReason && !prepActionable ? (
					<ProductionNotice kind="warning">
						<p>{pauseNoticeCopy(pauseReason)}</p>
					</ProductionNotice>
				) : null}
				{flagged.length > 0 && (
					<ProductionNotice
						kind="warning"
						key={JSON.stringify([
							blockedChapterId,
							...flagged.map(({ chapterId, issue }) => [chapterId, issue]),
						])}
						action={
							<Button
								variant="ghost"
								size="sm"
								icon={RotateCcw}
								disabled={pending('production.retryChapter')}
								onClick={() => void retryAll()}
							>
								{t('全部重试')}
							</Button>
						}
					>
						<p>{t('{{length}} 章需要处理', { length: flagged.length })}</p>
						{blockedChapterId && (
							<p>{t('制作已暂停，请在失败的章节中重试。')}</p>
						)}
					</ProductionNotice>
				)}
				<AttentionAssets />
				<section
					className={`${styles.panel} ${styles.panelBody}`}
					aria-label={t('制作状态')}
				>
					<div className={styles.statusGrid}>
						<div>
							<p className={styles.sectionLabel}>
								{currentIndex === -1 ? t('作品进度') : t('当前章节')}
							</p>
							{currentIndex === -1 ? (
								<h2 className={styles.headline}>
									{published === chapters.length && chapters.length
										? t('全部章节已发布')
										: prepRunning
											? t('正在准备制作')
											: published === 0 && !live
												? t('尚未开始制作')
												: t('等待下一个章节')}
								</h2>
							) : (
								<>
									{writing ? (
										<h2 className={styles.headline}>
											{formatChapterNumeral(currentIndex)}
											{' · '}
											{chapterTitle(snapshot, writing.chapterId)}
											<span className={styles.headlineStep}>
												{writing.status === 'producing'
													? t('（{{step}}）', {
															step: t(stepName[writing.step]),
														})
													: ''}
											</span>
										</h2>
									) : null}
									{painting ? (
										writing ? (
											<p className={styles.secondaryLine}>
												{drawProgressText(painting)
													? t('同时出图：{{chapter}}（{{progress}}）', {
															chapter: formatChapterLabel({
																index:
																	chapters.findIndex(
																		(chapter) =>
																			chapter.chapterId === painting.chapterId,
																	) + 1,
																title: chapterTitle(
																	snapshot,
																	painting.chapterId,
																),
															}),
															progress: drawProgressText(painting),
														})
													: t('同时出图：{{chapter}}', {
															chapter: formatChapterLabel({
																index:
																	chapters.findIndex(
																		(chapter) =>
																			chapter.chapterId === painting.chapterId,
																	) + 1,
																title: chapterTitle(
																	snapshot,
																	painting.chapterId,
																),
															}),
														})}
											</p>
										) : (
											<h2 className={styles.headline}>
												{formatChapterNumeral(currentIndex)}
												{' · '}
												{chapterTitle(snapshot, painting.chapterId)}
												<span className={styles.headlineStep}>
													{t('（{{step}}）', { step: t(stepName.draw) })}
												</span>
											</h2>
										)
									) : null}
								</>
							)}
							{totalChapters > 0 && published > 0 && (
								<ProgressBar
									value={totalChapters ? published / totalChapters : 0}
									label={t('已发布章节进度')}
									active={live}
								/>
							)}
							<span className={styles.muted}>
								{t('已发布 {{published}} / {{length}} 章', {
									published,
									length: totalChapters,
								})}
							</span>
							{spendCost || spendTokens > 0 ? (
								<span className={styles.spendLine}>
									{spendCost
										? t('已花费 约 {{cost}}', { cost: spendCost })
										: t('已花费')}
									{spendTokens > 0
										? t('（{{tokens}} tokens）', {
												tokens: formatInt(spendTokens),
											})
										: ''}
								</span>
							) : null}
						</div>
						{position !== undefined && position > 0 ? (
							<Chip>{t('排在第 {{position}} 位', { position })}</Chip>
						) : phase === 'preview' && position === undefined ? null : (
							<Chip active={position === 0 && running}>
								{t(workStatus[status])}
							</Chip>
						)}
					</div>
				</section>
				<div className={styles.sectionHead}>
					<h2 className={styles.sectionLabel} id="production-chapters">
						{project
							? t('{{volume}} · 共 {{length}} 章', {
									volume: volumeLabelUnlessOrdinal({
										index: project.volumeIndex,
										title: project.volumeTitle,
									}),
									length: totalChapters,
								})
							: t('章节')}
					</h2>
					{staleAssets.length > 0 ? (
						<Button
							variant="ghost"
							size="sm"
							icon={ImageOff}
							onClick={() => setStaleOpen(true)}
						>
							{t('{{count}} 张图过期', { count: staleAssets.length })}
						</Button>
					) : null}
				</div>
				<section className={styles.panel} aria-labelledby="production-chapters">
					{hasChapterRows ? (
						<ol className={styles.rows}>
							{chapters.map((chapter, index) => (
								<ChapterRow
									key={chapter.chapterId}
									chapter={chapter}
									index={index}
									previous={index > 0 ? chapters[index - 1] : undefined}
									hasProducing={hasProducingChapter}
									title={
										chapterTitles.get(chapter.chapterId) ?? chapter.chapterId
									}
									live={live}
									workId={workId}
									phase={phase}
									blocked={blockedChapterId === chapter.chapterId}
									pendingFlags={pendingFlags}
									onRetry={retryChapter}
									onPrioritize={prioritizeChapter}
									onUnprioritize={unprioritizeChapter}
									onOpenRuns={openChapterRuns}
									onRedo={redoChapter}
								/>
							))}
						</ol>
					) : waitingTitles.length ? (
						<ol className={styles.rows}>
							{waitingTitles.map((chapter, index) => (
								<WaitingRow
									key={chapter.id}
									title={chapter.title}
									index={index}
								/>
							))}
						</ol>
					) : (
						<div className={styles.panelBody}>
							<EmptyState
								icon={SquarePen}
								title={t('暂无章节')}
								text={t('作品还没有章节。')}
							/>
						</div>
					)}
				</section>
			</div>
			<StaleAssetsDrawer
				workId={workId}
				assets={staleAssets}
				open={staleOpen}
				onClose={() => setStaleOpen(false)}
				error={staleError}
				onRetry={retryStale}
				onResolved={resolveStale}
			/>
			<ConfirmDialog
				open={confirmStop}
				title={stopCopy.title}
				message={stopCopy.message}
				confirmLabel={stopCopy.title}
				danger
				busy={pending('production.stop')}
				onConfirm={() => {
					setConfirmStop(false)
					void run('production.stop', { workId }).then((done) => {
						if (!done) return
						// 计数是真实的：零就是什么都没中断，toast 不谎称。
						toast(stopResultCopy(done), CircleStop)
					})
				}}
				onCancel={() => setConfirmStop(false)}
			/>
			<ConfirmDialog
				open={redoTarget !== undefined}
				title={t('重做本章')}
				message={
					redoTarget
						? redoTarget.status === 'published'
							? t(
									'《{{chapter}}》会从写剧本开始重做，已发布的内容会被新版本替换；重做期间其他章节照常排队。',
									{ chapter: chapterTitle(snapshot, redoTarget.chapterId) },
								)
							: t(
									'《{{chapter}}》会从写剧本开始重做，已有的中间结果会废弃重跑。',
									{ chapter: chapterTitle(snapshot, redoTarget.chapterId) },
								)
						: ''
				}
				confirmLabel={t('重做本章')}
				busy={pending('production.redoChapter')}
				onConfirm={() => {
					if (!redoTarget) return
					const chapterId = redoTarget.chapterId
					setRedoTarget(undefined)
					void run('production.redoChapter', { workId, chapterId }).then(
						(done) => {
							if (done) toast(t('已排入重做'), RotateCcw)
						},
					)
				}}
				onCancel={() => setRedoTarget(undefined)}
			/>
		</Page>
	)
}
