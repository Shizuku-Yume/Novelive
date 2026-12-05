import { Languages } from 'lucide-react'
import { memo, useId, useState } from 'react'
import { Card, EmptyState } from '../../components'
import { scoped } from '../../i18n'
import type { ConflictRenderProps } from './BibleProjectionView'
import type { BibleGlossary } from './bibleHelpers'
import { ConflictCompare } from './ConflictCompare'
import { type EditableSaveResult, EditableText } from './EditableText'
import { AskAgentButton } from './EntryChips'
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

/**
 * 单条术语的两行：主行放字段与「原文出处」开关，
 * 展开的引文列表整行铺开，不影响主行行高。
 */
const GlossaryEntryRows = memo(function GlossaryEntryRows({
	entry,
	focused,
	chapterOrder,
	colSpan,
	onAskAgent,
	onPatch,
	onReload,
	conflict,
}: {
	entry: BibleGlossary
	focused?: boolean
	chapterOrder?: ReadonlyMap<string, number>
	colSpan: number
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
	return (
		<tbody>
			<tr
				id={`bible-entry-${entry.id}`}
				data-focused={focused || undefined}
				className="hover-row"
			>
				<td>{entry.original}</td>
				<th scope="row">
					{entry.written}
					{entry.status !== 'confirmed' && (
						<span className={styles.unreviewed}>{t('未核对')}</span>
					)}
				</th>
				<td>
					{onPatch ? (
						<EditableText
							text={entry.pronunciation}
							entryId={entry.id}
							field="pronunciation"
							multiline={false}
							label={t('注音')}
							onSave={onPatch}
							onReload={onReload}
						/>
					) : (
						entry.pronunciation || '—'
					)}
				</td>
				<td>{entry.category}</td>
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
						entry.note || '—'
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
						{onAskAgent && (
							<span className={`row-actions ${styles.rowActions}`}>
								<AskAgentButton onAskAgent={onAskAgent} entryId={entry.id} />
							</span>
						)}
					</div>
				</td>
			</tr>
			<OccurrenceExpandedRow
				entry={entry}
				open={open}
				contentId={contentId}
				chapterOrder={chapterOrder}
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
	onAskAgent,
	onPatch,
	onReload,
	conflictFor,
}: {
	entries: readonly BibleGlossary[]
	focused?: string
	chapterOrder?: ReadonlyMap<string, number>
	onAskAgent?: (entryId: string) => void
	onPatch?: (
		entryId: string,
		changes: Record<string, string>,
	) => Promise<EditableSaveResult>
	onReload?: () => unknown
	conflictFor?: (entryId: string) => ConflictRenderProps | undefined
}) {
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
	const colCount = 6
	return (
		<Card className={styles.card}>
			<p className={styles.note}>{t('角色名和地名只记在角色和地点条目里。')}</p>
			<div className={styles.tableWrap}>
				<table className={styles.table}>
					<colgroup>
						<col className={styles.colOriginal} />
						<col className={styles.colWritten} />
						<col className={styles.colPronunciation} />
						<col className={styles.colCategory} />
						<col className={styles.colNote} />
						<col className={styles.colSource} />
					</colgroup>
					<thead>
						<tr>
							<th scope="col">{t('原文写法')}</th>
							<th scope="col">{t('作品写法')}</th>
							<th scope="col">{t('注音')}</th>
							<th scope="col">{t('类别')}</th>
							<th scope="col">{t('备注')}</th>
							<th scope="col">{t('原文出处')}</th>
						</tr>
					</thead>
					{entries.map((entry) => (
						<GlossaryEntryRows
							key={entry.id}
							entry={entry}
							focused={focused === entry.id}
							chapterOrder={chapterOrder}
							colSpan={colCount}
							onAskAgent={onAskAgent}
							onPatch={onPatch}
							onReload={onReload}
							conflict={conflictFor?.(entry.id)}
						/>
					))}
				</table>
			</div>
		</Card>
	)
})
