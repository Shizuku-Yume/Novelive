import { CircleCheck, Eye } from 'lucide-react'
import type { ReactNode } from 'react'
import { Card, Chip, EmptyState } from '../../components'
import { scoped } from '../../i18n'
import styles from './BiblePage.module.css'
import {
	type BibleForeshadowing,
	chapterText,
	isWithinChapter,
} from './bibleHelpers'
import { AskAgentButton } from './sharedChips'

const t = scoped('bible')

export function ForeshadowingView({
	entries,
	focused,
	chapterCutoff,
	chapterOrder,
	renderOccurrences,
	onAskAgent,
}: {
	entries: readonly BibleForeshadowing[]
	focused?: string
	chapterCutoff?: number
	chapterOrder?: ReadonlyMap<string, number>
	renderOccurrences?: (entry: BibleForeshadowing) => ReactNode
	onAskAgent?: (entryId: string) => void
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
		<Card className={styles.listCard}>
			<ul className={styles.listReset}>
				{shown.map((entry) => {
					const closed =
						Boolean(entry.resolvedChapter) &&
						isWithinChapter(entry.resolvedChapter, chapterCutoff, chapterOrder)
					const resolved = chapterText(entry.resolvedChapter, chapterOrder)
					const meta = entry.resolvedChapter
						? closed
							? t('{{chapter}} 已回收', { chapter: resolved })
							: t('{{chapter}} 回收', { chapter: resolved })
						: t('仍开着')
					const Icon = closed ? CircleCheck : Eye
					return (
						<li
							key={entry.id}
							id={`bible-entry-${entry.id}`}
							data-focused={focused === entry.id || undefined}
							className={styles.listRowDivider}
						>
							<div className={`hover-row ${styles.listRow}`}>
								<Icon
									aria-hidden="true"
									size={15}
									strokeWidth={1.8}
									className={
										closed
											? styles.foreshadowIconResolved
											: styles.foreshadowIcon
									}
								/>
								<span className={styles.listRowMain}>{entry.description}</span>
								<span className={styles.listRowMeta}>
									{t('埋于 {{chapter}}', {
										chapter: chapterText(entry.plantedChapter, chapterOrder),
									})}
									{' · '}
									{meta}
								</span>
								{entry.status !== 'confirmed' && (
									<Chip active>{t('候选')}</Chip>
								)}
								{onAskAgent && (
									<span className={`row-actions ${styles.rowAskBtn}`}>
										<AskAgentButton
											onAskAgent={onAskAgent}
											entryId={entry.id}
										/>
									</span>
								)}
							</div>
							{renderOccurrences?.(entry)}
						</li>
					)
				})}
			</ul>
		</Card>
	)
}
