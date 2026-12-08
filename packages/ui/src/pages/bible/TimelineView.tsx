import { Clock } from 'lucide-react'
import { memo, type ReactNode, useId } from 'react'
import { Card, EmptyState } from '../../components'
import { scoped } from '../../i18n'
import type { ConflictRenderProps } from './BibleProjectionView'
import {
	type BibleTimeline,
	chapterText,
	isWithinChapter,
	resolveChapterOrdinal,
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
	renderOccurrences,
	onAskAgent,
	onPatch,
	onReload,
	conflict,
}: {
	entry: BibleTimeline
	focused?: boolean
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
			<span className={styles.bullet} aria-hidden="true" />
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
				{onAskAgent && (
					<span className={`row-actions ${styles.rowActions}`}>
						<AskAgentButton onAskAgent={onAskAgent} entryId={entry.id} />
					</span>
				)}
				{renderOccurrences?.(entry)}
			</div>
			<EntryConflicts conflict={conflict} compact />
		</li>
	)
})

/** 时间线：满宽视图，左 200px 吸顶章节迷你图 + 右侧按章分组的事件列表 */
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
	workId?: string
}) {
	const mapId = useId()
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

	// 按章节分组：保序（章节序号升序，序号缺失的排尾）
	const groups = new Map<string, BibleTimeline[]>()
	for (const entry of shown) {
		const list = groups.get(entry.chapterId) ?? []
		list.push(entry)
		groups.set(entry.chapterId, list)
	}
	const sortedGroups = [...groups.entries()].sort(([a], [b]) => {
		// 前卷（不在本卷章节表）排在本卷章节之前，组内保持序号升序
		const aPrev = Boolean(chapterOrder?.size) && !chapterOrder?.has(a)
		const bPrev = Boolean(chapterOrder?.size) && !chapterOrder?.has(b)
		if (aPrev !== bPrev) return aPrev ? -1 : 1
		const oa = resolveChapterOrdinal(a, chapterOrder) ?? Number.MAX_SAFE_INTEGER
		const ob = resolveChapterOrdinal(b, chapterOrder) ?? Number.MAX_SAFE_INTEGER
		return oa - ob
	})

	const chapterHeading = (chapterId: string) => {
		const label = chapterText(chapterId, chapterOrder)
		if (!chapterOrder?.size || chapterOrder.has(chapterId)) return label
		return `${t('前卷')} · ${label}`
	}
	const scrollToGroup = (chapterId: string) => {
		document
			.getElementById(`${mapId}-group-${chapterId}`)
			?.scrollIntoView({ block: 'start', behavior: 'smooth' })
	}

	return (
		<div className={styles.card}>
			<div className={styles.layout}>
				<nav className={styles.map} aria-label={t('章节导航')}>
					<ul className={styles.mapList}>
						{sortedGroups.map(([chapterId, items]) => {
							const chapterActive = items.some((entry) => entry.id === focused)
							return (
								<li key={chapterId}>
									<button
										type="button"
										className={styles.mapItem}
										data-active={chapterActive || undefined}
										onClick={() => scrollToGroup(chapterId)}
									>
										<span className={styles.mapChapter}>
											{chapterHeading(chapterId)}
										</span>
										{items.length > 1 && (
											<span className="tabular-nums">{items.length}</span>
										)}
									</button>
								</li>
							)
						})}
					</ul>
				</nav>
				<div className={styles.chapters}>
					{sortedGroups.map(([chapterId, items]) => (
						<section
							key={chapterId}
							id={`${mapId}-group-${chapterId}`}
							className={styles.chapterGroup}
							aria-label={chapterHeading(chapterId)}
						>
							<h3 className={styles.chapterHead}>
								{chapterHeading(chapterId)}
							</h3>
							<ul className={styles.list}>
								{items.map((entry) => (
									<TimelineRow
										key={entry.id}
										entry={entry}
										focused={focused === entry.id}
										renderOccurrences={renderOccurrences}
										onAskAgent={onAskAgent}
										onPatch={onPatch}
										onReload={onReload}
										conflict={conflictFor?.(entry.id)}
									/>
								))}
							</ul>
						</section>
					))}
				</div>
			</div>
		</div>
	)
})
