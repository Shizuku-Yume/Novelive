import { Clock } from 'lucide-react'
import { memo, type ReactNode } from 'react'
import { Card, EmptyState } from '../../components'
import { scoped } from '../../i18n'
import type { ConflictRenderProps } from './BibleProjectionView'
import {
	type BibleTimeline,
	chapterText,
	isWithinChapter,
} from './bibleHelpers'
import { ConflictCompare } from './ConflictCompare'
import { type EditableSaveResult, EditableText } from './EditableText'
import { AskAgentButton } from './EntryChips'
import styles from './TimelineView.module.css'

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

const TimelineRow = memo(function TimelineRow({
	entry,
	focused,
	chapterOrder,
	renderOccurrences,
	onAskAgent,
	onPatch,
	onReload,
	conflict,
}: {
	entry: BibleTimeline
	focused?: boolean
	chapterOrder?: ReadonlyMap<string, number>
	renderOccurrences?: (entry: BibleTimeline) => ReactNode
	onAskAgent?: (entryId: string) => void
	onPatch?: (
		entryId: string,
		changes: Record<string, string>,
	) => Promise<EditableSaveResult>
	onReload?: () => unknown
	conflict?: ConflictRenderProps
}) {
	return (
		<li
			id={`bible-entry-${entry.id}`}
			data-focused={focused || undefined}
			className={styles.row}
		>
			<span className={styles.tick}>
				{chapterText(entry.chapterId, chapterOrder)}
			</span>
			<span className={styles.rail} aria-hidden="true">
				<span className={styles.railLine} />
				<span className={styles.node} />
			</span>
			<div className={`hover-row ${styles.body}`}>
				{entry.storyTime && (
					<span className={styles.storyTime}>
						{onPatch ? (
							<EditableText
								text={entry.storyTime}
								entryId={entry.id}
								field="storyTime"
								multiline={false}
								label={t('故事时间')}
								onSave={onPatch}
								onReload={onReload}
							/>
						) : (
							entry.storyTime
						)}
					</span>
				)}
				<span className={styles.event}>
					{onPatch ? (
						<EditableText
							text={entry.event}
							entryId={entry.id}
							field="event"
							label={t('事件')}
							onSave={onPatch}
							onReload={onReload}
						/>
					) : (
						entry.event
					)}
				</span>
				<span className={styles.meta}>
					{entry.status !== 'confirmed' && (
						<span className={styles.unreviewed}>{t('未核对')}</span>
					)}
					{onAskAgent && (
						<span className={`row-actions ${styles.rowActions}`}>
							<AskAgentButton onAskAgent={onAskAgent} entryId={entry.id} />
						</span>
					)}
				</span>
				{renderOccurrences?.(entry)}
			</div>
			<EntryConflicts conflict={conflict} compact />
		</li>
	)
})

/** 时间线：纵向章节轨道视图，刻度/节点在左，事件文本干净内联编辑 */
export const TimelineView = memo(function TimelineView({
	entries,
	focused,
	chapterCutoff,
	chapterOrder,
	renderOccurrences,
	onAskAgent,
	onPatch,
	onReload,
	conflictFor,
}: {
	entries: readonly BibleTimeline[]
	focused?: string
	chapterCutoff?: number
	chapterOrder?: ReadonlyMap<string, number>
	renderOccurrences?: (entry: BibleTimeline) => ReactNode
	onAskAgent?: (entryId: string) => void
	onPatch?: (
		entryId: string,
		changes: Record<string, string>,
	) => Promise<EditableSaveResult>
	onReload?: () => unknown
	conflictFor?: (entryId: string) => ConflictRenderProps | undefined
}) {
	const shown = entries.filter((entry) =>
		isWithinChapter(entry.chapterId, chapterCutoff, chapterOrder),
	)
	if (!shown.length)
		return (
			<Card>
				<EmptyState
					icon={Clock}
					title={t('这之前没有事件')}
					text={t('当前章节范围内还没有时间线索引。')}
				/>
			</Card>
		)
	return (
		<Card className={styles.card}>
			<ul className={styles.list}>
				{shown.map((entry) => (
					<TimelineRow
						key={entry.id}
						entry={entry}
						focused={focused === entry.id}
						chapterOrder={chapterOrder}
						renderOccurrences={renderOccurrences}
						onAskAgent={onAskAgent}
						onPatch={onPatch}
						onReload={onReload}
						conflict={conflictFor?.(entry.id)}
					/>
				))}
			</ul>
		</Card>
	)
})
