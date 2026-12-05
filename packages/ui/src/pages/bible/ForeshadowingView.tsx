import { ArrowRight, CircleCheck, Eye } from 'lucide-react'
import { memo, type ReactNode } from 'react'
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

const ForeshadowingRow = memo(function ForeshadowingRow({
	entry,
	focused,
	chapterCutoff,
	chapterOrder,
	renderOccurrences,
	onAskAgent,
	onPatch,
	onReload,
	conflict,
}: {
	entry: BibleForeshadowing
	focused?: boolean
	chapterCutoff?: number
	chapterOrder?: ReadonlyMap<string, number>
	renderOccurrences?: (entry: BibleForeshadowing) => ReactNode
	onAskAgent?: (entryId: string) => void
	onPatch?: (
		entryId: string,
		changes: Record<string, string>,
	) => Promise<EditableSaveResult>
	onReload?: () => unknown
	conflict?: ConflictRenderProps
}) {
	const closed =
		Boolean(entry.resolvedChapter) &&
		isWithinChapter(entry.resolvedChapter, chapterCutoff, chapterOrder)
	const resolvedLabel = chapterText(entry.resolvedChapter, chapterOrder)
	return (
		<li
			id={`bible-entry-${entry.id}`}
			data-focused={focused || undefined}
			className={styles.row}
		>
			<div className={`hover-row ${styles.body}`}>
				<span className={styles.description}>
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
			</div>
			<span className={styles.lifecycle}>
				<span className={`${styles.lifecycleStage} ${styles.planted}`}>
					<Eye aria-hidden="true" size={13} strokeWidth={1.8} />
					{t('埋于 {{chapter}}', {
						chapter: chapterText(entry.plantedChapter, chapterOrder),
					})}
				</span>
				<ArrowRight
					aria-hidden="true"
					size={13}
					strokeWidth={1.8}
					className={styles.lifecycleArrow}
				/>
				{closed ? (
					<span className={`${styles.lifecycleStage} ${styles.resolved}`}>
						<CircleCheck aria-hidden="true" size={13} strokeWidth={1.8} />
						{t('{{chapter}} 已回收', { chapter: resolvedLabel })}
					</span>
				) : entry.resolvedChapter ? (
					<span className={`${styles.lifecycleStage} ${styles.planted}`}>
						<CircleCheck aria-hidden="true" size={13} strokeWidth={1.8} />
						{t('{{chapter}} 回收', { chapter: resolvedLabel })}
					</span>
				) : (
					<span className={`${styles.lifecycleStage} ${styles.unresolved}`}>
						<Eye aria-hidden="true" size={13} strokeWidth={1.8} />
						{t('未回收')}
					</span>
				)}
			</span>
			{renderOccurrences && (
				<div className={styles.occurrences}>{renderOccurrences(entry)}</div>
			)}
			<EntryConflicts conflict={conflict} compact />
		</li>
	)
})

/** 伏笔：埋设 → 回收 生命周期行视图，未回收状态一眼可读 */
export const ForeshadowingView = memo(function ForeshadowingView({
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
	entries: readonly BibleForeshadowing[]
	focused?: string
	chapterCutoff?: number
	chapterOrder?: ReadonlyMap<string, number>
	renderOccurrences?: (entry: BibleForeshadowing) => ReactNode
	onAskAgent?: (entryId: string) => void
	onPatch?: (
		entryId: string,
		changes: Record<string, string>,
	) => Promise<EditableSaveResult>
	onReload?: () => unknown
	conflictFor?: (entryId: string) => ConflictRenderProps | undefined
}) {
	const shown = entries.filter((entry) =>
		isWithinChapter(entry.plantedChapter, chapterCutoff, chapterOrder),
	)
	if (!shown.length)
		return (
			<Card>
				<EmptyState
					icon={Eye}
					title={t('这之前还没有伏笔')}
					text={t('当前章节范围内还没有埋下的伏笔。')}
				/>
			</Card>
		)
	return (
		<Card className={styles.card}>
			<ul className={styles.list}>
				{shown.map((entry) => (
					<ForeshadowingRow
						key={entry.id}
						entry={entry}
						focused={focused === entry.id}
						chapterCutoff={chapterCutoff}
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
