import { ChevronDown, ImageOff } from 'lucide-react'
import { memo, useCallback, useState } from 'react'
import { scoped } from '../../i18n'
import { resolveChapterOrdinal } from '../bible/bibleHelpers'
import styles from './Runs.module.css'
import { FlowChip, StatusIcon } from './StatusMark'
import { formatDurationMs } from './traceText'
import type { ItemSummary, WorkflowStep } from './useWorkflows'

const t = scoped('runs')

/** 出图/候选/筛选步以缩略图网格展示，其余步骤按行展示。 */
export function isVisualStep(stepId: string): boolean {
	return stepId === 'draw' || stepId === 'candidates' || stepId === 'screening'
}

/**
 * 需要处理的条目排在最前；其余按章节阅读次序（序章 → 第 N 章），
 * 没有章节归属的条目保持流水线原始次序（稳定排序兜底）。
 */
export function attentionFirst(
	items: readonly ItemSummary[],
	chapterOrder?: ReadonlyMap<string, number>,
): ItemSummary[] {
	const score = (item: ItemSummary) => (item.status === 'attention' ? 0 : 1)
	const order = (item: ItemSummary) =>
		resolveChapterOrdinal(item.subject.chapterId ?? undefined, chapterOrder) ??
		Number.MAX_SAFE_INTEGER
	return [...items].sort((a, b) => score(a) - score(b) || order(a) - order(b))
}

/**
 * Itens "meta" do pipeline (classificação interna, auditorias auxiliares)
 * não entram na lista principal — viram um sub-grupo `整理过程 (N)`
 * colapsado, para a lista de entidades ficar limpa.
 */
const metaOperations: Record<string, true> = {
	'synthesis.importance': true,
}

function resourceUrl(cachePath: string): string {
	return window.novelive.resourceUrl(cachePath)
}

/** 缩略图卡：3:4 封面 + 标题/副行说明；非完成态在图角叠一枚状态字形。
 * memo 行：步骤刷新时未变的条目（同一份 item 记录）不重渲染。 */
const ThumbCard = memo(function ThumbCard({
	item,
	label,
	subtitle,
	selected,
	onSelectKey,
}: {
	item: ItemSummary
	label: string
	subtitle: string
	selected: boolean
	onSelectKey(itemKey: string): void
}) {
	const handleSelect = useCallback(
		() => onSelectKey(item.itemKey),
		[onSelectKey, item.itemKey],
	)
	const overlay =
		item.status === 'running' ||
		item.status === 'attention' ||
		item.status === 'stopped'
	return (
		<button
			type="button"
			className={styles.thumbCard}
			aria-current={selected || undefined}
			onClick={handleSelect}
			aria-label={label}
		>
			<span className={styles.thumbFrame}>
				{item.thumbnail ? (
					<img
						className={styles.thumbImage}
						src={resourceUrl(item.thumbnail)}
						alt=""
						loading="lazy"
					/>
				) : (
					<span className={styles.thumbEmpty}>
						<ImageOff aria-hidden="true" size={16} strokeWidth={1.8} />
					</span>
				)}
				{overlay ? (
					<span className={styles.thumbBadge} data-tone={item.status}>
						<StatusIcon status={item.status} size={13} />
					</span>
				) : null}
			</span>
			<span className={styles.thumbBody}>
				<span className={styles.thumbLabel}>{label}</span>
				{subtitle ? (
					<span className={styles.thumbSubtitle}>{subtitle}</span>
				) : null}
			</span>
		</button>
	)
})

/** 文本条目行 (min 48px)：状态字形 + 标题 + 右侧状态 Chip/耗时。
 * 摘录不再进列表行——右侧检查器已经展示完整内容。 */
const ItemRow = memo(function ItemRow({
	item,
	label,
	selected,
	onSelectKey,
}: {
	item: ItemSummary
	label: string
	selected: boolean
	onSelectKey(itemKey: string): void
}) {
	const handleSelect = useCallback(
		() => onSelectKey(item.itemKey),
		[onSelectKey, item.itemKey],
	)
	const duration = item.activeMs > 0 ? formatDurationMs(item.activeMs) : ''
	// 尝试计数徽章只在失败/需要处理时出现——成功条目的重跑次数是噪音。
	const needsAttention =
		item.status === 'attention' || item.status === 'stopped'
	return (
		<button
			type="button"
			className={styles.itemRow}
			aria-current={selected || undefined}
			onClick={handleSelect}
		>
			<StatusIcon status={item.status} size={14} />
			<span className={styles.itemRowLabel}>
				<span className={styles.itemRowTitle}>{label}</span>
			</span>
			<span className={styles.itemRowMeta}>
				{item.attempts > 1 && needsAttention ? (
					<span>{t('第 {{count}} 次', { count: item.attempts })}</span>
				) : null}
				{item.status !== 'done' ? <FlowChip status={item.status} /> : null}
				{duration ? <span>{duration}</span> : null}
			</span>
		</button>
	)
})

/** 展开步骤的条目区：缩略图网格（绘制/候选/筛选）或行列表（文本步骤）。
 * Itens meta do pipeline viram o sub-grupo colapsado `整理过程 (N)`. */
export function StepItems({
	step,
	labels,
	subtitles,
	chapterOrder,
	selectedKey,
	onSelect,
}: {
	step: WorkflowStep
	labels: ReadonlyMap<string, string>
	subtitles: ReadonlyMap<string, string>
	chapterOrder?: ReadonlyMap<string, number>
	selectedKey?: string | null
	onSelect(itemKey: string): void
}) {
	const [metaOpen, setMetaOpen] = useState(false)
	const items = attentionFirst(step.items, chapterOrder)
	if (items.length === 0) return null

	if (isVisualStep(step.id))
		return (
			<ul className={styles.thumbGrid}>
				{items.map((item) => (
					<li key={item.itemKey}>
						<ThumbCard
							item={item}
							label={labels.get(item.itemKey) ?? ''}
							subtitle={subtitles.get(item.itemKey) ?? ''}
							selected={item.itemKey === selectedKey}
							onSelectKey={onSelect}
						/>
					</li>
				))}
			</ul>
		)

	const main = items.filter((item) => !metaOperations[item.operation])
	const meta = items.filter((item) => metaOperations[item.operation])

	return (
		<>
			<ul className={styles.itemRows}>
				{main.map((item) => (
					<li key={item.itemKey}>
						<ItemRow
							item={item}
							label={labels.get(item.itemKey) ?? ''}
							selected={item.itemKey === selectedKey}
							onSelectKey={onSelect}
						/>
					</li>
				))}
			</ul>
			{meta.length > 0 ? (
				<div className={styles.metaGroup}>
					<button
						type="button"
						className={styles.metaGroupToggle}
						aria-expanded={metaOpen}
						onClick={() => setMetaOpen((open) => !open)}
					>
						<span>{t('整理过程 ({{count}})', { count: meta.length })}</span>
						<ChevronDown
							className={styles.stepChevron}
							data-open={metaOpen}
							aria-hidden="true"
							size={14}
							strokeWidth={1.8}
						/>
					</button>
					{metaOpen ? (
						<ul className={styles.itemRows}>
							{meta.map((item) => (
								<li key={item.itemKey}>
									<ItemRow
										item={item}
										label={labels.get(item.itemKey) ?? ''}
										selected={item.itemKey === selectedKey}
										onSelectKey={onSelect}
									/>
								</li>
							))}
						</ul>
					) : null}
				</div>
			) : null}
		</>
	)
}
