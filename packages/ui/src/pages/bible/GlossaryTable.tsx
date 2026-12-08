import { Languages } from 'lucide-react'
import { memo, useId, useMemo, useState } from 'react'
import { Card, CompactSelect, EmptyState } from '../../components'
import { glossaryCategoryLabel } from '../../format/bible-fields'
import { scoped } from '../../i18n'
import type { ConflictRenderProps } from './BibleProjectionView'
import type { BibleGlossary } from './bibleHelpers'
import { ConflictCompare } from './ConflictCompare'
import { type EditableSaveResult, EditableText } from './EditableText'
import { AskAgentButton, StatusChip } from './EntryChips'
import styles from './GlossaryTable.module.css'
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

/** 出现位置计数：evidence（原文锚点）与 occurrences（段落命中）取并集上限 */
function occurrenceCount(entry: unknown): number {
	if (!entry || typeof entry !== 'object') return 0
	const record = entry as Record<string, unknown>
	const occurrences = Array.isArray(record.occurrences)
		? record.occurrences.length
		: 0
	const evidence = Array.isArray(record.evidence) ? record.evidence.length : 0
	return Math.max(occurrences, evidence)
}

/**
 * 单条术语的两行：主行放字段与「出现」开关，
 * 展开的引文列表整行铺开，不影响主行行高。
 */
const GlossaryEntryRows = memo(function GlossaryEntryRows({
	entry,
	focused,
	chapterOrder,
	workId,
	colSpan,
	showPronunciation,
	showStatus,
	onAskAgent,
	onPatch,
	onReload,
	conflict,
}: {
	entry: BibleGlossary
	focused?: boolean
	chapterOrder?: ReadonlyMap<string, number>
	workId?: string
	colSpan: number
	showPronunciation: boolean
	showStatus: boolean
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
	const count = occurrenceCount(entry)
	return (
		<tbody>
			<tr
				id={`bible-entry-${entry.id}`}
				data-focused={focused || undefined}
				className="hover-row"
			>
				<th scope="row">
					<span className={styles.termWritten}>{entry.written}</span>
					{entry.original && entry.original !== entry.written && (
						<span className={styles.termOriginal}>{entry.original}</span>
					)}
				</th>
				{showPronunciation && (
					<td>
						{onPatch ? (
							<EditableText
								text={entry.pronunciation}
								entryId={entry.id}
								field="pronunciation"
								multiline={false}
								label={t('注音')}
								placeholder="—"
								onSave={onPatch}
								onReload={onReload}
							/>
						) : (
							entry.pronunciation || <span className={styles.muted}>—</span>
						)}
					</td>
				)}
				<td className={styles.categoryCell}>
					{glossaryCategoryLabel(entry.category)}
				</td>
				<td>
					{onPatch ? (
						<EditableText
							text={entry.note}
							entryId={entry.id}
							field="note"
							multiline={false}
							label={t('备注')}
							onSave={onPatch}
							onReload={onReload}
						/>
					) : (
						entry.note || ''
					)}
				</td>
				<td className={styles.occurrenceCell}>
					{count > 0 && (
						<OccurrenceToggle
							entry={entry}
							open={open}
							contentId={contentId}
							onToggle={() => setOpen((value) => !value)}
						/>
					)}
				</td>
				{showStatus && (
					<td className={styles.statusCell}>
						<StatusChip
							status={entry.status}
							conflict={
								entry.conflict ||
								(conflict ? conflict.conflicts.length > 0 : undefined)
							}
						/>
					</td>
				)}
				<td className={styles.actionsCell}>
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
				highlightTerms={[entry.written, entry.original]}
				colSpan={colSpan}
			/>
			{conflict && conflict.conflicts.length > 0 && (
				<tr>
					<td colSpan={colSpan}>
						<EntryConflicts conflict={conflict} compact />
					</td>
				</tr>
			)}
		</tbody>
	)
})

export const GlossaryTable = memo(function GlossaryTable({
	entries,
	focused,
	chapterOrder,
	workId,
	unreviewedOnly,
	onAskAgent,
	onPatch,
	onReload,
	conflictFor,
}: {
	entries: readonly BibleGlossary[]
	focused?: string
	chapterOrder?: ReadonlyMap<string, number>
	workId?: string
	/** 只显示未核对候选（状态页「N 条未核对」联动筛选用） */
	unreviewedOnly?: boolean
	onAskAgent?: (entryId: string) => void
	onPatch?: (
		entryId: string,
		changes: Record<string, string>,
	) => Promise<EditableSaveResult>
	onReload?: () => unknown
	conflictFor?: (entryId: string) => ConflictRenderProps | undefined
}) {
	const [query, setQuery] = useState('')
	const [category, setCategory] = useState('')

	// 类别下拉：按本地化类别名去重（place/location 同归「地点」合并为一项），
	// 选中项比对本地化名，绝不让原始英文类别值上屏。
	const categoryOptions = useMemo(() => {
		const labels = new Set<string>()
		for (const entry of entries) {
			labels.add(glossaryCategoryLabel(entry.category))
		}
		return [
			{ value: '', label: t('全部类别') },
			...[...labels].sort().map((label) => ({ value: label, label })),
		]
	}, [entries])

	const visible = useMemo(() => {
		const needle = query.trim().toLowerCase()
		return entries.filter((entry) => {
			if (unreviewedOnly && entry.status !== 'candidate') return false
			if (category && glossaryCategoryLabel(entry.category) !== category)
				return false
			if (!needle) return true
			return [entry.original, entry.written, entry.pronunciation, entry.note]
				.filter((field): field is string => typeof field === 'string')
				.some((field) => field.toLowerCase().includes(needle))
		})
	}, [entries, query, category, unreviewedOnly])

	if (!entries.length)
		return (
			<Card>
				<EmptyState
					icon={Languages}
					title={t('还没有术语')}
					text={t('综合提取的专名会列在这里。')}
				/>
			</Card>
		)
	// 列开关：整列没有可见注音/冲突时隐藏（保持表格安静）
	const showPronunciation = visible.some(
		(entry) => Boolean(entry.pronunciation?.trim()) || Boolean(onPatch),
	)
	const showStatus = visible.some(
		(entry) =>
			Boolean(entry.conflict) ||
			Boolean(conflictFor?.(entry.id)?.conflicts.length),
	)
	const colCount = 6 + (showPronunciation ? 1 : 0) + (showStatus ? 1 : 0)
	return (
		<div className={styles.card}>
			<div className={styles.toolbar}>
				<input
					type="search"
					className={`nl-input ${styles.search}`}
					value={query}
					placeholder={t('搜索术语…')}
					aria-label={t('搜索术语…')}
					onChange={(event) => setQuery(event.target.value)}
				/>
				<CompactSelect
					className={styles.categorySelect}
					aria-label={t('类别')}
					value={category}
					onChange={setCategory}
					options={categoryOptions}
				/>
			</div>
			<div className={styles.tableWrap}>
				<table className={styles.table}>
					<thead>
						<tr>
							<th scope="col" className={styles.colTerm}>
								{t('术语')}
							</th>
							{showPronunciation && (
								<th scope="col" className={styles.colPronunciation}>
									{t('注音')}
								</th>
							)}
							<th scope="col" className={styles.colCategory}>
								{t('类别')}
							</th>
							<th scope="col">{t('备注')}</th>
							<th scope="col" className={styles.colOccurrence}>
								{t('出现')}
							</th>
							{showStatus && (
								<th scope="col" className={styles.colStatus}>
									{t('状态')}
								</th>
							)}
							<th
								scope="col"
								className={styles.colActions}
								aria-label={t('更多操作')}
							>
								<span aria-hidden="true">⋯</span>
							</th>
						</tr>
					</thead>
					{visible.map((entry) => (
						<GlossaryEntryRows
							key={entry.id}
							entry={entry}
							focused={focused === entry.id}
							chapterOrder={chapterOrder}
							workId={workId}
							colSpan={colCount}
							showPronunciation={showPronunciation}
							showStatus={showStatus}
							onAskAgent={onAskAgent}
							onPatch={onPatch}
							onReload={onReload}
							conflict={conflictFor?.(entry.id)}
						/>
					))}
					{!visible.length && (
						<tbody>
							<tr>
								<td colSpan={colCount} className={styles.emptyRow}>
									{t('没有匹配的条目')}
								</td>
							</tr>
						</tbody>
					)}
				</table>
			</div>
		</div>
	)
})
