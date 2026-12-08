import {
	Bot,
	ChevronRight,
	Clapperboard,
	Clock,
	Image as ImageIcon,
	Sparkles,
} from 'lucide-react'
import { memo, useCallback } from 'react'
import {
	Button,
	CompactSelect,
	EmptyState,
	ErrorNotice,
	Skeleton,
	Tooltip,
} from '../../components'
import { i18n, msg, scoped } from '../../i18n'
import styles from './Runs.module.css'
import { FlowChip } from './StatusMark'
import { formatDurationMs, formatRelativeTime, stepLabel } from './traceText'
import type { WorkflowListState, WorkflowSummary } from './useWorkflows'

const t = scoped('runs')

const kindIcon = {
	preparation: Sparkles,
	chapter: Clapperboard,
	agent: Bot,
	redraw: ImageIcon,
} as const

export const kindFilterName = {
	preparation: msg('准备'),
	chapter: msg('章节'),
	agent: msg('Agent'),
	redraw: msg('重绘'),
} as const

/**
 * 执行行：64px 行高（--radius-card 容器，--radius-inset 悬停行），
 * 类型图标 + 标题 + 一行紧凑 meta（相对时间 · 用时 · N 项）+
 * 步骤进度条（每步一条 24×4 语义色段，Tooltip 给步骤名）+
 * 状态 Chip + chevron。memo 行：列表刷新时未变的行不重渲染。
 */
const WorkflowRow = memo(function WorkflowRow({
	workflow,
	title,
	onSelectKey,
}: {
	workflow: WorkflowSummary
	title: string
	onSelectKey(workflowKey: string): void
}) {
	const handleSelect = useCallback(
		() => onSelectKey(workflow.workflowKey),
		[onSelectKey, workflow.workflowKey],
	)
	const Icon = kindIcon[workflow.kind]
	const duration = formatDurationMs(workflow.activeMs)
	return (
		<button type="button" className={styles.runRow} onClick={handleSelect}>
			<span className={styles.kindIcon}>
				<Icon aria-hidden="true" size={20} strokeWidth={1.8} />
			</span>
			<span className={styles.runLabel}>
				<span className={styles.runTitle}>{title}</span>
				<span className={styles.runMeta}>
					<time dateTime={new Date(workflow.startedAt).toISOString()}>
						{formatRelativeTime(workflow.startedAt)}
					</time>
					{duration ? ` · ${t('用时 {{duration}}', { duration })}` : null}
					{workflow.runCount > 0
						? ` · ${t('{{count}} 项', { count: workflow.runCount })}`
						: null}
				</span>
			</span>
			<StepProgressStrip steps={workflow.steps} status={workflow.status} />
			<FlowChip status={workflow.status} />
			<ChevronRight
				className={styles.runChevron}
				aria-hidden="true"
				size={16}
				strokeWidth={1.8}
			/>
		</button>
	)
})

/**
 * 步骤进度条：流水线次序的 24×4 语义色段，每段一个 Tooltip 给步骤名。
 * done → --color-success，running → --color-primary，
 * attention → --color-error，waiting/stopped → --hairline-strong。
 */
function StepProgressStrip({
	steps,
	status,
}: {
	steps: WorkflowSummary['steps']
	status: WorkflowSummary['status']
}) {
	if (steps.length === 0) return null
	// 执行已结束（done/stopped/failed→attention 之外的终态）时还没跑的
	// `waiting` 段是「跳过」而不是「未完成」：空心描边段 + 已跳过 tooltip。
	const ended = status !== 'running'
	return (
		<ul className={styles.progressStrip} aria-hidden="true">
			{steps.map((step) => {
				const skipped = ended && step.status === 'waiting'
				return (
					<li key={step.id} className={styles.progressSegmentWrap}>
						<Tooltip
							text={
								skipped
									? `${t('已跳过')} · ${stepLabel(step.id)}`
									: stepLabel(step.id)
							}
						>
							<span
								className={styles.progressSegment}
								data-status={skipped ? 'skipped' : step.status}
							/>
						</Tooltip>
					</li>
				)
			})}
		</ul>
	)
}

/** 日期分组：今天 / 昨天 / 本地化的绝对日期。 */
function dayLabel(at: number, now: number): string {
	const day = new Date(at)
	const today = new Date(now)
	const startOf = (date: Date) =>
		new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
	const diff = startOf(today) - startOf(day)
	if (diff <= 0) return t('今天')
	if (diff === 86400000) return t('昨天')
	return new Intl.DateTimeFormat(i18n.language, {
		dateStyle: 'medium',
	}).format(day)
}

type Group = { label: string; workflows: WorkflowSummary[] }

export function groupByDay(workflows: readonly WorkflowSummary[]): Group[] {
	const groups: Group[] = []
	const now = Date.now()
	for (const workflow of workflows) {
		const label = dayLabel(workflow.startedAt, now)
		const last = groups[groups.length - 1]
		if (last && last.label === label) last.workflows.push(workflow)
		else groups.push({ label, workflows: [workflow] })
	}
	return groups
}

/** 首读骨架：筛选行 + 一张分节卡内 4 条 52px 行，与数据到达后的布局同形。 */
export function WorkflowListSkeleton() {
	return (
		<div className={styles.flow} aria-busy="true">
			<div className={styles.filterBar}>
				<Skeleton width={112} height={32} radius="var(--radius-md)" />
				<Skeleton width={112} height={32} radius="var(--radius-md)" />
			</div>
			<section>
				<h2 className={`label-caps label-caps-zh ${styles.sectionLabel}`}>
					<Skeleton width={48} height={12} />
				</h2>
				<div className={styles.panel}>
					<ul className={styles.rows}>
						{[0, 1, 2, 3].map((index) => (
							<li key={index}>
								<div className={styles.skeletonRow}>
									<Skeleton width={16} height={16} radius="var(--radius-sm)" />
									<span className={styles.skeletonRowLabel}>
										<Skeleton width="42%" height={14} />
										<Skeleton width="30%" height={12} />
									</span>
									<Skeleton width={56} height={22} radius="var(--radius-md)" />
								</div>
							</li>
						))}
					</ul>
				</div>
			</section>
		</div>
	)
}

/**
 * 视图 A 主体：筛选工具行 + 按天分组的执行卡（一组一张卡，行同章节行）。
 * 首读未完成时不闪空态。
 */
export function WorkflowListView({
	state,
	titleFor,
	kindFilter,
	statusFilter,
	onKindFilter,
	onStatusFilter,
	onSelect,
}: {
	state: WorkflowListState
	titleFor(workflow: WorkflowSummary): string
	kindFilter: string
	statusFilter: string
	onKindFilter(value: string): void
	onStatusFilter(value: string): void
	onSelect(workflowKey: string): void
}) {
	const { workflows, cursor, loaded, failure, loadingMore, loadMore } = state

	if (!loaded && workflows.length === 0) return <WorkflowListSkeleton />
	if (failure && workflows.length === 0)
		return (
			<ErrorNotice
				message={t('无法读取运行记录，请重试。')}
				detail={failure.detail ?? failure.message}
				onRetry={state.refresh}
			/>
		)

	const groups = groupByDay(workflows)

	return (
		<div className={styles.flow}>
			{/* 记录不足两条时没有可筛选的对象，筛选行整行隐藏；
			    用户已选筛选条件时保留，避免结果收窄后无法复位。 */}
			{workflows.length >= 2 || kindFilter !== '' || statusFilter !== '' ? (
				<div className={styles.filterBar}>
					<CompactSelect
						value={kindFilter}
						onChange={onKindFilter}
						options={[
							{ value: '', label: t('全部类型') },
							{ value: 'preparation', label: t(kindFilterName.preparation) },
							{ value: 'chapter', label: t(kindFilterName.chapter) },
							{ value: 'agent', label: t(kindFilterName.agent) },
							{ value: 'redraw', label: t(kindFilterName.redraw) },
						]}
						aria-label={t('类型')}
					/>
					<CompactSelect
						value={statusFilter}
						onChange={onStatusFilter}
						options={[
							{ value: '', label: t('全部状态') },
							{ value: 'running', label: t('进行中') },
							{ value: 'attention', label: t('需要处理') },
						]}
						aria-label={t('状态')}
					/>
				</div>
			) : null}
			{workflows.length === 0 ? (
				<EmptyState
					icon={Clock}
					title={t('还没有运行记录')}
					text={t('制作开始后，每一次工作流执行会显示在这里。')}
				/>
			) : (
				groups.map((group) => (
					<section key={group.label} aria-label={group.label}>
						<h2 className={`label-caps label-caps-zh ${styles.sectionLabel}`}>
							{group.label}
						</h2>
						<div className={styles.panel}>
							<ul className={styles.rows}>
								{group.workflows.map((workflow) => (
									<li key={workflow.workflowKey}>
										<WorkflowRow
											workflow={workflow}
											title={titleFor(workflow)}
											onSelectKey={onSelect}
										/>
									</li>
								))}
							</ul>
						</div>
					</section>
				))
			)}
			{cursor ? (
				<div className={styles.loadMore}>
					<Button
						variant="ghost"
						size="sm"
						loading={loadingMore}
						onClick={loadMore}
					>
						{t('加载更多')}
					</Button>
				</div>
			) : null}
		</div>
	)
}
