import { useId, useState } from 'react'
import { Collapse } from '../../components'
import { scoped } from '../../i18n'
import { occurrenceText } from './bibleHelpers'
import styles from './occurrences.module.css'

const t = scoped('bible')

type Occurrence = {
	chapterId: string
	paragraphId: string
	quote: string
}

function occurrencesOfEntry(entry: unknown): Occurrence[] {
	if (!entry || typeof entry !== 'object' || !('occurrences' in entry))
		return []
	const list = entry.occurrences
	return Array.isArray(list) ? (list as Occurrence[]) : []
}

/** 出现位置展开区：只渲染展开内容，供整行跨列铺开（术语表）等容器使用 */
export function OccurrenceList({
	entry,
	chapterOrder,
}: {
	entry: unknown
	chapterOrder?: ReadonlyMap<string, number>
}) {
	const occurrences = occurrencesOfEntry(entry)
	if (!occurrences.length)
		return <p className={styles.muted}>{t('暂无原文匹配')}</p>
	return (
		<ul className={styles.list}>
			{occurrences.map(({ chapterId, paragraphId, quote }) => (
				<li key={`${chapterId}/${paragraphId}`} className={styles.item}>
					<strong>
						{occurrenceText(chapterId, paragraphId, chapterOrder)}
					</strong>
					<p>{quote}</p>
				</li>
			))}
		</ul>
	)
}

/** 出现位置折叠区：行内就地展开（卡片等宽容器用；窄表格请用 OccurrenceRow） */
export function Occurrences({
	entry,
	chapterOrder,
}: {
	entry: unknown
	chapterOrder?: ReadonlyMap<string, number>
}) {
	const [open, setOpen] = useState(false)
	const id = useId()
	const count = occurrencesOfEntry(entry).length
	return (
		<div>
			<button
				type="button"
				className={styles.disclosure}
				aria-expanded={open}
				aria-controls={id}
				onClick={() => setOpen((value) => !value)}
			>
				{t('出现位置（{{length}}）', { length: count })}
			</button>
			<Collapse open={open}>
				<div id={id}>
					<OccurrenceList entry={entry} chapterOrder={chapterOrder} />
				</div>
			</Collapse>
		</div>
	)
}

/**
 * 术语表用出现位置开关：放进「原文出处」单元格。
 * 展开的内容由 GlossaryEntryRows 在表格下一行整行铺开，
 * 行高不会被引文撑爆。
 */
export function OccurrenceToggle({
	entry,
	open,
	contentId,
	onToggle,
}: {
	entry: unknown
	open: boolean
	contentId: string
	onToggle: () => void
}) {
	const count = occurrencesOfEntry(entry).length
	return (
		<button
			type="button"
			className={styles.disclosure}
			aria-expanded={open}
			aria-controls={contentId}
			onClick={onToggle}
		>
			{t('出现位置（{{length}}）', { length: count })}
		</button>
	)
}

/**
 * 展开的出现位置整行（colSpan 铺满表格宽度）；未展开时不渲染。
 */
export function OccurrenceExpandedRow({
	entry,
	open,
	contentId,
	chapterOrder,
	colSpan,
}: {
	entry: unknown
	open: boolean
	contentId: string
	chapterOrder?: ReadonlyMap<string, number>
	colSpan: number
}) {
	if (!open) return null
	return (
		<tr className={styles.expandedRow}>
			<td colSpan={colSpan} className={styles.expandedContent}>
				<div id={contentId}>
					<OccurrenceList entry={entry} chapterOrder={chapterOrder} />
				</div>
			</td>
		</tr>
	)
}
