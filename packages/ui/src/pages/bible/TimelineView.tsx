import { Clock } from 'lucide-react'
import type { ReactNode } from 'react'
import { Card, Chip, EmptyState } from '../../components'
import { scoped } from '../../i18n'
import styles from './BiblePage.module.css'
import {
	type BibleTimeline,
	chapterText,
	isWithinChapter,
} from './bibleHelpers'
import { EditableText } from './EditableText'
import { AskAgentButton } from './EntryChips'

const t = scoped('bible')

export function TimelineView({
	entries,
	focused,
	chapterCutoff,
	chapterOrder,
	renderOccurrences,
	onAskAgent,
	onPatch,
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
	) => Promise<boolean>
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
		<Card className={styles.listCard}>
			<ul className={styles.listReset}>
				{shown.map((entry) => (
					<li
						key={entry.id}
						id={`bible-entry-${entry.id}`}
						data-focused={focused === entry.id || undefined}
						className={styles.listRowDivider}
					>
						<div className={`hover-row ${styles.listRow}`}>
							<Clock
								aria-hidden="true"
								size={15}
								strokeWidth={1.8}
								className={styles.foreshadowIcon}
							/>
							{entry.storyTime && (
								<span
									className={`label-caps label-caps-zh ${styles.timelineTime}`}
								>
									{onPatch ? (
										<EditableText
											text={entry.storyTime}
											entryId={entry.id}
											field="storyTime"
											multiline={false}
											onSave={onPatch}
										/>
									) : (
										entry.storyTime
									)}
								</span>
							)}
							<span className={styles.listRowMain}>
								{onPatch ? (
									<EditableText
										text={entry.event}
										entryId={entry.id}
										field="event"
										onSave={onPatch}
									/>
								) : (
									entry.event
								)}
							</span>
							<Chip>{chapterText(entry.chapterId, chapterOrder)}</Chip>
							{entry.status !== 'confirmed' && <Chip active>{t('候选')}</Chip>}
							{onAskAgent && (
								<span className={`row-actions ${styles.rowAskBtn}`}>
									<AskAgentButton onAskAgent={onAskAgent} entryId={entry.id} />
								</span>
							)}
						</div>
						{renderOccurrences?.(entry)}
					</li>
				))}
			</ul>
		</Card>
	)
}
