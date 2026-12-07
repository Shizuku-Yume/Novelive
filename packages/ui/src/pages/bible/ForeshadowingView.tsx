import { Check, CircleCheck, Eye } from 'lucide-react'
import { memo, type ReactNode, useId, useState } from 'react'
import { Card, EmptyState } from '../../components'
import { scoped } from '../../i18n'
import type { ConflictRenderProps } from './BibleProjectionView'
import {
	type BibleForeshadowing,
	chapterText,
	isWithinChapter,
} from './bibleHelpers'
import { ConflictCompare } from './ConflictCompare'
import { type EditableSaveResult, EditableText } from './EditableText'
import { AskAgentButton } from './EntryChips'
import styles from './ForeshadowingView.module.css'
import { OccurrenceExpandedRow, OccurrenceToggle } from './occurrences'

const t = scoped('bible')
/** 条目内联冲突块：挂在卡片/行内部，渲染该条目的全部冲突对比 */
function EntryConflicts({
	conflict,
	compact,
}: {
	conflict: ConflictRenderProps | undefined
	compact?: boolean
}) {
	if (!conflict) return null
	return (
		<>
			{conflict.conflicts.map((item) => (
				<ConflictCompare
					key={item.key}
					item={item}
					pending={conflict.pendingIds.has(item.proposalId)}
					focused={conflict.conflictFocusKey === item.key}
					onAdopt={conflict.onAdopt}
					onKeepOriginal={conflict.onKeepOriginal}
					compact={compact}
				/>
			))}
		</>
	)
}

type LifecycleFilter = 'all' | 'unresolved' | 'resolved'

/**
 * 单条伏笔的两行：主行放字段与「出现位置」开关，
 * 展开的引文列表整行铺开，不影响主行行高。
 */
const ForeshadowingRows = memo(function ForeshadowingRows({
	entry,
	focused,
	chapterCutoff,
	chapterOrder,
	colSpan,
	workId,
	onAskAgent,
	onPatch,
	onReload,
	conflict,
}: {
	entry: BibleForeshadowing
	focused?: boolean
	chapterCutoff?: number
	chapterOrder?: ReadonlyMap<string, number>
	colSpan: number
	workId?: string
	onAskAgent?: (entryId: string) => void
	onPatch?: (
		entryId: string,
		changes: Record<string, string>,
	) => Promise<EditableSaveResult>
	onReload?: () => unknown
	conflict?: ConflictRenderProps
}) {
	const [open, setOpen] = useState(false)
	const contentId = useId()
	const closed =
		Boolean(entry.resolvedChapter) &&
		isWithinChapter(entry.resolvedChapter, chapterCutoff, chapterOrder)
	const hasConflict = Boolean(conflict && conflict.conflicts.length > 0)
	return (
		<tbody>
			<tr
				id={`bible-entry-${entry.id}`}
				data-focused={focused || undefined}
				className="hover-row"
			>
				<th scope="row">
					{onPatch ? (
						<EditableText
							text={entry.description}
							entryId={entry.id}
							field="description"
							label={t('伏笔内容')}
							onSave={onPatch}
							onReload={onReload}
						/>
					) : (
						entry.description
					)}
				</th>
				<td>
					<span className={`${styles.stage} ${styles.planted}`}>
						<Eye aria-hidden="true" size={12} strokeWidth={1.8} />
						{chapterText(entry.plantedChapter, chapterOrder) || '—'}
					</span>
				</td>
				<td>
					{entry.resolvedChapter ? (
						<span
							className={`${styles.stage} ${closed ? styles.resolved : styles.planted}`}
						>
							<CircleCheck aria-hidden="true" size={12} strokeWidth={1.8} />
							{chapterText(entry.resolvedChapter, chapterOrder)}
						</span>
					) : (
						<span className={styles.mutedCell}>—</span>
					)}
				</td>
				<td>
					<div className={styles.sourceCell}>
						<OccurrenceToggle
							entry={entry}
							open={open}
							contentId={contentId}
							onToggle={() => setOpen((value) => !value)}
						/>
					</div>
				</td>
				<td>
					{hasConflict ? (
						<span className={styles.conflictTag}>{t('冲突')}</span>
					) : closed ? (
						<span className={styles.statusIcon} title={t('已回收')}>
							<CircleCheck aria-hidden="true" size={14} strokeWidth={1.8} />
						</span>
					) : entry.status === 'confirmed' ? (
						<span className={styles.statusIcon} title={t('已确认')}>
							<Check aria-hidden="true" size={14} strokeWidth={1.8} />
						</span>
					) : null}
				</td>
				<td>
					{onAskAgent && (
						<span className={`row-actions ${styles.rowActions}`}>
							<AskAgentButton onAskAgent={onAskAgent} entryId={entry.id} />
						</span>
					)}
				</td>
			</tr>
			<OccurrenceExpandedRow
				entry={entry}
				open={open}
				contentId={contentId}
				chapterOrder={chapterOrder}
				workId={workId}
				colSpan={colSpan}
			/>
			{hasConflict && (
				<tr>
					<td colSpan={colSpan}>
						<EntryConflicts conflict={conflict} compact />
					</td>
				</tr>
			)}
		</tbody>
	)
})

/** 伏笔：满宽表格视图 + 全部/未回收/已回收分段筛选 */
export const ForeshadowingView = memo(function ForeshadowingView({
	entries,
	focused,
	chapterCutoff,
	chapterOrder,
	onAskAgent,
	onPatch,
	onReload,
	conflictFor,
	workId,
}: {
	entries: readonly BibleForeshadowing[]
	focused?: string
	chapterCutoff?: number
	chapterOrder?: ReadonlyMap<string, number>
	onAskAgent?: (entryId: string) => void
	// renderOccurrences 保留在 props 表面：满宽表格改用 OccurrenceToggle +
	// OccurrenceExpandedRow 行内展开，父层如仍传入该回调则忽略
	renderOccurrences?: (entry: BibleForeshadowing) => ReactNode
	onPatch?: (
		entryId: string,
		changes: Record<string, string>,
	) => Promise<EditableSaveResult>
	onReload?: () => unknown
	conflictFor?: (entryId: string) => ConflictRenderProps | undefined
	workId?: string
}) {
	const [filter, setFilter] = useState<LifecycleFilter>('all')
	const inRange = entries.filter((entry) =>
		isWithinChapter(entry.plantedChapter, chapterCutoff, chapterOrder),
	)
	const shown = inRange.filter(
		(entry) =>
			filter === 'all' ||
			(filter === 'resolved') ===
				Boolean(
					entry.resolvedChapter &&
						isWithinChapter(entry.resolvedChapter, chapterCutoff, chapterOrder),
				),
	)

	if (!inRange.length)
		return (
			<Card>
				<EmptyState
					icon={Eye}
					title={t('这之前还没有伏笔')}
					text={t('当前章节范围内还没有埋下的伏笔。')}
				/>
			</Card>
		)

	const colCount = 6
	const filterOptions: { key: LifecycleFilter; label: string }[] = [
		{ key: 'all', label: t('全部') },
		{ key: 'unresolved', label: t('未回收') },
		{ key: 'resolved', label: t('已回收') },
	]

	return (
		<Card className={styles.card}>
			<fieldset className={styles.segmented}>
				<legend>{t('按回收状态筛选')}</legend>
				{filterOptions.map((option) => (
					<button
						key={option.key}
						type="button"
						className={styles.segmentedItem}
						aria-pressed={filter === option.key}
						onClick={() => setFilter(option.key)}
					>
						{option.label}
					</button>
				))}
			</fieldset>
			{shown.length === 0 ? (
				<p className={styles.emptyFilter}>
					{filter === 'resolved'
						? t('没有已回收的伏笔')
						: t('没有未回收的伏笔')}
				</p>
			) : (
				<div className={styles.tableWrap}>
					<table className={styles.table}>
						<thead>
							<tr>
								<th scope="col">{t('伏笔内容')}</th>
								<th scope="col" className={styles.colChapter}>
									{t('埋设')}
								</th>
								<th scope="col" className={styles.colChapter}>
									{t('回收')}
								</th>
								<th scope="col" className={styles.colSource}>
									{t('出现')}
								</th>
								<th scope="col" className={styles.colStatus}>
									{t('状态')}
								</th>
								<th scope="col" className={styles.colActions} />
							</tr>
						</thead>
						{shown.map((entry) => (
							<ForeshadowingRows
								key={entry.id}
								entry={entry}
								focused={focused === entry.id}
								chapterCutoff={chapterCutoff}
								chapterOrder={chapterOrder}
								colSpan={colCount}
								workId={workId}
								onAskAgent={onAskAgent}
								onPatch={onPatch}
								onReload={onReload}
								conflict={conflictFor?.(entry.id)}
							/>
						))}
					</table>
				</div>
			)}
		</Card>
	)
})
