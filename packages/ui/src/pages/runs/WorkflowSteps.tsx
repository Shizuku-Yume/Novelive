import { ChevronDown, MinusCircle } from 'lucide-react'
import { memo, useCallback, useEffect, useMemo, useState } from 'react'
import { Collapse } from '../../components'
import { scoped } from '../../i18n'
import styles from './Runs.module.css'
import { StepGlyph } from './StatusMark'
import { StepItems } from './StepItems'
import { formatDurationMs, stepLabel } from './traceText'
import type { WorkflowStep } from './useWorkflows'

const t = scoped('runs')

/** 单个步骤行 + 展开条目区：memo 后步骤刷新时未变的行（同一份 step
 * 记录、同样的展开状态）不重渲染。
 * Passo `waiting` sem itens não é expansível (sem chevron, sem clique);
 * se o workflow já terminou (status !== 'running'), esses passos
 * aparecem rotulados `已跳过` em vez do relógio de espera. */
const StepRow = memo(function StepRow({
	step,
	expanded,
	labels,
	subtitles,
	workflowEnded,
	chapterOrder,
	selectedKey,
	onToggle,
	onSelectItem,
}: {
	step: WorkflowStep
	expanded: boolean
	labels: ReadonlyMap<string, string>
	subtitles: ReadonlyMap<string, string>
	/** Workflow já terminou: passos `waiting` viram `已跳过`. */
	workflowEnded: boolean
	chapterOrder?: ReadonlyMap<string, number>
	selectedKey?: string | null
	onToggle(stepId: string): void
	onSelectItem(itemKey: string): void
}) {
	const handleToggle = useCallback(() => onToggle(step.id), [onToggle, step.id])
	const duration =
		step.status !== 'waiting' && step.activeMs > 0
			? formatDurationMs(step.activeMs)
			: ''
	const expandable = !(step.status === 'waiting' && step.items.length === 0)
	const skipped = workflowEnded && step.status === 'waiting'

	const head = (
		<>
			{skipped ? (
				<span className={styles.stepGlyph} data-tone="skipped">
					<MinusCircle aria-hidden="true" size={16} strokeWidth={1.8} />
				</span>
			) : (
				<StepGlyph status={step.status} />
			)}
			<span className={styles.stepName}>{stepLabel(step.id)}</span>
			<span className={styles.stepMeta}>
				{skipped ? (
					<span className={styles.skippedMeta}>{t('已跳过')}</span>
				) : null}
				{step.total > 0 ? (
					<span>
						{t('{{done}} / {{total}}', {
							done: step.done,
							total: step.total,
						})}
					</span>
				) : null}
				{duration ? <span>{duration}</span> : null}
			</span>
			{expandable ? (
				<ChevronDown
					className={styles.stepChevron}
					data-open={expanded}
					aria-hidden="true"
					size={16}
					strokeWidth={1.8}
				/>
			) : null}
		</>
	)

	return (
		<>
			{expandable ? (
				<button
					type="button"
					className={styles.stepRow}
					data-status={step.status}
					aria-expanded={expanded}
					aria-label={stepLabel(step.id)}
					onClick={handleToggle}
				>
					{head}
				</button>
			) : (
				<div className={styles.stepRow} data-status={step.status}>
					{head}
				</div>
			)}
			<Collapse open={expanded}>
				<div className={styles.stepBody}>
					<StepItems
						step={step}
						labels={labels}
						subtitles={subtitles}
						chapterOrder={chapterOrder}
						selectedKey={selectedKey}
						onSelect={onSelectItem}
					/>
				</div>
			</Collapse>
		</>
	)
})

/**
 * 视图 B 的步骤区：纵向 stepper (24px gutter + 1px connector + 状态字形).
 * 每行：状态字形 + 步骤名 + 右侧 done/total 与耗时（等待中的步骤不显示耗时）。
 * 默认只展开一个——运行中的步骤，其次需注意的，否则第一个有条目的步骤；
 * 等待中的空步骤（如 `主视觉候选`）绝不自动展开。用户可以再打开更多。
 */
export function WorkflowSteps({
	steps,
	identity,
	labels,
	subtitles,
	workflowStatus,
	chapterOrder,
	selectedKey,
	onSelectItem,
}: {
	steps: readonly WorkflowStep[]
	/** 执行身份（workflowKey）：切换执行时展开状态回到默认。 */
	identity: string
	labels: ReadonlyMap<string, string>
	subtitles: ReadonlyMap<string, string>
	/** 执行状态：`waiting` 的步骤标 `已跳过`  quando o workflow já terminou. */
	workflowStatus: string
	/** 章节序号表：条目行按阅读次序排序（序章 → 第 N 章）。 */
	chapterOrder?: ReadonlyMap<string, number>
	selectedKey?: string | null
	onSelectItem(itemKey: string): void
}) {
	const defaultOpen = useMemo(() => {
		if (steps.length === 0) return null
		const running = steps.find((step) => step.status === 'running')
		if (running) return running.id
		const attention = steps.find((step) => step.status === 'attention')
		if (attention) return attention.id
		const firstWithItems = steps.find((step) => step.items.length > 0)
		return firstWithItems?.id ?? null
	}, [steps])

	// 展开集合：空集跟随默认步骤（数据到达或运行/处理状态翻转时重算），
	// 用户手动收起的步骤记入 collapsed、不再被默认值重新打开；
	// 用户额外打开的步骤留在 open 里。切换执行时两者复位。
	const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
	const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set())
	// biome-ignore lint/correctness/useExhaustiveDependencies: 只对执行身份复位
	useEffect(() => {
		setOpen(new Set())
		setCollapsed(new Set())
	}, [identity])

	const expandedFor = useCallback(
		(stepId: string): boolean =>
			open.has(stepId) ||
			(stepId === defaultOpen && !collapsed.has(stepId) && open.size === 0),
		[open, collapsed, defaultOpen],
	)

	const toggle = useCallback(
		(stepId: string) => {
			if (expandedFor(stepId)) {
				setOpen((current) => {
					if (!current.has(stepId)) return current
					const next = new Set(current)
					next.delete(stepId)
					return next
				})
				setCollapsed((current) => new Set(current).add(stepId))
			} else {
				setOpen((current) => new Set(current).add(stepId))
				setCollapsed((current) => {
					if (!current.has(stepId)) return current
					const next = new Set(current)
					next.delete(stepId)
					return next
				})
			}
		},
		[expandedFor],
	)

	const workflowEnded = workflowStatus !== 'running'

	return (
		<section className={styles.panel} aria-label={t('工作流步骤')}>
			<ol className={styles.stepRows}>
				{steps.map((step) => (
					<li key={step.id} className={styles.stepItem}>
						<StepRow
							step={step}
							expanded={expandedFor(step.id)}
							labels={labels}
							subtitles={subtitles}
							workflowEnded={workflowEnded}
							chapterOrder={chapterOrder}
							selectedKey={selectedKey}
							onToggle={toggle}
							onSelectItem={onSelectItem}
						/>
					</li>
				))}
			</ol>
		</section>
	)
}
