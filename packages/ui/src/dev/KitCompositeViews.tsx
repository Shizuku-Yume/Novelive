import {
	Bell,
	CheckCircle2,
	EyeOff,
	MessageSquare,
	Scissors,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
	ActionCard,
	Banner,
	Button,
	CandidateCompare,
	type CandidateCompareItem,
	ChapterNav,
	type ChapterNavVolume,
	type ChatAttachment,
	type ChatMessageItem,
	ChatPanel,
	Citation,
	Composer,
	ConfirmBar,
	type ContextChipItem,
	type CrewRoleId,
	DataTable,
	type DataTableColumn,
	DecisionCard,
	Dialog,
	Drawer,
	IconButton,
	ImpactList,
	type ImpactListItem,
	KpiGrid,
	KvRow,
	LoadingState,
	MessageList,
	NeedGrid,
	NoticeGroup,
	NoticeRow,
	Pane,
	Popover,
	ReadingColumn,
	SectionLabel,
	SegmentedTabs,
	SelectionToolbar,
	SeriesChart,
	Skeleton,
	SortableDragHandle,
	SortableList,
	StandardPage,
	useToast,
	VolumeList,
	WorkbenchPage,
	WorkCover,
} from '../kit'
import artError from './gallery-art-error.svg'
import artExpression from './gallery-art-expression.svg'
import artLocation from './gallery-art-location.svg'
import artPortrait from './gallery-art-portrait.svg'
import artScene from './gallery-art-scene.svg'
import {
	CHAPTER_SPECS,
	CHART_DAYS,
	CHART_SERIES_SPECS,
	COMPARE_SPECS,
	COMPOSITE_COPY,
	type GalleryLang,
	IMPACT_SPECS,
	KPI_SPECS,
	NEED_SPECS,
	NOTICE_GROUPS_SPEC,
	SORTABLE_SPECS,
	TABLE_ROW_SPECS,
	VOLUME_SPECS,
} from './KitCompositeViews.copy'
import styles from './KitCompositeViews.module.css'

/**
 * kit/data、kit/feedback、kit/compare、kit/chat 整页组合演示视图：
 * 挂在 /__dev/kit?view=data|usage|compare|chat 下，覆盖工作台目录、500 章虚拟滚动、
 * 铃铛通知 Popover、Dialog/Drawer/Toast、用量图/表/确认条、候选比较与影响清单、
 * 以及悬浮不挤压内容的制片人会话面板。
 */

interface ViewProps {
	lang: GalleryLang
}

const PRODUCER_ROLE: CrewRoleId = 'producer'

function formatCompactCount(value: number): string {
	if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`
	if (value >= 1_000) return `${(value / 1_000).toFixed(0)}K`
	return String(value)
}

/* ---------- 1. DataWorkspaceView (?view=data) ---------- */

export function DataWorkspaceView({ lang }: ViewProps) {
	const copy = COMPOSITE_COPY[lang].data
	const toast = useToast()

	const [subTab, setSubTab] = useState<'directory' | 'narrow280' | 'scale500'>(
		'directory',
	)
	const [popoverOpen, setPopoverOpen] = useState(false)
	const [unreadIds, setUnreadIds] = useState<Set<string>>(
		() => new Set(['n1', 'n2', 'n3']),
	)
	const [dialogOpen, setDialogOpen] = useState(false)
	const [drawerOpen, setDrawerOpen] = useState(false)

	const bellRef = useRef<HTMLButtonElement>(null)
	const floatingTriggerRef = useRef<HTMLButtonElement>(null)

	const [activeVolumeId, setActiveVolumeId] = useState('vol-1')
	const [activeWorkId, setActiveWorkId] = useState('w-main')
	const [activeNeedId, setActiveNeedId] = useState<string | null>(null)

	const [activeChapterId, setActiveChapterId] = useState('ch-1')
	const [activeSceneId, setActiveSceneId] = useState('sc-1-2')
	const [selectMode, setSelectMode] = useState(false)
	const [selectedChapterIds, setSelectedChapterIds] = useState<Set<string>>(
		() => new Set(),
	)
	const [excludedChapterIds, setExcludedChapterIds] = useState<Set<string>>(
		() => new Set(['ch-3']),
	)
	const [floatingOpen, setFloatingOpen] = useState(false)
	const [floatingPos, setFloatingPos] = useState({ x: 480, y: 260 })

	const [sceneOrder, setSceneOrder] = useState<string[]>([
		'sort-1',
		'sort-2',
		'sort-3',
		'sort-4',
	])
	const [citationCount, setCitationCount] = useState(0)
	const [active500Id, setActive500Id] = useState('s-ch-1')

	const volumeItems = useMemo(
		() =>
			VOLUME_SPECS.map((spec, idx) => ({
				volumeId: spec.volumeId,
				title: copy.volumeTitles[idx],
				publishedCount: spec.publishedCount,
				totalCount: spec.totalCount,
				pendingCount: spec.pendingCount,
				works: spec.workIds.map((workId, wIdx) => ({
					workId,
					title: copy.volumeWorks[idx][wIdx],
				})),
			})),
		[copy.volumeTitles, copy.volumeWorks],
	)

	const needItems = useMemo(
		() =>
			NEED_SPECS.map((spec, idx) => ({
				id: spec.id,
				role: spec.role,
				urgent: spec.urgent,
				title: copy.needs[idx][0],
				detail: copy.needs[idx][1],
			})),
		[copy.needs],
	)

	const directoryVolumes: ChapterNavVolume[] = useMemo(
		() =>
			VOLUME_SPECS.map((spec, vIdx) => ({
				volumeId: spec.volumeId,
				title: copy.volumeTitles[vIdx],
				meta: copy.volMetas[vIdx],
				chapters: CHAPTER_SPECS.map((chSpec, idx) => ({ chSpec, idx }))
					.filter(({ chSpec }) => chSpec.volIndex === vIdx)
					.map(({ chSpec, idx }) => {
						const [title, status, , scenes] = copy.chapters[idx]
						const isExcluded = excludedChapterIds.has(chSpec.chapterId)
						return {
							chapterId: chSpec.chapterId,
							numberLabel: chSpec.numberLabel,
							title,
							excluded: isExcluded,
							status: isExcluded ? copy.excludedStatus : status,
							statusTone: isExcluded ? 'neutral' : chSpec.statusTone,
							scenes: chSpec.sceneIds.map((sceneId, sIdx) => ({
								sceneId,
								title: scenes[sIdx][0],
								meta: scenes[sIdx][1],
							})),
						}
					}),
			})),
		[
			copy.chapters,
			copy.excludedStatus,
			copy.volMetas,
			copy.volumeTitles,
			excludedChapterIds,
		],
	)

	const volumes500: ChapterNavVolume[] = useMemo(() => {
		const result: ChapterNavVolume[] = []
		let seq = 1
		for (let v = 1; v <= 5; v++) {
			const chapters = []
			for (let c = 0; c < 100; c++) {
				const num = seq++
				chapters.push({
					chapterId: `s-ch-${num}`,
					numberLabel: String(num).padStart(3, '0'),
					title: copy.scaleChapterTitle(num),
					status:
						num <= 160 ? copy.scaleStatusPublished : copy.scaleStatusDraft,
					statusTone: (num <= 160 ? 'success' : 'neutral') as
						| 'success'
						| 'neutral',
				})
			}
			result.push({
				volumeId: `s-vol-${v}`,
				title: copy.scaleVolumeTitle(v),
				meta: copy.scaleVolumeMeta,
				chapters,
			})
		}
		return result
	}, [copy])

	const sortableItems = useMemo(() => {
		const byId = new Map<
			string,
			{ id: string; code: string; title: string; meta: string }
		>(
			SORTABLE_SPECS.map((spec, idx) => [
				spec.id,
				{
					id: spec.id,
					code: spec.code,
					title: copy.sortableScenes[idx][0],
					meta: copy.sortableScenes[idx][1],
				},
			]),
		)
		return sceneOrder
			.map((id) => byId.get(id))
			.filter((item): item is NonNullable<typeof item> => item != null)
	}, [copy.sortableScenes, sceneOrder])

	const handleToggleSelectChapter = (chapterId: string, selected: boolean) => {
		setSelectedChapterIds((prev) => {
			const next = new Set(prev)
			if (selected) next.add(chapterId)
			else next.delete(chapterId)
			return next
		})
	}

	const handleToggleSelectVolume = (volumeId: string, selected: boolean) => {
		const target = directoryVolumes.find((v) => v.volumeId === volumeId)
		if (!target) return
		setSelectedChapterIds((prev) => {
			const next = new Set(prev)
			for (const ch of target.chapters) {
				if (selected) next.add(ch.chapterId)
				else next.delete(ch.chapterId)
			}
			return next
		})
	}

	const toggleFloatingToolbar = () => {
		if (!floatingOpen) {
			const rect = floatingTriggerRef.current?.getBoundingClientRect()
			if (rect) {
				setFloatingPos({
					x: Math.round(rect.left + rect.width / 2),
					y: Math.round(rect.top),
				})
			}
		}
		setFloatingOpen((prev) => !prev)
	}

	const toggleExcludeChapter = (chapterId: string) => {
		setExcludedChapterIds((prev) => {
			const next = new Set(prev)
			if (next.has(chapterId)) next.delete(chapterId)
			else next.add(chapterId)
			return next
		})
	}

	const markNoticeRead = (id: string) => {
		setUnreadIds((prev) => {
			if (!prev.has(id)) return prev
			const next = new Set(prev)
			next.delete(id)
			return next
		})
	}
	const selectedNeed = needItems.find((n) => n.id === activeNeedId)

	return (
		<WorkbenchPage
			title={copy.pageTitle}
			context={copy.pageContext}
			bottomGap={false}
			testId="kit-data-page"
			tabs={
				<SegmentedTabs
					items={[
						{
							value: 'directory' as const,
							label: copy.tabDirectory,
							testId: 'kit-data-tab-directory',
						},
						{
							value: 'narrow280' as const,
							label: copy.tabNarrow280,
							testId: 'kit-data-tab-narrow280',
						},
						{
							value: 'scale500' as const,
							label: copy.tabScale500,
							testId: 'kit-data-tab-scale500',
						},
					]}
					value={subTab}
					onChange={setSubTab}
					ariaLabel={copy.pageTitle}
					size="sm"
				/>
			}
			actions={
				<>
					<IconButton
						ref={bellRef}
						icon={Bell}
						label={copy.bellLabel}
						size="header"
						data-testid="kit-popover-trigger"
						onClick={() => setPopoverOpen((v) => !v)}
					/>
					<Button
						variant="secondary"
						size="sm"
						data-testid="kit-dialog-trigger"
						onClick={() => setDialogOpen(true)}
					>
						{copy.openDialog}
					</Button>
					<Button
						variant="secondary"
						size="sm"
						data-testid="kit-drawer-trigger"
						onClick={() => setDrawerOpen(true)}
					>
						{copy.openDrawer}
					</Button>
					<Button
						variant="secondary"
						size="sm"
						data-testid="kit-toast-trigger"
						onClick={() => toast(copy.toastMessage, CheckCircle2)}
					>
						{copy.showToast}
					</Button>
				</>
			}
		>
			{subTab === 'directory' ? (
				<>
					<Pane
						width={240}
						padding="compact"
						testId="kit-data-left"
						viewportTestId="kit-data-left-vp"
					>
						<div className={styles.paneStack}>
							<h2 className={styles.colHeading}>{copy.volumesHeading}</h2>
							<VolumeList
								testId="kit-volume-list"
								items={volumeItems}
								activeVolumeId={activeVolumeId}
								activeWorkId={activeWorkId}
								onSelectVolume={setActiveVolumeId}
								onSelectWork={(workId, volumeId) => {
									setActiveVolumeId(volumeId)
									setActiveWorkId(workId)
								}}
							/>
						</div>
					</Pane>

					<Pane
						width="main"
						testId="kit-data-main"
						viewportTestId="kit-data-main-vp"
					>
						<ReadingColumn width="board">
							<div className={styles.stack}>
								<section className={styles.sec}>
									<NeedGrid
										testId="kit-need-grid"
										heading={copy.needHeading}
										items={needItems}
										onSelect={setActiveNeedId}
									/>
									{selectedNeed ? (
										<p className={styles.note} data-testid="kit-need-state">
											{copy.needSelected(selectedNeed.title)}
										</p>
									) : null}
								</section>

								<section className={styles.sec}>
									<div className={styles.secHead}>
										<h2 className={styles.colHeading}>
											{copy.chapterNavHeading}
										</h2>
										<div className={styles.inlineRow}>
											<Button
												variant="secondary"
												size="sm"
												data-testid="kit-chapter-select-toggle"
												onClick={() => {
													setSelectMode((v) => {
														if (v) setSelectedChapterIds(new Set())
														return !v
													})
												}}
											>
												{selectMode
													? copy.doneSelectMode
													: copy.toggleSelectMode}
											</Button>
											<Button
												ref={floatingTriggerRef}
												variant="secondary"
												size="sm"
												data-testid="kit-selection-floating-trigger"
												onClick={toggleFloatingToolbar}
											>
												{copy.toggleFloating}
											</Button>
										</div>
									</div>
									<SelectionToolbar
										open={selectedChapterIds.size > 0}
										mode="batch"
										count={selectedChapterIds.size}
										onClear={() => setSelectedChapterIds(new Set())}
										testId="kit-selection-batch"
									>
										<Button
											variant="primary"
											size="sm"
											onClick={() => {
												toast(copy.toastMessage, CheckCircle2)
												setSelectedChapterIds(new Set())
											}}
										>
											{copy.batchQueue}
										</Button>
										<Button
											variant="secondary"
											size="sm"
											onClick={() => {
												setExcludedChapterIds(
													(prev) => new Set([...prev, ...selectedChapterIds]),
												)
												setSelectedChapterIds(new Set())
											}}
										>
											{copy.batchExclude}
										</Button>
									</SelectionToolbar>

									<ChapterNav
										testId="kit-chapter-nav"
										volumes={directoryVolumes}
										activeChapterId={activeChapterId}
										activeSceneId={activeSceneId}
										onSelectChapter={(chapterId) =>
											setActiveChapterId(chapterId)
										}
										onSelectScene={(chapterId, sceneId) => {
											setActiveChapterId(chapterId)
											setActiveSceneId(sceneId)
										}}
										selectable={selectMode}
										selectedChapterIds={selectedChapterIds}
										onToggleSelectChapter={handleToggleSelectChapter}
										onToggleSelectVolume={handleToggleSelectVolume}
										renderActions={(ch) => (
											<>
												<IconButton
													icon={Scissors}
													size="sm"
													label={copy.splitChapter}
													onClick={(e) => {
														e.stopPropagation()
														toast(copy.toastMessage)
													}}
												/>
												<IconButton
													icon={EyeOff}
													size="sm"
													label={copy.toggleExclude}
													onClick={(e) => {
														e.stopPropagation()
														toggleExcludeChapter(ch.chapterId)
													}}
												/>
											</>
										)}
									/>
								</section>

								<section className={styles.sec}>
									<div className={styles.secHead}>
										<h2 className={styles.colHeading}>
											{copy.sortableHeading}
										</h2>
										<span
											className={styles.orderReadout}
											data-testid="kit-sortable-order"
										>
											{sortableItems.map((item) => item.code).join(' → ')}
										</span>
									</div>
									<p className={styles.note}>{copy.sortableHint}</p>
									<SortableList
										testId="kit-sortable-list"
										items={sortableItems}
										getId={(item) => item.id}
										onReorder={(next) =>
											setSceneOrder(next.map((item) => item.id))
										}
										ariaLabel={copy.sortableHeading}
										renderItem={(item, ctx) => (
											<div className={styles.sortRow}>
												<SortableDragHandle
													{...ctx.handleProps}
													label={copy.sortableHandle}
												/>
												<span className={styles.sortCode}>{item.code}</span>
												<span className={styles.sortTitle}>{item.title}</span>
												<span className={styles.sortMeta}>{item.meta}</span>
											</div>
										)}
									/>
								</section>

								<section className={styles.sec}>
									<h2 className={styles.colHeading}>{copy.citationHeading}</h2>
									<Citation
										testId="kit-citation"
										label={copy.citationLabel}
										excerpt={copy.citationExcerpt}
										onClick={() => setCitationCount((n) => n + 1)}
									/>
									<p className={styles.note} data-testid="kit-citation-state">
										{citationCount > 0
											? copy.citationJumped(citationCount)
											: copy.citationIdle}
									</p>
								</section>
							</div>
						</ReadingColumn>
					</Pane>
				</>
			) : subTab === 'narrow280' ? (
				<>
					<Pane
						width={280}
						padding="compact"
						testId="kit-data-nav-280"
						viewportTestId="kit-data-nav-280-vp"
					>
						<div className={styles.paneStack}>
							<h2 className={styles.colHeading}>{copy.chapterNavHeading}</h2>
							<ChapterNav
								testId="kit-chapternav-280"
								volumes={directoryVolumes}
								activeChapterId={activeChapterId}
								activeSceneId={activeSceneId}
								onSelectChapter={(chapterId) => setActiveChapterId(chapterId)}
								onSelectScene={(chapterId, sceneId) => {
									setActiveChapterId(chapterId)
									setActiveSceneId(sceneId)
								}}
							/>
						</div>
					</Pane>
					<Pane
						width="main"
						testId="kit-data-nav-280-main"
						viewportTestId="kit-data-nav-280-main-vp"
					>
						<ReadingColumn width={820}>
							<div className={styles.scriptBody}>
								<h2 className={styles.colHeading}>
									{copy.scriptPreviewHeading}
								</h2>
								{copy.scriptPreviewLines.map((line) => (
									<p key={line} className={styles.scriptLine}>
										{line}
									</p>
								))}
							</div>
						</ReadingColumn>
					</Pane>
				</>
			) : (
				<Pane
					width="main"
					scroll={false}
					padding="compact"
					testId="kit-data-scale-pane"
				>
					<div className={styles.scaleShell}>
						<div className={styles.scaleHeader}>
							<h2 className={styles.colHeading}>{copy.scaleSummary}</h2>
						</div>
						<div className={styles.scaleBody}>
							<ChapterNav
								volumes={volumes500}
								activeChapterId={active500Id}
								onSelectChapter={(id) => setActive500Id(id)}
								height="fill"
								virtualize
								testId="kit-chapternav-500"
							/>
						</div>
					</div>
				</Pane>
			)}

			<SelectionToolbar
				open={floatingOpen}
				mode="floating"
				x={floatingPos.x}
				y={floatingPos.y}
				testId="kit-selection-floating"
			>
				<Button
					variant="ghost"
					size="sm"
					onClick={() => {
						toast(copy.toastMessage)
						setFloatingOpen(false)
					}}
				>
					{copy.floatingPolish}
				</Button>
				<Button
					variant="ghost"
					size="sm"
					onClick={() => setFloatingOpen(false)}
				>
					{copy.floatingAnnotate}
				</Button>
				<Button
					variant="ghost"
					size="sm"
					onClick={() => setFloatingOpen(false)}
				>
					{copy.floatingClose}
				</Button>
			</SelectionToolbar>

			<Popover
				open={popoverOpen}
				onClose={() => setPopoverOpen(false)}
				anchorRef={bellRef}
				size="notifications"
				placement="bottom-end"
				title={copy.popoverTitle}
				closeLabel={copy.popoverClose}
				footerAlign="center"
				testId="kit-popover-notifications"
				footer={
					<Button
						variant="ghost"
						size="sm"
						data-testid="kit-popover-mark-read"
						onClick={() => setUnreadIds(new Set())}
					>
						{copy.markAllRead}
					</Button>
				}
			>
				{NOTICE_GROUPS_SPEC.map((group, gIdx) => {
					const workTitle = copy.noticeWorks[gIdx]
					const pendingCount = group.pending.filter((item) =>
						unreadIds.has(item.id),
					).length
					return (
						<NoticeGroup
							key={group.workKey}
							testId={`kit-notice-group-${group.workKey}`}
							cover={
								<WorkCover
									seed={group.workKey}
									coverUrl={gIdx === 0 ? artPortrait : artScene}
									title={workTitle}
									size="notice"
								/>
							}
							title={workTitle}
							pendingLabel={
								pendingCount > 0 ? copy.pendingCount(pendingCount) : undefined
							}
							resolvedLabel={copy.resolvedLabel(group.resolved.length)}
							resolvedChildren={group.resolved.map((item) => {
								const [title, time] = copy.noticeItems[item.id] ?? ['', '']
								return (
									<NoticeRow
										key={item.id}
										testId={`kit-notice-row-${item.id}`}
										role={item.role}
										title={title}
										time={time}
										resolved
									/>
								)
							})}
						>
							{group.pending.map((item) => {
								const [title, time] = copy.noticeItems[item.id] ?? ['', '']
								return (
									<NoticeRow
										key={item.id}
										testId={`kit-notice-row-${item.id}`}
										role={item.role}
										title={title}
										time={time}
										unread={unreadIds.has(item.id)}
										onClick={() => markNoticeRead(item.id)}
									/>
								)
							})}
						</NoticeGroup>
					)
				})}
			</Popover>

			<Dialog
				open={dialogOpen}
				onClose={() => setDialogOpen(false)}
				title={copy.dialogTitle}
				testId="kit-dialog"
				footer={
					<>
						<Button variant="ghost" onClick={() => setDialogOpen(false)}>
							{copy.dialogCancel}
						</Button>
						<Button
							variant="primary"
							onClick={() => {
								setDialogOpen(false)
								toast(copy.dialogConfirmed, CheckCircle2)
							}}
						>
							{copy.dialogConfirm}
						</Button>
					</>
				}
			>
				<div className={styles.dialogBody}>
					<p className={styles.dialogParagraph}>{copy.dialogBody}</p>
					<p className={styles.note}>{copy.dialogHint}</p>
				</div>
			</Dialog>

			<Drawer
				open={drawerOpen}
				onClose={() => setDrawerOpen(false)}
				title={copy.drawerTitle}
				subtitle={copy.drawerSubtitle}
				testId="kit-drawer"
				closeTestId="kit-drawer-close"
				footer={
					<Button variant="secondary" onClick={() => setDrawerOpen(false)}>
						{copy.drawerClose}
					</Button>
				}
			>
				<div className={styles.stack}>
					<div className={styles.sec}>
						{copy.drawerKvs.map(([label, value]) => (
							<KvRow key={label} label={label}>
								{value}
							</KvRow>
						))}
					</div>
					<p className={styles.note}>{copy.drawerNote}</p>
				</div>
			</Drawer>
		</WorkbenchPage>
	)
}

/* ---------- 2. UsageFeedbackView (?view=usage) ---------- */

type UsageRow = {
	id: string
	stage: string
	calls: number
	input: number
	output: number
	cache: number
	images: number
}

export function UsageFeedbackView({ lang }: ViewProps) {
	const copy = COMPOSITE_COPY[lang].usage
	const [chartKind, setChartKind] = useState<'bar' | 'stacked-bar' | 'line'>(
		'bar',
	)
	const [confirmState, setConfirmState] = useState<
		'idle' | 'confirmed' | 'cancelled'
	>('idle')

	const kpiItems = useMemo(
		() =>
			KPI_SPECS.map((spec, idx) => ({
				id: spec.id,
				value: spec.value,
				accentIndex: spec.accentIndex,
				label: copy.kpis[idx][0],
				detail: copy.kpis[idx][1],
			})),
		[copy.kpis],
	)

	const chartSeries = useMemo(
		() =>
			CHART_SERIES_SPECS.map((spec, idx) => ({
				id: spec.id,
				label: copy.seriesLabels[idx],
				values: spec.values,
			})),
		[copy.seriesLabels],
	)

	const rows: readonly UsageRow[] = useMemo(
		() =>
			TABLE_ROW_SPECS.map((spec, idx) => ({
				...spec,
				stage: copy.rowStages[idx],
			})),
		[copy.rowStages],
	)

	const columns: readonly DataTableColumn<UsageRow>[] = useMemo(
		() => [
			{
				id: 'stage',
				header: copy.cols[0],
				sortable: true,
				sortValue: (row) => row.stage,
				render: (row) => row.stage,
			},
			{
				id: 'calls',
				header: copy.cols[1],
				align: 'end',
				numeric: true,
				sortable: true,
				sortValue: (row) => row.calls,
				render: (row) => row.calls.toLocaleString(),
			},
			{
				id: 'input',
				header: copy.cols[2],
				align: 'end',
				numeric: true,
				sortable: true,
				sortValue: (row) => row.input,
				render: (row) => formatCompactCount(row.input),
			},
			{
				id: 'output',
				header: copy.cols[3],
				align: 'end',
				numeric: true,
				sortable: true,
				sortValue: (row) => row.output,
				render: (row) => formatCompactCount(row.output),
			},
			{
				id: 'cache',
				header: copy.cols[4],
				align: 'end',
				numeric: true,
				sortable: true,
				sortValue: (row) => row.cache,
				render: (row) => formatCompactCount(row.cache),
			},
			{
				id: 'images',
				header: copy.cols[5],
				align: 'end',
				numeric: true,
				sortable: true,
				sortValue: (row) => row.images,
				render: (row) => String(row.images),
			},
		],
		[copy.cols],
	)

	return (
		<StandardPage
			title={copy.pageTitle}
			parentLabel={copy.parentLabel}
			testId="kit-usage-page"
			scrollTestId="kit-usage-scroll"
			actions={
				<SegmentedTabs
					items={[
						{
							value: 'bar' as const,
							label: copy.chartBar,
							testId: 'kit-chart-kind-bar',
						},
						{
							value: 'stacked-bar' as const,
							label: copy.chartStacked,
							testId: 'kit-chart-kind-stacked-bar',
						},
						{
							value: 'line' as const,
							label: copy.chartLine,
							testId: 'kit-chart-kind-line',
						},
					]}
					value={chartKind}
					onChange={setChartKind}
					ariaLabel={copy.chartHeading}
					size="sm"
				/>
			}
		>
			<div className={styles.stack}>
				<KpiGrid testId="kit-kpi-grid" items={kpiItems} />

				<section className={styles.sec}>
					<h2 className={styles.colHeading}>{copy.chartHeading}</h2>
					<SeriesChart
						testId="kit-series-chart"
						labels={CHART_DAYS}
						series={chartSeries}
						kind={chartKind}
						ariaLabel={copy.chartHeading}
					/>
				</section>

				<section className={styles.sec}>
					<h2 className={styles.colHeading}>{copy.tableHeading}</h2>
					<DataTable
						testId="kit-data-table"
						columns={columns}
						rows={rows}
						getRowId={(row) => row.id}
						ariaLabel={copy.tableHeading}
					/>
				</section>

				<section className={styles.sec}>
					<h2 className={styles.colHeading}>{copy.feedbackHeading}</h2>
					<Banner kind="warning" testId="kit-banner-warning">
						{copy.bannerWarning}
					</Banner>
					<Banner kind="info" testId="kit-banner-neutral">
						{copy.bannerNeutral}
					</Banner>
					<ConfirmBar
						testId="kit-confirm-bar"
						message={copy.confirmMessage}
						detail={copy.confirmDetail}
						confirmLabel={copy.confirmApply}
						cancelLabel={copy.confirmCancel}
						onConfirm={() => setConfirmState('confirmed')}
						onCancel={() => setConfirmState('cancelled')}
					/>
					<p className={styles.note} data-testid="kit-confirm-state">
						{confirmState === 'confirmed'
							? copy.confirmDone
							: confirmState === 'cancelled'
								? copy.confirmCancelled
								: copy.confirmIdle}
					</p>
					<div className={styles.loadingBox}>
						<SectionLabel>{copy.loadingHeading}</SectionLabel>
						<Skeleton width="title" height="title" />
						<Skeleton />
						<Skeleton width="tail" />
						<LoadingState delay={0} text={copy.loadingText} />
					</div>
				</section>
			</div>
		</StandardPage>
	)
}

/* ---------- 3. CompareView (?view=compare) ---------- */

export function CompareView({ lang }: ViewProps) {
	const copy = COMPOSITE_COPY[lang].compare
	const toast = useToast()

	const [selections, setSelections] = useState<Record<string, string>>({
		'lin-portrait': 'current',
		'harbor-scene': 'cand-1',
		'lin-expr': 'current',
		'pier-redraw': 'current',
	})
	const [retriedPier, setRetriedPier] = useState(false)
	const [dispositions, setDispositions] = useState<Record<string, string>>({
		'imp-1': 'redraw',
		'imp-2': 'keep',
		'imp-3': 'redraw',
	})

	const compareItems: readonly CandidateCompareItem[] = useMemo(() => {
		const [s0, s1, s2, s3] = COMPARE_SPECS
		const [t0, t1, t2, t3] = copy.items
		return [
			{
				id: s0.id,
				label: t0[0],
				meta: t0[1],
				aspect: s0.aspect,
				detailLabel: copy.detailLabel,
				onOpenDetail: () => toast(t0[0]),
				selectedOptionId: selections[s0.id] ?? 'current',
				options: [
					{
						id: 'current',
						label: copy.currentLabel,
						src: artPortrait,
						isCurrent: true,
					},
					{ id: 'cand-1', label: copy.candidateLabel, src: artPortrait },
				],
			},
			{
				id: s1.id,
				label: t1[0],
				meta: t1[1],
				aspect: s1.aspect,
				detailLabel: copy.detailLabel,
				onOpenDetail: () => toast(t1[0]),
				selectedOptionId: selections[s1.id] ?? 'cand-1',
				options: [
					{
						id: 'current',
						label: copy.currentLabel,
						src: artScene,
						isCurrent: true,
					},
					{ id: 'cand-1', label: copy.candidateLabel, src: artLocation },
				],
			},
			{
				id: s2.id,
				label: t2[0],
				meta: t2[1],
				aspect: s2.aspect,
				detailLabel: copy.detailLabel,
				onOpenDetail: () => toast(t2[0]),
				selectedOptionId: selections[s2.id] ?? 'current',
				options: [
					{
						id: 'current',
						label: copy.currentLabel,
						src: artExpression,
						isCurrent: true,
					},
					{ id: 'cand-1', label: copy.candidateLabel, src: artExpression },
				],
			},
			{
				id: s3.id,
				label: t3[0],
				meta: t3[1],
				aspect: s3.aspect,
				status: retriedPier ? 'running' : 'failed',
				statusText: retriedPier ? copy.retryingStatus : copy.failedStatus,
				retryLabel: copy.retryLabel,
				onRetry: () => setRetriedPier(true),
				selectedOptionId: selections[s3.id] ?? 'current',
				options: retriedPier
					? []
					: [
							{
								id: 'current',
								label: copy.currentLabel,
								src: artError,
								isCurrent: true,
							},
						],
			},
		]
	}, [copy, retriedPier, selections, toast])

	const dispositionOptions = useMemo(
		() => [
			{ value: 'redraw', label: copy.dispositions[0] },
			{ value: 'keep', label: copy.dispositions[1] },
			{ value: 'skip', label: copy.dispositions[2] },
		],
		[copy.dispositions],
	)

	const impactItems: readonly ImpactListItem[] = useMemo(
		() =>
			IMPACT_SPECS.map((spec, idx) => {
				const [title, kindLabel, detail, affectedLabel] = copy.impacts[idx]
				return {
					id: spec.id,
					title,
					kindLabel,
					detail,
					affectedLabel,
					tone: spec.tone,
					dispositions: dispositionOptions,
					selectedDisposition: dispositions[spec.id] ?? spec.defaultDisposition,
				}
			}),
		[copy.impacts, dispositionOptions, dispositions],
	)

	const selectedCount = Object.values(selections).filter(
		(v) => v === 'cand-1',
	).length

	return (
		<WorkbenchPage
			title={copy.pageTitle}
			context={copy.pageContext}
			bottomGap={false}
			testId="kit-compare-page"
			actions={
				<Button
					variant="primary"
					size="sm"
					data-testid="kit-compare-apply"
					onClick={() => toast(copy.appliedFeedback(selectedCount))}
				>
					{copy.applySelected}
				</Button>
			}
		>
			<Pane
				width="main"
				tone="sunken"
				testId="kit-compare-main"
				viewportTestId="kit-compare-scroll"
			>
				<div className={styles.stack}>
					<CandidateCompare
						testId="kit-candidate-compare"
						items={compareItems}
						onSelect={(itemId, optionId) =>
							setSelections((prev) => ({ ...prev, [itemId]: optionId }))
						}
					/>

					<section className={styles.sec}>
						<ImpactList
							testId="kit-impact-list"
							heading={copy.impactHeading}
							summary={copy.impactSummary}
							items={impactItems}
							onDispositionChange={(itemId, disposition) =>
								setDispositions((prev) => ({ ...prev, [itemId]: disposition }))
							}
						/>
					</section>
				</div>
			</Pane>
		</WorkbenchPage>
	)
}

/* ---------- 4. ChatDemoView (?view=chat) ---------- */

interface SentMessage {
	id: string
	text: string
	attachments?: readonly ChatAttachment[]
}

export function ChatDemoView({ lang }: ViewProps) {
	const copy = COMPOSITE_COPY[lang].chat

	const [chatOpen, setChatOpen] = useState(true)
	const [chatMax, setChatMax] = useState(false)
	const [composerExpanded, setComposerExpanded] = useState(false)
	const [draft, setDraft] = useState('')
	const [decisionApproved, setDecisionApproved] = useState(false)
	const [failedRetried, setFailedRetried] = useState(false)

	const [contextIds, setContextIds] = useState<string[]>(['ctx-ch', 'ctx-art'])
	const [attachments, setAttachments] = useState<ChatAttachment[]>(() => [
		{ id: 'att-init', name: copy.initialAttachmentName, src: artPortrait },
	])
	const [previewItem, setPreviewItem] = useState<ChatAttachment | null>(null)
	const [sentMessages, setSentMessages] = useState<SentMessage[]>([])

	const objectUrlsRef = useRef<string[]>([])
	const nextIdRef = useRef(1)

	useEffect(() => {
		const urls = objectUrlsRef.current
		return () => {
			for (const url of urls) URL.revokeObjectURL(url)
		}
	}, [])

	const contextItems: readonly ContextChipItem[] = useMemo(
		() =>
			copy.contextItems
				.filter(([id]) => contextIds.includes(id))
				.map(([id, kind, label]) => ({ id, kind, label })),
		[copy.contextItems, contextIds],
	)

	const handleAttachFiles = (files: File[]) => {
		const added: ChatAttachment[] = files.map((file) => {
			const url = URL.createObjectURL(file)
			objectUrlsRef.current.push(url)
			const id = `att-${nextIdRef.current++}`
			return { id, name: file.name || copy.initialAttachmentName, src: url }
		})
		setAttachments((prev) => [...prev, ...added])
	}

	const handleSend = () => {
		const text = draft.trim()
		if (!text && attachments.length === 0 && contextItems.length === 0) return
		const id = `sent-${nextIdRef.current++}`
		setSentMessages((prev) => [
			...prev,
			{
				id,
				text,
				attachments: attachments.length > 0 ? [...attachments] : undefined,
			},
		])
		setDraft('')
		setAttachments([])
	}

	const messages: readonly ChatMessageItem[] = useMemo(() => {
		const base: ChatMessageItem[] = [
			{
				id: 'm-user-1',
				sender: 'user',
				quote: copy.userQuote,
				text: copy.userMessage,
			},
			{
				id: 'm-writer-stream',
				sender: 'assistant',
				role: 'writer',
				authorLabel: copy.writerAuthor,
				originLabel: copy.writerOrigin,
				text: copy.writerStreaming,
				streaming: true,
			},
			{
				id: 'm-decision',
				sender: 'assistant',
				role: 'producer',
				authorLabel: copy.decisionAuthor,
				slot: (
					<DecisionCard
						testId="kit-decision-card"
						title={copy.decisionTitle}
						detail={copy.decisionDetail}
						status={
							decisionApproved ? copy.decisionApproved : copy.decisionPending
						}
						statusTone={decisionApproved ? 'success' : 'warning'}
						receipt={decisionApproved ? copy.decisionReceipt : undefined}
						actions={
							decisionApproved ? undefined : (
								<>
									<Button
										variant="primary"
										size="sm"
										data-testid="kit-decision-approve"
										onClick={() => setDecisionApproved(true)}
									>
										{copy.decisionApprove}
									</Button>
									<Button variant="ghost" size="sm">
										{copy.decisionDefer}
									</Button>
								</>
							)
						}
					/>
				),
			},
			{
				id: 'm-action-diff',
				sender: 'assistant',
				role: 'writer',
				authorLabel: copy.writerAuthor,
				slot: (
					<ActionCard
						testId="kit-action-card-diff"
						title={copy.diffTitle}
						originLabel={copy.diffOrigin}
						beforeLabel={copy.diffBeforeLabel}
						afterLabel={copy.diffAfterLabel}
						beforeText={copy.diffBeforeText}
						afterText={copy.diffAfterText}
						summary={copy.diffSummary}
					/>
				),
			},
			{
				id: 'm-action-img',
				sender: 'assistant',
				role: 'painter',
				authorLabel: copy.failedAuthor,
				slot: (
					<ActionCard
						testId="kit-action-card-img"
						title={copy.imgTitle}
						originLabel={copy.imgOrigin}
						beforeLabel={copy.imgBeforeLabel}
						afterLabel={copy.imgAfterLabel}
						beforeImage={artScene}
						afterImage={artLocation}
						summary={copy.imgSummary}
					/>
				),
			},
			{
				id: 'm-failed',
				sender: 'assistant',
				role: 'painter',
				authorLabel: copy.failedAuthor,
				text: failedRetried ? copy.failedRetried : copy.failedText,
				failed: !failedRetried,
				onRetry: failedRetried ? undefined : () => setFailedRetried(true),
			},
		]
		const extras: ChatMessageItem[] = sentMessages.map((msg) => ({
			id: msg.id,
			sender: 'user',
			text: msg.text,
			attachments: msg.attachments,
		}))
		return [...base, ...extras]
	}, [copy, decisionApproved, failedRetried, sentMessages])

	return (
		<WorkbenchPage
			title={copy.pageTitle}
			bottomGap={false}
			context={
				<div className={styles.inlineRow}>
					<span>{copy.pageContext}</span>
					<Button
						variant="secondary"
						size="sm"
						icon={MessageSquare}
						data-testid="kit-chat-toggle"
						onClick={() => setChatOpen((v) => !v)}
					>
						{chatOpen ? copy.closePanel : copy.openPanel}
					</Button>
				</div>
			}
			testId="kit-chat-page"
		>
			<Pane
				width="main"
				testId="kit-chat-main"
				viewportTestId="kit-chat-scroll"
			>
				<div className={styles.chatUnderlay} data-testid="kit-chat-underlay">
					<div className={styles.secHead}>
						<h2 className={styles.colHeading}>{copy.underlayChapter}</h2>
						<span className={styles.note}>{copy.underlayScene}</span>
					</div>
					<div className={styles.stageCard}>
						<img
							src={artScene}
							alt={copy.underlayScene}
							className={styles.stageArt}
						/>
						<div className={styles.stageCaption}>
							<span className={styles.stageSpeaker}>
								{copy.underlaySpeaker}
							</span>
							<p className={styles.stageLine}>{copy.underlayLine}</p>
						</div>
					</div>
					<p className={styles.note}>{copy.underlayHint}</p>
				</div>
			</Pane>

			<ChatPanel
				open={chatOpen}
				maximized={chatMax}
				onMaximizeChange={setChatMax}
				onClose={() => setChatOpen(false)}
				role={PRODUCER_ROLE}
				title={copy.panelTitle}
				subtitle={copy.panelSubtitle}
				testId="kit-chat-panel"
				footer={
					<Composer
						testId="kit-composer"
						value={draft}
						onChange={setDraft}
						onSend={handleSend}
						expanded={composerExpanded}
						onExpandedChange={setComposerExpanded}
						contextItems={contextItems}
						onRemoveContext={(id) =>
							setContextIds((prev) => prev.filter((item) => item !== id))
						}
						attachments={attachments}
						onAttachFiles={handleAttachFiles}
						onRemoveAttachment={(id) =>
							setAttachments((prev) => prev.filter((item) => item.id !== id))
						}
						onPreviewAttachment={setPreviewItem}
						placeholder={copy.composerPlaceholder}
					/>
				}
			>
				<MessageList
					testId="kit-message-list"
					viewportTestId="kit-message-list-vp"
					messages={messages}
				/>
			</ChatPanel>

			<Dialog
				open={previewItem !== null}
				onClose={() => setPreviewItem(null)}
				title={previewItem?.name ?? copy.previewTitle}
				testId="kit-chat-preview-dialog"
			>
				{previewItem ? (
					<img
						src={previewItem.src}
						alt={previewItem.name}
						className={styles.previewImg}
					/>
				) : null}
			</Dialog>
		</WorkbenchPage>
	)
}
