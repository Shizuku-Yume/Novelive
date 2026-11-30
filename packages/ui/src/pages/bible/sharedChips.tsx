import { ChevronDown, Sparkles } from 'lucide-react'
import { useId, useState } from 'react'
import { Chip, Collapse, IconButton, Tooltip } from '../../components'
import { scoped } from '../../i18n'
import styles from './BiblePage.module.css'
import {
	type BibleChange,
	chapterText,
	entryLayer,
	isWithinChapter,
} from './bibleHelpers'
import { StructuredValue } from './StructuredValue'
import { labelFor } from './valueFormat'

const t = scoped('bible')

const otherFieldOmit = [
	'id',
	'status',
	'occurrences',
	'conflict',
	'layer',
	'scope',
	'path',
] as const

/** 未被策展处理的开放键统一收进默认折叠的「其他信息」 */
export function OtherFields({
	entry,
	omit = [],
	chapterOrder,
	characters,
}: {
	entry: Record<string, unknown>
	omit?: readonly string[]
	chapterOrder?: ReadonlyMap<string, number>
	characters?: readonly { id: string; name: string }[]
}) {
	const hidden = [...otherFieldOmit, ...omit]
	const items = Object.entries(entry).filter(
		([key, value]) => !hidden.includes(key) && value !== undefined,
	)
	if (!items.length) return null
	return (
		<OtherFieldsDisclosure
			items={items}
			chapterOrder={chapterOrder}
			characters={characters}
		/>
	)
}

function OtherFieldsDisclosure({
	items,
	chapterOrder,
	characters,
}: {
	items: [string, unknown][]
	chapterOrder?: ReadonlyMap<string, number>
	characters?: readonly { id: string; name: string }[]
}) {
	const [open, setOpen] = useState(false)
	const id = useId()
	return (
		<div className={styles.otherInfo}>
			<button
				type="button"
				className={styles.otherInfoToggle}
				aria-expanded={open}
				aria-controls={id}
				onClick={() => setOpen((value) => !value)}
			>
				<ChevronDown
					aria-hidden="true"
					size={14}
					strokeWidth={1.8}
					className="nl-chevron"
					data-open={open ? 'true' : 'false'}
				/>
				{t('其他信息')}
			</button>
			<Collapse open={open}>
				<dl id={id} className={styles.fields}>
					{items.map(([key, value]) => (
						<div
							key={key}
							className={
								Array.isArray(value) ||
								(value !== null && typeof value === 'object')
									? styles.fieldWide
									: undefined
							}
						>
							<dt>{labelFor(key)}</dt>
							<dd>
								<StructuredValue
									value={value}
									ctx={{ key, chapterOrder, characters }}
								/>
							</dd>
						</div>
					))}
				</dl>
			</Collapse>
		</div>
	)
}

/** 状态标记统一约定：候选需要处理用强调，已确认安静展示 */
export function StatusChip({ status }: { status: string }) {
	if (status === 'confirmed') return <Chip>{t('已确认')}</Chip>
	return <Chip active>{t('候选')}</Chip>
}

/** 唯一的问 Agent 入口：卡片头部常显，列表行内由 row-actions 悬停露出 */
export function AskAgentButton({
	onAskAgent,
	entryId,
}: {
	onAskAgent: ((entryId: string) => void) | undefined
	entryId: string
}) {
	if (!onAskAgent) return null
	return (
		<IconButton
			icon={Sparkles}
			label={t('问 Agent 修改')}
			size={28}
			onClick={() => onAskAgent(entryId)}
		/>
	)
}

/** 来源层级标记：系列 / 卷 / 作品（下级同名条目整条覆盖上级） */
export function LayerChip({ entry }: { entry: unknown }) {
	const layer = entryLayer(entry)
	if (layer === undefined) return null
	const label =
		layer === 'series' ? t('系列') : layer === 'volume' ? t('卷') : t('作品')
	return (
		<Tooltip text={t('下级同名条目会整条覆盖这一条')}>
			<Chip>{label}</Chip>
		</Tooltip>
	)
}

function changeRows(
	list: readonly BibleChange[],
	chapterCutoff: number | undefined,
	chapterOrder: ReadonlyMap<string, number> | undefined,
) {
	const seen = new Map<string, number>()
	return list.map((change) => {
		const base = `${change.chapterId}-${change.field}-${change.value}`
		const count = (seen.get(base) ?? 0) + 1
		seen.set(base, count)
		return (
			<div key={`${base}-${count}`} className={styles.changeRow}>
				<Chip
					active={isWithinChapter(
						change.chapterId,
						chapterCutoff,
						chapterOrder,
					)}
				>
					{chapterText(change.chapterId, chapterOrder)}
				</Chip>
				<span className={styles.changeField}>{labelFor(change.field)}</span>
				<strong>{change.value}</strong>
			</div>
		)
	})
}

/** 设定变化列表；从第 3 条起平滑折叠 */
export function ChangeList({
	changes,
	chapterCutoff,
	chapterOrder,
}: {
	changes?: readonly BibleChange[]
	chapterCutoff?: number
	chapterOrder?: ReadonlyMap<string, number>
}) {
	const [open, setOpen] = useState(false)
	if (!changes?.length) return null
	const head = changes.slice(0, 2)
	const tail = changes.slice(2)
	return (
		<>
			<div className={styles.changeList}>
				{changeRows(head, chapterCutoff, chapterOrder)}
			</div>
			{tail.length > 0 && (
				<>
					<Collapse open={open}>
						<div className={styles.changeList}>
							{changeRows(tail, chapterCutoff, chapterOrder)}
						</div>
					</Collapse>
					<button
						type="button"
						className={styles.collapseToggle}
						aria-expanded={open}
						onClick={() => setOpen((value) => !value)}
					>
						<ChevronDown
							aria-hidden="true"
							size={14}
							strokeWidth={1.8}
							className="nl-chevron"
							data-open={open ? 'true' : 'false'}
						/>
						{open
							? t('收起')
							: t('还有 {{count}} 条变化', { count: tail.length })}
					</button>
				</>
			)}
		</>
	)
}

/** 超过约 4 行的长描述：默认夹住，给出 展开/收起 开关 */
const clampThreshold = 160

export function ClampedText({
	text,
	className,
}: {
	text: string
	className?: string
}) {
	const [expanded, setExpanded] = useState(false)
	const long =
		text.length > clampThreshold || text.trim().split('\n').length > 4
	const classes = [className, long && !expanded && styles.clamped]
		.filter(Boolean)
		.join(' ')
	return (
		<div className={styles.clampWrap}>
			<p className={classes}>{text}</p>
			{long && (
				<button
					type="button"
					className={styles.clampToggle}
					aria-expanded={expanded}
					onClick={() => setExpanded((value) => !value)}
				>
					{expanded ? t('收起') : t('展开')}
				</button>
			)}
		</div>
	)
}
