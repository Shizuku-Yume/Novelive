import { GitCompareArrows } from 'lucide-react'
import { memo, useMemo } from 'react'
import { Button } from '../../components'
import { scoped } from '../../i18n'
import styles from './BiblePage.module.css'
import { type DiffSegment, diffSide, diffText } from './text-diff'
import type { ConflictItem } from './useBibleProjection'

const t = scoped('bible')

/** 单侧对比渲染：same 普通文本，added/removed 高亮跨度 */
function DiffPane({
	segments,
	side,
	label,
	empty,
}: {
	segments: readonly DiffSegment[]
	side: 'original' | 'revised'
	label: string
	empty: boolean
}) {
	const paneClass =
		side === 'original' ? styles.conflictPaneOld : styles.conflictPaneNew
	return (
		<div className={`${styles.conflictPane} ${paneClass}`}>
			<span className={styles.conflictPaneLabel}>{label}</span>
			{empty ? (
				<span className={styles.conflictEmptyValue}>{t('（空）')}</span>
			) : (
				<span>
					{segments.map((segment, index) => {
						// 片段没有天然 id：用「索引 + 种类 + 长度」合成键，
						// 同一侧序列内唯一，重渲染不会因 key 漂移重挂节点。
						const key = `${index}:${segment.kind}:${segment.text.length}`
						if (
							(side === 'original' && segment.kind === 'removed') ||
							(side === 'revised' && segment.kind === 'added')
						)
							return (
								<span
									key={key}
									className={
										segment.kind === 'added'
											? styles.conflictDiffAdded
											: styles.conflictDiffRemoved
									}
								>
									{segment.text}
								</span>
							)
						return <span key={key}>{segment.text}</span>
					})}
				</span>
			)}
		</div>
	)
}

/**
 * 内联冲突对比块：直接挂在被冲突命中的条目档案字段下方。
 * 并排两列 `已确认（原值）` / `新提取`，改动跨度高亮；
 * `保留原值` / `采用新值` 乐观处置，按钮只在本条 pending 时禁用。
 */
export const ConflictCompare = memo(function ConflictCompare({
	item,
	pending,
	focused,
	onAdopt,
	onKeepOriginal,
	onlyFields,
	compact,
}: {
	item: ConflictItem
	pending: boolean
	focused?: boolean
	onAdopt: (item: ConflictItem) => void
	onKeepOriginal: (item: ConflictItem) => void
	/** 只渲染这些字段行（条目级内联锚定：提案跨多字段时按行拆挂） */
	onlyFields?: readonly string[]
	/** 紧凑行内变体（时间线/伏笔/术语行内嵌：去掉卡片式外边距） */
	compact?: boolean
}) {
	// 每个字段的差异只在 before/after 变化时重算（memo 在组件层已挡掉大部分重渲染）
	const rows = useMemo(
		() =>
			item.fields
				.filter((field) => !onlyFields || onlyFields.includes(field.key))
				.map((field) => {
					const before = field.before ?? ''
					const after = field.after ?? ''
					const segments = diffText(before, after)
					return {
						key: field.key,
						label: field.label,
						before,
						after,
						original: diffSide(segments, 'original'),
						revised: diffSide(segments, 'revised'),
					}
				}),
		[item.fields, onlyFields],
	)

	const opLabel =
		item.op === 'add'
			? t('新增条目')
			: item.op === 'delete'
				? t('删除条目')
				: t('更新条目')

	return (
		<section
			className={`${styles.conflictCompare} ${compact ? styles.conflictInRow : ''}`}
			data-focused={focused || undefined}
			data-testid="bible-conflict-compare"
			data-conflict-key={item.key}
			aria-label={t('冲突对比 · {{title}}', { title: item.entryTitle })}
		>
			<div className={styles.conflictCompareHead}>
				<GitCompareArrows aria-hidden="true" size={15} strokeWidth={1.8} />
				<h4 className={styles.conflictCompareTitle}>{t('与已确认内容冲突')}</h4>
				<span className={styles.muted}>{opLabel}</span>
			</div>
			<p className={styles.conflictComparePrompt}>{item.prompt}</p>
			<div className={styles.conflictDiff}>
				{rows.map((row) => (
					<div key={row.key} className={styles.conflictDiffRow}>
						<span className={styles.conflictDiffField}>{row.label}</span>
						<DiffPane
							segments={row.original}
							side="original"
							label={t('已确认（原值）')}
							empty={!row.before}
						/>
						<DiffPane
							segments={row.revised}
							side="revised"
							label={t('新提取')}
							empty={!row.after}
						/>
					</div>
				))}
			</div>
			{item.staleReason && !item.canApprove && (
				<p className={styles.conflictStale} role="note">
					{item.staleReason}
				</p>
			)}
			<div className={styles.conflictActions}>
				<span className={styles.conflictKeys}>
					{t('J/K 切换 · A 采用 · R 保留')}
				</span>
				<Button
					variant="ghost"
					size="sm"
					disabled={pending}
					onClick={() => onKeepOriginal(item)}
					data-testid="bible-keep-original"
				>
					{t('保留原值')}
				</Button>
				<Button
					variant="primary"
					size="sm"
					disabled={pending || !item.canApprove}
					onClick={() => onAdopt(item)}
					data-testid="bible-adopt-new"
				>
					{t('采用新值')}
				</Button>
			</div>
		</section>
	)
})
