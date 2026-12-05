import { ChevronDown } from 'lucide-react'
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
 * 记录、同样的展开状态）不重渲染。 */
const StepRow = memo(function StepRow({
	step,
	expanded,
	first,
	labels,
	subtitles,
	onToggle,
	onSelectItem,
}: {
	step: WorkflowStep
	expanded: boolean
	first: boolean
	labels: ReadonlyMap<string, string>
	subtitles: ReadonlyMap<string, string>
	onToggle(stepId: string): void
	onSelectItem(itemKey: string): void
}) {
	const handleToggle = useCallback(() => onToggle(step.id), [onToggle, step.id])
	const duration =
		step.status !== 'waiting' && step.activeMs > 0
			? formatDurationMs(step.activeMs)
			: ''
	return (
		<>
			<button
				type="button"
				className={styles.stepRow}
				data-status={step.status}
				aria-expanded={expanded}
				aria-label={stepLabel(step.id)}
				onClick={handleToggle}
			>
				<StepGlyph status={step.status} />
				<span className={styles.stepName}>{stepLabel(step.id)}</span>
				<span className={styles.stepMeta}>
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
				{first ? null : (
					<ChevronDown
						className={styles.stepChevron}
						data-open={expanded}
						aria-hidden="true"
						size={16}
						strokeWidth={1.8}
					/>
				)}
			</button>
			<Collapse open={expanded}>
				<div className={styles.stepBody}>
					<StepItems
						step={step}
						labels={labels}
						subtitles={subtitles}
						onSelect={onSelectItem}
					/>
				</div>
			</Collapse>
		</>
	)
})

/**
 * 视图 B 的步骤区：一张卡片里的纵向步骤列表（GitHub Actions 步骤的观感）。
 * 每行：状态字形 + 步骤名 + 右侧 done/total 与耗时（等待中的步骤不显示耗时）。
 * 每步可用 <Collapse> 展开条目；默认只展开一个——运行中的步骤，
 * 其次第一个需要处理的步骤，否则最后一步。用户可以再打开更多。
 */
export function WorkflowSteps({
	steps,
	identity,
	labels,
	subtitles,
	onSelectItem,
}: {
	steps: readonly WorkflowStep[]
	/** 执行身份（workflowKey）：切换执行时展开状态回到默认。 */
	identity: string
	labels: ReadonlyMap<string, string>
	subtitles: ReadonlyMap<string, string>
	onSelectItem(itemKey: string): void
}) {
	const defaultOpen = useMemo(() => {
		if (steps.length === 0) return null
		const running = steps.find((step) => step.status === 'running')
		if (running) return running.id
		const attention = steps.find((step) => step.status === 'attention')
		if (attention) return attention.id
		return steps[steps.length - 1].id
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

	return (
		<section
			className={styles.panel}
			aria-label={t('工作流步骤')}
			style={{ marginTop: 'var(--space-4)' }}
		>
			<ol className={styles.stepRows}>
				{steps.map((step, stepIndex) => (
					<li key={step.id}>
						<StepRow
							step={step}
							expanded={expandedFor(step.id)}
							first={stepIndex === 0}
							labels={labels}
							subtitles={subtitles}
							onToggle={toggle}
							onSelectItem={onSelectItem}
						/>
					</li>
				))}
			</ol>
		</section>
	)
}
