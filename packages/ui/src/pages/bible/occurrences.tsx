import { ChevronDown, ChevronRight } from 'lucide-react'
import { type ReactNode, useId, useState } from 'react'
import { Collapse, SourceParagraphPopover } from '../../components'
import { formatParagraphLabel, paragraphOrdinal } from '../../format/chapter'
import { scoped } from '../../i18n'
import {
	chapterText,
	occurrenceText,
	resolveChapterOrdinal,
} from './bibleHelpers'
import styles from './occurrences.module.css'

const t = scoped('bible')

type Occurrence = {
	chapterId: string
	paragraphId: string
	quote?: string
}

type OccurrenceProps = {
	entry: unknown
	chapterOrder?: ReadonlyMap<string, number>
	workId?: string
	highlightTerms?: readonly string[]
	/** 整组区的节头（侧栏「出现位置」SectionLabel）：与全部展开开关同一行 */
	header?: ReactNode
}

function sourceRef(value: unknown): Occurrence | undefined {
	if (!value || typeof value !== 'object') return undefined
	const record = value as Record<string, unknown>
	if (
		typeof record.chapterId !== 'string' ||
		typeof record.paragraphId !== 'string'
	)
		return undefined
	return {
		chapterId: record.chapterId,
		paragraphId: record.paragraphId,
		quote: typeof record.quote === 'string' ? record.quote : undefined,
	}
}

function refList(
	entry: unknown,
	key: 'evidence' | 'occurrences',
): Occurrence[] {
	if (!entry || typeof entry !== 'object' || !(key in entry)) return []
	const list = (entry as Record<string, unknown>)[key]
	if (!Array.isArray(list)) return []
	return list.flatMap((item) => {
		const ref = sourceRef(item)
		return ref ? [ref] : []
	})
}

/** evidence 与 occurrences 同形状（evidence 常缺 quote）：按 章+段 去重，
 *  再按章节顺序/段序排好，保证首个章组就是首次出场附近。 */
function occurrencesOfEntry(
	entry: unknown,
	chapterOrder?: ReadonlyMap<string, number>,
): Occurrence[] {
	const merged = [
		...refList(entry, 'evidence'),
		...refList(entry, 'occurrences'),
	]
	const deduped = new Map<string, Occurrence>()
	for (const ref of merged) {
		const key = `${ref.chapterId}/${ref.paragraphId}`
		const existing = deduped.get(key)
		deduped.set(key, {
			chapterId: ref.chapterId,
			paragraphId: ref.paragraphId,
			quote: existing?.quote ?? ref.quote,
		})
	}
	return [...deduped.values()].sort((left, right) => {
		const leftChapter =
			resolveChapterOrdinal(left.chapterId, chapterOrder) ??
			Number.MAX_SAFE_INTEGER
		const rightChapter =
			resolveChapterOrdinal(right.chapterId, chapterOrder) ??
			Number.MAX_SAFE_INTEGER
		if (leftChapter !== rightChapter) return leftChapter - rightChapter
		if (left.chapterId !== right.chapterId)
			return left.chapterId.localeCompare(right.chapterId)
		const leftParagraph =
			paragraphOrdinal(left.paragraphId) ?? Number.MAX_SAFE_INTEGER
		const rightParagraph =
			paragraphOrdinal(right.paragraphId) ?? Number.MAX_SAFE_INTEGER
		if (leftParagraph !== rightParagraph) return leftParagraph - rightParagraph
		return left.paragraphId.localeCompare(right.paragraphId)
	})
}

function groupedOccurrences(
	occurrences: readonly Occurrence[],
	chapterOrder?: ReadonlyMap<string, number>,
): { chapterId: string; label: string; items: Occurrence[] }[] {
	const groups: { chapterId: string; label: string; items: Occurrence[] }[] = []
	for (const ref of occurrences) {
		const current = groups.at(-1)
		if (current?.chapterId === ref.chapterId) {
			current.items.push(ref)
			continue
		}
		const inCurrentWork = !chapterOrder?.size || chapterOrder.has(ref.chapterId)
		const baseLabel =
			chapterText(ref.chapterId, chapterOrder) || t('未命名章节')
		groups.push({
			chapterId: ref.chapterId,
			label: inCurrentWork ? baseLabel : `${t('前卷')} · ${baseLabel}`,
			items: [ref],
		})
	}
	return groups
}

/** 单行出处：36px 段落行按钮，workId 可用时点击锚定原文浮层。 */
function OccurrenceRow({
	refValue,
	chapterOrder,
	chapterLabel,
	workId,
	highlightTerms,
}: {
	refValue: Occurrence
	chapterOrder?: ReadonlyMap<string, number>
	/** 卷限定章节标签（前卷 · 第 N 章）：与分组标题同源 */
	chapterLabel?: string
	workId?: string
	highlightTerms?: readonly string[]
}) {
	const [open, setOpen] = useState(false)
	const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null)
	const paragraph = formatParagraphLabel(refValue.paragraphId)
	const label =
		paragraph ||
		occurrenceText(refValue.chapterId, refValue.paragraphId, chapterOrder) ||
		t('原文段落')
	const row = (
		<>
			<span className={styles.rowLabel}>{label}</span>
			<span className={styles.rowQuote}>{refValue.quote}</span>
			{workId ? (
				<ChevronRight
					className={styles.rowChevron}
					aria-hidden="true"
					size={14}
					strokeWidth={1.8}
				/>
			) : null}
		</>
	)
	const hasQuote = Boolean(refValue.quote?.trim())
	return (
		<li className={styles.item} data-compact={hasQuote ? undefined : 'true'}>
			{workId ? (
				<button
					type="button"
					className={styles.row}
					onClick={(event) => {
						setAnchorEl(event.currentTarget)
						setOpen(true)
					}}
				>
					{row}
				</button>
			) : (
				<div className={styles.rowStatic}>{row}</div>
			)}
			{workId && open ? (
				<SourceParagraphPopover
					workId={workId}
					chapterId={refValue.chapterId}
					paragraphId={refValue.paragraphId}
					chapterLabel={
						chapterLabel ??
						(chapterText(refValue.chapterId, chapterOrder) || undefined)
					}
					fallbackQuote={refValue.quote}
					highlightTerms={highlightTerms}
					open={open}
					onClose={() => setOpen(false)}
					anchorEl={anchorEl}
				/>
			) : null}
		</li>
	)
}

function OccurrenceRows({
	items,
	chapterOrder,
	chapterLabel,
	workId,
	highlightTerms,
}: {
	items: readonly Occurrence[]
	chapterOrder?: ReadonlyMap<string, number>
	chapterLabel?: string
	workId?: string
	highlightTerms?: readonly string[]
}) {
	return (
		<ul className={styles.list}>
			{items.map((ref) => (
				<OccurrenceRow
					key={`${ref.chapterId}/${ref.paragraphId}`}
					refValue={ref}
					chapterOrder={chapterOrder}
					chapterLabel={chapterLabel}
					workId={workId}
					highlightTerms={highlightTerms}
				/>
			))}
		</ul>
	)
}

function OccurrenceGroup({
	group,
	open,
	onToggle,
	chapterOrder,
	workId,
	highlightTerms,
}: {
	group: { chapterId: string; label: string; items: Occurrence[] }
	open: boolean
	onToggle: () => void
	chapterOrder?: ReadonlyMap<string, number>
	workId?: string
	highlightTerms?: readonly string[]
}) {
	const id = useId()
	return (
		<section className={styles.group}>
			<button
				type="button"
				className={styles.groupToggle}
				aria-expanded={open}
				aria-controls={id}
				onClick={onToggle}
			>
				<ChevronDown
					className={styles.groupChevron}
					data-open={open ? 'true' : 'false'}
					aria-hidden="true"
					size={14}
					strokeWidth={1.8}
				/>
				<span className={styles.groupLabel}>{group.label}</span>
				<span className={styles.groupCount}>
					{t('{{count}} 处', { count: group.items.length })}
				</span>
			</button>
			<Collapse open={open}>
				<div id={id}>
					<OccurrenceRows
						items={group.items}
						chapterOrder={chapterOrder}
						chapterLabel={group.label}
						workId={workId}
						highlightTerms={highlightTerms}
					/>
				</div>
			</Collapse>
		</section>
	)
}

/** 平铺出现位置展开区：表格整行铺开用，与分组的行/浮层完全相同。 */
export function OccurrenceList({
	entry,
	chapterOrder,
	workId,
	highlightTerms,
}: OccurrenceProps) {
	const occurrences = occurrencesOfEntry(entry, chapterOrder)
	if (!occurrences.length)
		return <p className={styles.muted}>{t('暂无原文匹配')}</p>
	return (
		<OccurrenceRows
			items={occurrences}
			chapterOrder={chapterOrder}
			workId={workId}
			highlightTerms={highlightTerms}
		/>
	)
}

/** 分章折叠出现位置：首章默认展开；>1 章组时提供全部展开/收起。 */
export function Occurrences({
	entry,
	chapterOrder,
	workId,
	highlightTerms,
	header,
}: OccurrenceProps) {
	const occurrences = occurrencesOfEntry(entry, chapterOrder)
	const groups = groupedOccurrences(occurrences, chapterOrder)
	const groupKey = groups.map((group) => group.chapterId).join('|')
	const [openState, setOpenState] = useState(() => ({
		key: groupKey,
		openMap: Object.fromEntries(
			groups.map((group, index) => [group.chapterId, index === 0]),
		),
	}))
	const openMap =
		openState.key === groupKey
			? openState.openMap
			: Object.fromEntries(
					groups.map((group, index) => [group.chapterId, index === 0]),
				)
	if (!occurrences.length) return null
	const allOpen = groups.every((group) => openMap[group.chapterId])
	const setAll = (value: boolean) =>
		setOpenState({
			key: groupKey,
			openMap: Object.fromEntries(
				groups.map((group) => [group.chapterId, value]),
			),
		})
	return (
		<div className={styles.root}>
			{header || groups.length > 1 ? (
				<div className={styles.headRow}>
					{header}
					{groups.length > 1 ? (
						<button
							type="button"
							className={styles.allToggle}
							onClick={() => setAll(!allOpen)}
						>
							{allOpen ? t('全部收起') : t('全部展开')}
						</button>
					) : null}
				</div>
			) : null}
			{groups.map((group) => (
				<OccurrenceGroup
					key={group.chapterId}
					group={group}
					open={openMap[group.chapterId] ?? false}
					onToggle={() =>
						setOpenState((current) => {
							const map = current.key === groupKey ? current.openMap : openMap
							return {
								key: groupKey,
								openMap: {
									...map,
									[group.chapterId]: !(map[group.chapterId] ?? false),
								},
							}
						})
					}
					chapterOrder={chapterOrder}
					workId={workId}
					highlightTerms={highlightTerms}
				/>
			))}
		</div>
	)
}

/**
 * 术语表用出现位置开关：安静计数 chip；展开内容由下一行整行铺开。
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
	if (count === 0) return null
	return (
		<button
			type="button"
			className={`tabular-nums ${styles.countChip}`}
			aria-expanded={open}
			aria-controls={contentId}
			title={t('{{count}} 处', { count })}
			onClick={onToggle}
		>
			{count}
		</button>
	)
}

/** 展开的出现位置整行（colSpan 铺满表格宽度）；未展开时不渲染。 */
export function OccurrenceExpandedRow({
	entry,
	open,
	contentId,
	chapterOrder,
	workId,
	highlightTerms,
	colSpan,
}: OccurrenceProps & { open: boolean; contentId: string; colSpan: number }) {
	if (!open) return null
	return (
		<tr className={styles.expandedRow}>
			<td colSpan={colSpan} className={styles.expandedContent}>
				<div id={contentId}>
					<OccurrenceList
						entry={entry}
						chapterOrder={chapterOrder}
						workId={workId}
						highlightTerms={highlightTerms}
					/>
				</div>
			</td>
		</tr>
	)
}
