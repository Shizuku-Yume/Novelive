import { ArrowLeft, Clapperboard, TriangleAlert } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link, useOutletContext, useSearchParams } from 'react-router-dom'
import {
	Drawer,
	EmptyState,
	ErrorNotice,
	Page,
	ScrollArea,
	Skeleton,
	useToast,
} from '../../components'
import { formatErrorText, humanizeError } from '../../format/errors'
import { scoped } from '../../i18n'
import { workRoute } from '../../routes/production'
import type { ShellOutletContext } from '../../shell/AppShell'
import { chapterTitle, useWorkProduction } from '../work/WorkProduction'
import { ExecutionActions } from './ExecutionActions'
import { ItemInspector } from './ItemInspector'
import styles from './Runs.module.css'
import { FlowChip } from './StatusMark'
import { itemSubtitle, itemTitle, workflowTitle } from './titles'
import { formatDurationMs, formatMetaTime, formatTokens } from './traceText'
import {
	useItemDetail,
	useRunsFallbackPoll,
	useWorkflowDetail,
	useWorkflowList,
} from './useWorkflows'
import { WorkflowListSkeleton, WorkflowListView } from './WorkflowList'
import { WorkflowSteps } from './WorkflowSteps'

const t = scoped('runs')

/** 视图 B 首读骨架：meta 行 + 步骤卡内 4 条步骤行，与详情到达后的布局同形。 */
function WorkflowDetailSkeleton() {
	return (
		<div aria-busy="true">
			<div className={styles.detailSplit}>
				<div className={styles.skeletonMeta}>
					<Skeleton width={64} height={22} radius="var(--radius-md)" />
					<Skeleton width={140} height={14} />
					<Skeleton width={80} height={14} />
				</div>
				<section className={styles.panel}>
					<ol className={styles.stepRows}>
						{[0, 1, 2, 3].map((index) => (
							<li key={index}>
								<div className={styles.skeletonStepRow}>
									<Skeleton width={16} height={16} radius="var(--radius-sm)" />
									<Skeleton width={96} height={14} style={{ flex: 1 }} />
									<Skeleton width={56} height={13} />
								</div>
							</li>
						))}
					</ol>
				</section>
			</div>
		</div>
	)
}

/**
 * 运行记录页：一屏一个焦点的两个视图。
 * 视图 A（无 run 参数）：执行列表——筛选工具行 + 按天分组的行卡。
 * 视图 B（?run=<key>，可选 &item=）：单次执行——头行主操作 + ⋯ 菜单、
 * 一行 meta、纵向可折叠步骤；点条目弹出右侧抽屉（item 在 URL，Esc 收起）。
 * ?chapter=<id> 不带 run 时重定向到该章最近一次执行。
 */
export function RunsPage() {
	const [params, setParams] = useSearchParams()
	const { snapshot, actionError } = useWorkProduction()
	const shell = useOutletContext<ShellOutletContext | undefined>()
	const toast = useToast()
	const { workId } = snapshot

	const runParam = params.get('run')
	const itemParam = params.get('item')
	const chapterParam = params.get('chapter')
	const [kindFilter, setKindFilter] = useState('')
	const [statusFilter, setStatusFilter] = useState('')

	const list = useWorkflowList({
		workId,
		kind: (kindFilter || undefined) as
			| 'preparation'
			| 'chapter'
			| 'agent'
			| 'redraw'
			| undefined,
		status: (statusFilter || undefined) as 'running' | 'attention' | undefined,
	})

	// 章节列表：序数与标题取自制作快照（与制作页同一份事实）。
	const chapters = useMemo(
		() =>
			snapshot.chapters.map((chapter) => ({
				chapterId: chapter.chapterId,
				title: chapterTitle(snapshot, chapter.chapterId),
			})),
		[snapshot],
	)

	// 章节序号表（snapshot 顺序 → 1 基序数）：条目排序与 chapterText 标签共用。
	const chapterOrder = useMemo(
		() =>
			new Map(
				snapshot.chapters.map((chapter, index) => [
					chapter.chapterId,
					index + 1,
				]),
			),
		[snapshot],
	)

	const titleFor = useCallback(
		(workflow: (typeof list.workflows)[number]) =>
			workflowTitle(workflow, chapters),
		[chapters],
	)

	// ?chapter=<id>（无 run）：重定向到该章最近一次执行——列表运行中的
	// 在前、新的在前，第一个 chapter 匹配即最新。
	const chapterLatest = useMemo(() => {
		if (runParam || !chapterParam) return null
		if (!list.loaded) return undefined
		return (
			list.workflows.find(
				(workflow) =>
					workflow.kind === 'chapter' &&
					workflow.subject.chapterId === chapterParam,
			)?.workflowKey ?? null
		)
	}, [runParam, chapterParam, list.loaded, list.workflows])

	useEffect(() => {
		if (!chapterLatest) return
		setParams(
			(current) => {
				const next = new URLSearchParams(current)
				next.set('run', chapterLatest)
				next.delete('chapter')
				return next
			},
			{ replace: true },
		)
	}, [chapterLatest, setParams])

	const selectWorkflow = useCallback(
		(workflowKey: string) => {
			setParams((current) => {
				const next = new URLSearchParams(current)
				next.set('run', workflowKey)
				next.delete('chapter')
				next.delete('item')
				return next
			})
		},
		[setParams],
	)

	const selectItem = useCallback(
		(itemKey: string | null) => {
			setParams((current) => {
				const next = new URLSearchParams(current)
				if (itemKey) next.set('item', itemKey)
				else next.delete('item')
				return next
			})
		},
		[setParams],
	)

	// 详情容器宽度达到 ≥960px 时内联分栏显示条目检查器；低于时退回右侧抽屉。
	// 用回调 ref：detail 异步加载完成后挂载 .detailSplit 时才会触发监听。
	const [splitEl, setSplitEl] = useState<HTMLDivElement | null>(null)
	const [inlineInspector, setInlineInspector] = useState(false)
	useEffect(() => {
		if (!splitEl) return
		setInlineInspector(splitEl.clientWidth >= 960)
		const observer = new ResizeObserver((entries) => {
			for (const entry of entries) {
				setInlineInspector(entry.contentRect.width >= 960)
			}
		})
		observer.observe(splitEl)
		return () => observer.disconnect()
	}, [splitEl])

	const detailState = useWorkflowDetail(workId, runParam)
	const detail = detailState.detail

	// Auto-seleção no modo inline (≥1100px): ao abrir o detalhe sem item na URL,
	// seleciona o primeiro item que precisa de atenção → running → done → primeiro.
	useEffect(() => {
		if (!inlineInspector || !detail || itemParam) return
		const flat = detail.steps.flatMap((step) => step.items)
		const pick =
			flat.find((item) => item.status === 'attention') ??
			flat.find((item) => item.status === 'running') ??
			flat.find((item) => item.status === 'done') ??
			flat[0]
		if (pick) selectItem(pick.itemKey)
	}, [inlineInspector, detail, itemParam, selectItem])

	// 条目标题/副行：全部步骤合在一张表（标题只依赖条目自身，与展开状态无关）。
	// 步骤内的条目剥掉重复的操作前缀（itemTitle 的 step 参数）。
	const itemLabels = useMemo(() => {
		const map = new Map<string, string>()
		if (!detail) return map
		for (const step of detail.steps)
			for (const item of step.items)
				map.set(item.itemKey, itemTitle(item, chapterOrder, step.id))
		return map
	}, [detail, chapterOrder])

	// 副行：造型描述等长文本（仅视觉素材有），muted 单行省略渲染。
	const itemSubtitles = useMemo(() => {
		const map = new Map<string, string>()
		if (!detail) return map
		for (const step of detail.steps)
			for (const item of step.items) {
				const subtitle = itemSubtitle(item)
				if (subtitle) map.set(item.itemKey, subtitle)
			}
		return map
	}, [detail])

	const itemState = useItemDetail(workId, runParam, itemParam)

	// refresh 都是 useCallback([]) 键住的稳定函数：直接按它们依赖，
	// refreshAll 身份不随每次渲染的对象字面量漂移（兜底轮询的 interval
	// 不会因无关重渲染反复清除重排）。
	const listRefresh = list.refresh
	const detailRefresh = detailState.refresh
	const itemRefresh = itemState.refresh
	const refreshAll = useCallback(() => {
		listRefresh()
		detailRefresh()
		itemRefresh()
	}, [listRefresh, detailRefresh, itemRefresh])

	// 唯一的兜底轮询：列表/详情/检查器任一仍 running 时每 4 秒重取全部；
	// settle/进度本由事件推送（见 useWorkflows.ts 头注），空闲立即停。
	const anyRunning = list.hasRunning || detailState.running || itemState.running
	useRunsFallbackPoll(anyRunning, refreshAll)

	const openAgent = useCallback(
		(sessionId: string) => {
			shell?.openAgent(sessionId)
		},
		[shell],
	)

	// 动作失败与制作页同一通道：humanizeError 后的 toast，
	// 抽屉内的条目级错误另有内联 ErrorNotice。
	useEffect(() => {
		if (!actionError) return
		const failure = humanizeError(actionError.error)
		toast(formatErrorText(failure), TriangleAlert)
	}, [actionError, toast])

	// —— 视图 A：执行列表 ——
	if (!runParam) {
		// chapter 重定向等待列表首读期间不闪列表/空态。
		const redirecting = chapterParam !== null && chapterLatest === undefined
		return (
			<Page
				width="full"
				eyebrow={
					<Link
						className={styles.backLink}
						to={workRoute('production', workId)}
					>
						<ArrowLeft aria-hidden="true" size={13} strokeWidth={1.8} />
						{t('返回制作')}
					</Link>
				}
				title={t('运行记录')}
			>
				{redirecting ? (
					<WorkflowListSkeleton />
				) : (
					<WorkflowListView
						state={list}
						titleFor={titleFor}
						kindFilter={kindFilter}
						statusFilter={statusFilter}
						onKindFilter={setKindFilter}
						onStatusFilter={setStatusFilter}
						onSelect={selectWorkflow}
					/>
				)}
			</Page>
		)
	}

	// —— 视图 B：单次执行 ——
	const duration = detail ? formatDurationMs(detail.summary.activeMs) : ''
	// 详情标题剥掉步骤前缀与 ` · 第 1 项`：检查器头部只留内容名。
	const itemStepEntry = itemParam
		? detail?.steps
				.flatMap((step) => step.items.map((item) => ({ step, item })))
				.find((entry) => entry.item.itemKey === itemParam)
		: undefined
	const itemDrawerTitle =
		(itemStepEntry &&
			itemTitle(itemStepEntry.item, chapterOrder, itemStepEntry.step.id, {
				inspector: true,
			})) ||
		(itemParam && itemLabels.get(itemParam)) ||
		(itemState.detail &&
			itemTitle(itemState.detail.item, chapterOrder, undefined, {
				inspector: true,
			})) ||
		t('条目详情')

	const inspector = itemParam ? (
		<ItemInspector
			workId={workId}
			detail={itemState.detail}
			missing={itemState.missing}
			failure={itemState.failure}
			loaded={itemState.loaded}
			title={itemDrawerTitle}
			chapterOrder={chapterOrder}
			onActionDone={refreshAll}
			openAgent={openAgent}
		/>
	) : null

	return (
		<Page
			width="full"
			compactHeader
			title={
				<span className={styles.detailHeading}>
					<Link className={styles.detailBack} to={workRoute('runs', workId)}>
						<ArrowLeft aria-hidden="true" size={14} strokeWidth={1.8} />
						{t('运行记录')}
					</Link>
					<span className={styles.detailHeadingTitle}>
						{detail ? titleFor(detail.summary) : t('运行记录')}
					</span>
					{detail ? <FlowChip status={detail.summary.status} /> : null}
				</span>
			}
			actions={
				<div className={styles.executionActions}>
					{detail ? (
						<span className={styles.headerMeta}>
							<time dateTime={new Date(detail.summary.startedAt).toISOString()}>
								{formatMetaTime(detail.summary.startedAt)}
							</time>
							{duration ? (
								<span>{t('用时 {{duration}}', { duration })}</span>
							) : null}
							{detail.summary.usage ? (
								<span>
									{t('输入 {{input}} / 输出 {{output}}', {
										input: formatTokens(detail.summary.usage.input),
										output: formatTokens(detail.summary.usage.output),
									})}
								</span>
							) : null}
							{detail.summary.images > 0 ? (
								<span>
									{t('{{count}} 张图', { count: detail.summary.images })}
								</span>
							) : null}
						</span>
					) : null}
					{detail ? (
						<ExecutionActions
							workflow={detail.summary}
							snapshot={snapshot}
							onOpenAgent={openAgent}
						/>
					) : null}
				</div>
			}
		>
			{detailState.missing ? (
				<div className={`${styles.panel} ${styles.emptyCenter}`}>
					<ErrorNotice message={t('这次执行的记录已经不存在。')} />
				</div>
			) : detailState.failure && !detail ? (
				<div className={`${styles.panel} ${styles.emptyCenter}`}>
					<ErrorNotice
						message={t('无法读取执行详情，请重试。')}
						detail={detailState.failure.detail ?? detailState.failure.message}
						onRetry={detailState.refresh}
					/>
				</div>
			) : !detail ? (
				<WorkflowDetailSkeleton />
			) : detail.steps.length === 0 ? (
				<div className={`${styles.panel} ${styles.emptyCenter}`}>
					<EmptyState
						icon={Clapperboard}
						title={t('还没有步骤')}
						text={t('这次执行还没有产生步骤记录。')}
					/>
				</div>
			) : (
				<div
					ref={setSplitEl}
					className={styles.detailSplit}
					data-inline={inlineInspector ? 'true' : undefined}
				>
					<WorkflowSteps
						steps={detail.steps}
						identity={detail.summary.workflowKey}
						labels={itemLabels}
						subtitles={itemSubtitles}
						workflowStatus={detail.summary.status}
						chapterOrder={chapterOrder}
						selectedKey={itemParam}
						onSelectItem={selectItem}
					/>
					{inlineInspector ? (
						<aside className={styles.inspectorPane}>
							{itemParam ? (
								<ScrollArea className={styles.inspectorScroll}>
									{inspector}
								</ScrollArea>
							) : (
								<div className={styles.inspectorEmpty}>
									<p>{t('选择左侧条目查看详情')}</p>
								</div>
							)}
						</aside>
					) : null}
				</div>
			)}

			<Drawer
				open={itemParam !== null && !inlineInspector}
				title={itemDrawerTitle}
				width={560}
				onClose={() => selectItem(null)}
			>
				{inspector}
			</Drawer>
		</Page>
	)
}
