import { Languages } from 'lucide-react'
import { useId, useState } from 'react'
import { Card, Chip, EmptyState } from '../../components'
import { scoped } from '../../i18n'
import styles from './BiblePage.module.css'
import type { BibleGlossary } from './bibleHelpers'
import { EditableText } from './EditableText'
import { AskAgentButton } from './EntryChips'
import { OccurrenceExpandedRow, OccurrenceToggle } from './occurrences'

const t = scoped('bible')

/**
 * 单条术语的两行：主行放字段与「原文出处」开关，
 * 展开的引文列表整行铺开，不影响主行行高。
 */
function GlossaryEntryRows({
	entry,
	focused,
	chapterOrder,
	colSpan,
	onAskAgent,
	onPatch,
}: {
	entry: BibleGlossary
	focused?: boolean
	chapterOrder?: ReadonlyMap<string, number>
	colSpan: number
	onAskAgent?: (entryId: string) => void
	onPatch?: (
		entryId: string,
		changes: Record<string, string>,
	) => Promise<boolean>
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
					{entry.status !== 'confirmed' && <Chip active>{t('候选')}</Chip>}
				</th>
				<td>
					{onPatch ? (
						<EditableText
							text={entry.pronunciation}
							entryId={entry.id}
							field="pronunciation"
							multiline={false}
							onSave={onPatch}
						/>
					) : (
						entry.pronunciation || '—'
					)}
				</td>
				<td>
					<Chip>{entry.category}</Chip>
				</td>
				<td>
					{onPatch ? (
						<EditableText
							text={entry.note}
							entryId={entry.id}
							field="note"
							multiline={false}
							onSave={onPatch}
						/>
					) : (
						entry.note || '—'
					)}
				</td>
				<td>
					<div className={styles.glossarySourceCell}>
						<OccurrenceToggle
							entry={entry}
							open={open}
							contentId={contentId}
							onToggle={() => setOpen((value) => !value)}
						/>
						{onAskAgent && (
							<span className={`row-actions ${styles.rowAskBtn}`}>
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
		</tbody>
	)
}

export function GlossaryTable({
	entries,
	focused,
	chapterOrder,
	onAskAgent,
	onPatch,
}: {
	entries: readonly BibleGlossary[]
	focused?: string
	chapterOrder?: ReadonlyMap<string, number>
	onAskAgent?: (entryId: string) => void
	onPatch?: (
		entryId: string,
		changes: Record<string, string>,
	) => Promise<boolean>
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
		<Card className={styles.glossaryCard}>
			<p className={styles.glossaryNote}>
				{t('角色名和地名只记在角色和地点条目里。')}
			</p>
			<div className={`nl-scroll-hidden ${styles.glossaryTableWrap}`}>
				<table className={styles.glossaryTable}>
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
						/>
					))}
				</table>
			</div>
		</Card>
	)
}
