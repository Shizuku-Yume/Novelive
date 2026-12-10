import type { CommandOutput } from '@novelive/creator/contract'
import {
	BookOpen,
	ChevronDown,
	CircleCheck,
	Clapperboard,
	Ellipsis,
	NotebookPen,
	Package,
	Palette,
	Play,
	Settings2,
} from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { Button } from '../../components/Button'
import {
	Card,
	ChapterStatusMark,
	Chip,
	ProgressBar,
	SectionLabel,
} from '../../components/Card'
import { Dropdown } from '../../components/Dropdown'
import { Banner, Pagination, Tooltip } from '../../components/Extended'
import { ButtonLink } from '../../components/Feedback'
import { EmptyState, Page } from '../../components/Page'
import { WorkCover } from '../../components/WorkCover'
import { formatChapterNumeral, formatVolumeLabel } from '../../format/chapter'
import { formatErrorText, humanizeError } from '../../format/errors'
import { msg, scoped } from '../../i18n'
import { productionRoutes, workRoute } from '../../routes/production'
import { PreparationPanel } from '../production/PreparationPanel'
import { queuePosition, useProductionQueue } from './queue'
import { ExportPackage } from './share/ExportPackage'
import local from './WorkPage.module.css'
import { chapterTitle, useWorkProduction } from './WorkProduction'
import { WorkSettingsDrawer } from './WorkSettings'

const t = scoped('work')
const pageSize = 8

const stepLabel = {
	write: msg('写剧本'),
	review: msg('审稿'),
	stage: msg('演出'),
	draw: msg('出图'),
} as const

function QueueChip({
	position,
	running,
	stopped,
}: {
	position?: number
	running: boolean
	stopped: boolean
}) {
	if (position === 0 && running) return <Chip active>{t('正在处理')}</Chip>
	if (position !== undefined && position > 0)
		return <Chip>{t('排在第 {{value}} 位', { value: position })}</Chip>
	if (stopped) return <Chip>{t('已停止')}</Chip>
	return null
}

function PhaseCard({ position }: { position?: number }) {
	const { snapshot } = useWorkProduction()
	const { workId, phase, chapters, status, visual: workbench } = snapshot
	const published = chapters.filter(
		(chapter) => chapter.status === 'published',
	).length
	const running = status === 'producing'
	// 视觉设定工作台（task 06）：confirm_visual 相位已死——章节行只在
	// firstChapterReady 成立时提交并当场恢复，confirm-visual 相位永不可观测。
	// 工作台入口改由快照事实驱动：工作台存在且第一章放行门还没开
	// （画风或第一章主要角色仍是草稿）时，制作被视觉设定挡着，
	// 概览必须给出进工作台的链接——与相位无关。
	const visualPending = workbench !== null && !workbench.gates.firstChapterReady
	if (visualPending || phase === 'confirm-first') {
		const visual = visualPending
		const Icon = visual ? Palette : Play
		return (
			<Card className={local.phase}>
				<span className={local.phaseIcon} data-tone="attention">
					<Icon aria-hidden="true" size={22} strokeWidth={1.8} />
				</span>
				<div>
					<p
						className={`label-caps label-caps-zh ${local.phaseLabel}`}
						data-tone="attention"
					>
						{visual ? t('视觉设定 · 待完成') : t('待确认 · 第一章')}
					</p>
					<p className={local.phaseText}>
						{visual
							? t('第一卷角色和画风的候选已就绪，等待定稿。')
							: t('第一章已发布，可以先试玩，再继续制作。')}
					</p>
				</div>
				<ButtonLink
					variant="primary"
					to={workRoute(visual ? 'visual' : 'confirmFirst', workId)}
				>
					{visual ? t('视觉设定') : t('确认第一章')}
				</ButtonLink>
			</Card>
		)
	}
	if (phase === 'done') {
		return (
			<Card className={local.phase}>
				<span className={local.phaseIcon} data-tone="success">
					<CircleCheck aria-hidden="true" size={22} strokeWidth={1.8} />
				</span>
				<div>
					<p className={local.phaseText}>{t('全部章节已发布')}</p>
				</div>
			</Card>
		)
	}
	if (phase === 'preview') {
		// 相位 preview + 尚未开工：不再渲染整行相位卡，主操作是 hero 内的
		// 「去制作」按钮；开始过（published > 0 或队列有位置）时仍保留卡片
		// ——等待下一章/准备中的状态需要这一行实话。
		const notStarted = published === 0 && status !== 'producing'
		if (notStarted) return null
		return (
			<Card className={local.phase}>
				<span className={local.phaseIcon}>
					<BookOpen aria-hidden="true" size={22} strokeWidth={1.8} />
				</span>
				<div>
					<p className={`label-caps label-caps-zh ${local.phaseLabel}`}>
						{t('当前阶段 · 未开始')}
					</p>
					<p className={local.phaseText}>
						{snapshot.preparation?.status === 'running'
							? t('制作中 · 准备中')
							: snapshot.preparation?.status === 'stopped'
								? t('准备已停止，需要继续')
								: snapshot.preparation?.status === 'failed'
									? t('准备未完成，需要继续')
									: snapshot.preparation?.status === 'blocked'
										? t('准备被卡住，需要处理')
										: snapshot.preparation?.status === 'done'
											? t('准备已完成')
											: t('尚未开始制作')}
					</p>
					{/* 尚未开始制作时章节都在 waiting：0% 空条是不说任何事的孤儿元素，只在
					    已有发布进度时才渲染进度条。 */}
					{chapters.length > 0 && published > 0 && (
						<div className={local.phaseProgress}>
							<ProgressBar value={published / chapters.length} height={6} />
						</div>
					)}
				</div>
				<QueueChip
					position={position}
					running={running}
					stopped={status === 'stopped'}
				/>
				<ButtonLink
					variant="secondary"
					icon={Clapperboard}
					to={workRoute('production', workId)}
				>
					{t('打开制作面板')}
				</ButtonLink>
			</Card>
		)
	}
	if (phase === 'producing') {
		const current = chapters.find((chapter) => chapter.status === 'producing')
		const attention = chapters.filter((chapter) => chapter.issue).length
		return (
			<Card className={local.phase}>
				<span className={local.phaseIcon}>
					<Clapperboard aria-hidden="true" size={22} strokeWidth={1.8} />
				</span>
				<div>
					<p className={`label-caps label-caps-zh ${local.phaseLabel}`}>
						{running
							? t('制作中 · 正在制作')
							: status === 'stopped'
								? t('制作中 · 已停止')
								: position !== undefined && position > 0
									? t('制作中 · 排在第 {{value}} 位', { value: position })
									: t('制作中')}
					</p>
					<p className={local.phaseText}>
						{current
							? chapterTitle(snapshot, current.chapterId)
							: t('等待下一个章节')}
						{current?.status === 'producing' && (
							<span className={local.phaseStep}>
								{t('（{{value}}）', {
									value: t(stepLabel[current.step]),
								})}
							</span>
						)}
					</p>
					{chapters.length > 0 && (
						<div className={local.phaseProgress}>
							<ProgressBar
								value={published / chapters.length}
								height={6}
								active={running}
							/>
						</div>
					)}
					{attention > 0 && (
						<p className={local.phaseAttention}>
							{t('{{count}} 章需要处理', { count: attention })}
						</p>
					)}
				</div>
				<ButtonLink
					variant="secondary"
					icon={Clapperboard}
					to={workRoute('production', workId)}
				>
					{t('打开制作面板')}
				</ButtonLink>
			</Card>
		)
	}
	return null
}

function HeroCard({
	notStarted,
	menu,
}: {
	/** 尚未开工（preview + published 0）：hero 里放主操作「去制作」。 */
	notStarted: boolean
	/** 页头 ⋯ 菜单（导出/作品设置）渲染为 hero 右上角 32px 图标钮。 */
	menu?: ReactNode
}) {
	const { snapshot, project, mainVisual } = useWorkProduction()
	const { workId, summary, chapters } = snapshot
	const [expanded, setExpanded] = useState(false)
	const [reading, setReading] = useState<{ chapter: number; value: number }>()
	const published = chapters.filter(
		(chapter) => chapter.status === 'published',
	).length
	const title = snapshot.title ?? t('作品概览')
	// 作品名与系列名重复（单卷作品常以系列为名）：eyebrow 只留卷标，
	// 不重复同一行字。
	const dedupeSeries =
		snapshot.title !== undefined && snapshot.title === project?.seriesTitle

	useEffect(() => {
		let active = true
		const api = window.novelive.host.progress
		if (!api) return
		// 阅读进度读取失败不做本地兜底：进度条只是附加信息；
		// 错误沿浮空 promise 传播，由 shell 的 unhandledrejection 边界可见呈现。
		void api.load(workId).then((progress) => {
			if (!active || !progress?.mainline) return
			const index = chapters.findIndex(
				(chapter) => chapter.chapterId === progress.mainline?.chapterId,
			)
			if (index === -1 || !chapters.length) return
			setReading({
				chapter: index + 1,
				value: (index + 1) / chapters.length,
			})
		})
		return () => {
			active = false
		}
	}, [workId, chapters])

	return (
		<Card className={local.hero}>
			<span
				className={`cover-tilt ${local.cover}`}
				data-testid="work-hero-cover"
			>
				<WorkCover
					seed={workId}
					mainVisual={mainVisual}
					title={snapshot.title}
					surface="hero"
					testId="work-hero-cover-image"
				/>
			</span>
			<div className={local.heroText}>
				{project && (
					<p className={`label-caps label-caps-zh ${local.heroEyebrow}`}>
						{dedupeSeries
							? formatVolumeLabel({
									index: project.volumeIndex,
									title: project.volumeTitle,
								})
							: t('{{series}} · {{volume}}', {
									series: project.seriesTitle,
									volume: formatVolumeLabel({
										index: project.volumeIndex,
										title: project.volumeTitle,
									}),
								})}
					</p>
				)}
				<h2 className={local.heroTitle}>{title}</h2>
				<span className={local.muted}>
					<CircleCheck aria-hidden="true" size={13} />{' '}
					{t('已发布 {{published}} / {{length}} 章', {
						published,
						length: chapters.length,
					})}
				</span>
				{notStarted && (
					<ButtonLink
						variant="primary"
						icon={Clapperboard}
						to={workRoute('production', workId)}
					>
						{t('去制作')}
					</ButtonLink>
				)}
				{summary && (
					<p className={local.synopsis} data-expanded={expanded}>
						{summary}
					</p>
				)}
				{summary && (
					<Button
						variant="ghost"
						size="sm"
						aria-expanded={expanded}
						onClick={() => setExpanded(!expanded)}
					>
						{expanded ? t('收起') : t('展开简介')}
						<span className="nl-chevron" data-open={expanded}>
							<ChevronDown size={15} strokeWidth={1.8} aria-hidden="true" />
						</span>
					</Button>
				)}
				{reading && (
					<div className={local.reading}>
						<p className="label-caps label-caps-zh">
							{t('读到第 {{value}} 章', { value: reading.chapter })}
						</p>
						<ProgressBar value={reading.value} height={5} />
					</div>
				)}
			</div>
			{menu ? <span className={local.heroMenu}>{menu}</span> : null}
		</Card>
	)
}

function ChapterRow({
	chapter,
	index,
}: {
	chapter: CommandOutput<'production.get'>['chapters'][number]
	index: number
}) {
	const { snapshot } = useWorkProduction()
	const title = chapterTitle(snapshot, chapter.chapterId)
	const playable = chapter.status === 'published'
	const body = (
		<>
			<span className={local.index}>{formatChapterNumeral(index)}</span>
			<span className={local.name}>{title}</span>
			{chapter.status === 'producing' && (
				<span className={local.step}>{t(stepLabel[chapter.step])}</span>
			)}
			<span className={local.spacer} />
			{chapter.issue ? (
				<Tooltip text={formatErrorText(humanizeError(chapter.issue))}>
					<span className={local.issueWrap}>
						<ChapterStatusMark status={chapter.status} attention />
					</span>
				</Tooltip>
			) : chapter.status === 'published' ? (
				<span className={`label-caps label-caps-zh ${local.playableMark}`}>
					<CircleCheck size={13} strokeWidth={1.8} aria-hidden="true" />
					{t('可游玩')}
				</span>
			) : null}
			<span className={`row-actions ${local.rowActions}`}>
				{playable && (
					<span className={local.playAffordance} aria-hidden="true">
						<Play size={13} strokeWidth={1.8} />
						{t('游玩')}
					</span>
				)}
			</span>
		</>
	)
	return (
		<li aria-label={title}>
			{playable ? (
				<Link
					className={`hover-row ${local.chapterRow}`}
					data-playable="true"
					to={`${workRoute('play', snapshot.workId)}?chapter=${encodeURIComponent(chapter.chapterId)}`}
				>
					{body}
				</Link>
			) : (
				<div className={`hover-row ${local.chapterRow}`}>{body}</div>
			)}
		</li>
	)
}

export function WorkPage() {
	const { snapshot, project, reviewPending } = useWorkProduction()
	const { workId, chapters, exportTarget, phase, status } = snapshot
	const share = window.novelive.host.share
	const pickDestination = window.novelive.pickPackageDestination
	const queue = useProductionQueue()
	const [page, setPage] = useState(1)
	const pages = Math.max(1, Math.ceil(chapters.length / pageSize))
	const current = Math.min(page, pages)
	const firstPublished = chapters.find(
		(chapter) => chapter.status === 'published',
	)
	const title = snapshot.title ?? t('作品概览')
	const visible = chapters.slice((current - 1) * pageSize, current * pageSize)
	const [exporting, setExporting] = useState(false)
	const [settingsOpen, setSettingsOpen] = useState(false)
	const canExport = Boolean(share && pickDestination && exportTarget)
	const publishedCount = chapters.filter(
		(chapter) => chapter.status === 'published',
	).length
	// 尚未开工：相位 preview 且一章未发（与 PhaseCard 的 notStarted 同一判定）。
	const notStarted =
		phase === 'preview' && publishedCount === 0 && status !== 'producing'
	const heroMenu = (
		<Dropdown
			label={t('更多')}
			className={local.heroMenuButton}
			trigger={<Ellipsis aria-hidden="true" size={16} strokeWidth={1.8} />}
			items={[
				...(canExport
					? [
							{
								label: t('导出作品包'),
								icon: Package,
								onSelect: () => setExporting(true),
							},
						]
					: []),
				{
					label: t('作品设置'),
					icon: Settings2,
					onSelect: () => setSettingsOpen(true),
				},
			]}
		/>
	)
	return (
		<Page
			eyebrow={
				project
					? t('{{series}} · {{volume}}', {
							series: project.seriesTitle,
							volume: formatVolumeLabel({ index: project.volumeIndex }),
						})
					: title
			}
			title={t('概览')}
			actions={
				<div className={local.actions}>
					{exporting && share && pickDestination && exportTarget && (
						<ExportPackage
							api={share}
							pickDestination={pickDestination}
							workId={workId}
							workTitle={snapshot.title}
							volumeTitle={project?.volumeTitle}
							seriesTitle={project?.seriesTitle}
							onClose={() => setExporting(false)}
							{...exportTarget}
						/>
					)}
					{firstPublished && (
						<ButtonLink
							variant="primary"
							icon={Play}
							to={workRoute('play', workId)}
						>
							{t('开始游玩')}
						</ButtonLink>
					)}
				</div>
			}
		>
			<div className={local.flow}>
				<HeroCard notStarted={notStarted} menu={heroMenu} />
				{reviewPending && (
					<Banner
						kind="warning"
						action={
							<ButtonLink
								variant="ghost"
								size="sm"
								to={`${productionRoutes.import}?resume=${encodeURIComponent(project?.directory ?? '')}`}
							>
								{t('回到导入核对')}
							</ButtonLink>
						}
					>
						{t('导入尚未核对：章节划分还是导入时的默认结果。')}
					</Banner>
				)}
				<PreparationPanel compact />
				<PhaseCard position={queuePosition(queue, workId)} />
				<div className={local.sectionLabel} id="work-chapters">
					<SectionLabel>
						{t('目录 · {{length}} 章', { length: chapters.length })}
					</SectionLabel>
				</div>
				<Card aria-labelledby="work-chapters">
					{chapters.length ? (
						<ol className={local.rows}>
							{visible.map((chapter, offset) => (
								<ChapterRow
									key={chapter.chapterId}
									chapter={chapter}
									index={(current - 1) * pageSize + offset}
								/>
							))}
						</ol>
					) : (
						<EmptyState
							icon={NotebookPen}
							text={t('暂无章节')}
							title={t('还没有章节')}
						/>
					)}
				</Card>
				{pages > 1 && (
					<nav className={local.pagination} aria-label={t('章节分页')}>
						<Pagination page={current} total={pages} onChange={setPage} />
					</nav>
				)}
			</div>
			<WorkSettingsDrawer
				open={settingsOpen}
				onClose={() => setSettingsOpen(false)}
			/>
		</Page>
	)
}
