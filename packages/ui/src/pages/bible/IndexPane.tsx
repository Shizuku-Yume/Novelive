import { Check, RotateCcw, Search } from 'lucide-react'
import { type CSSProperties, memo, useEffect, useRef } from 'react'
import { CompactSelect, ScrollArea, Tooltip } from '../../components'
import { scoped } from '../../i18n'
import styles from './BiblePage.module.css'
import { coverGradientVar } from './bibleHelpers'
import type { IndexRow } from './useBibleProjection'

const t = scoped('bible')

/** 索引行头像：有基准肖像图用真图，否则用散列渐变 + 首字符字母徽标——永不渲染一排相同的线框 User 图标 */
function IndexAvatar({
	row,
	portraitUrl,
}: {
	row: IndexRow
	portraitUrl?: string
}) {
	const style = {
		'--avatar-bg': coverGradientVar(row.avatarEntryId ?? row.id),
	} as CSSProperties
	const initial = (row.title.trim().charAt(0) || '·').toUpperCase()
	return (
		<span className={styles.indexAvatar} style={style} aria-hidden="true">
			{portraitUrl ? (
				<img src={portraitUrl} alt="" decoding="async" loading="lazy" />
			) : (
				initial
			)}
		</span>
	)
}

/** 单行索引行（React.memo）：标题 / 次行 / 状态。
 *  未核对是默认底色不再渲染徽章；已确认留 12px 安静对勾；只有冲突出警示标签。 */
const IndexRowButton = memo(function IndexRowButton({
	row,
	active,
	portraitUrl,
	onSelect,
}: {
	row: IndexRow
	active: boolean
	portraitUrl?: string
	onSelect: (row: IndexRow) => void
}) {
	return (
		<button
			type="button"
			className={styles.indexRow}
			data-testid="bible-index-row"
			data-entry-id={row.id}
			data-category={row.category}
			data-unreviewed={row.status === 'candidate' ? 'true' : undefined}
			data-conflict={row.status === 'conflict' ? 'true' : undefined}
			data-active={active ? 'true' : undefined}
			aria-current={active || undefined}
			onClick={() => onSelect(row)}
		>
			<IndexAvatar row={row} portraitUrl={portraitUrl} />
			<span className={styles.indexRowBody}>
				<span className={styles.indexRowTitle}>{row.title}</span>
				{row.subtitle && (
					<span className={styles.indexRowSub}>{row.subtitle}</span>
				)}
			</span>
			{row.status === 'conflict' ? (
				<span className={`${styles.indexTag} ${styles.indexTagConflict}`}>
					{t('冲突')}
				</span>
			) : row.status === 'confirmed' ? (
				<span className={styles.indexCheck} title={t('已确认')}>
					<Check aria-hidden="true" size={12} strokeWidth={2} />
				</span>
			) : null}
		</button>
	)
})

function IndexGroup({
	label,
	rows,
	activeId,
	portraitUrlOf,
	onSelect,
}: {
	label?: string
	rows: readonly IndexRow[]
	activeId: string
	portraitUrlOf: (row: IndexRow) => string | undefined
	onSelect: (row: IndexRow) => void
}) {
	if (!rows.length) return null
	return (
		<div>
			{label && (
				<div className={`label-caps-zh ${styles.indexGroupLabel}`}>{label}</div>
			)}
			{rows.map((row) => (
				<IndexRowButton
					key={`${row.category}/${row.id}`}
					row={row}
					active={activeId === row.id}
					portraitUrl={portraitUrlOf(row)}
					onSelect={onSelect}
				/>
			))}
		</div>
	)
}

/**
 * 264px 索引面板：搜索（`/` 聚焦）、冲突 → 主要 → 其他分组、
 * 章节截止紧凑下拉钉在底部。滚动区独立，不污染主档案滚动。
 */
export function IndexPane({
	groups,
	activeId,
	searchQuery,
	onSearchChange,
	chapterCutoff,
	totalChapters,
	manualCutoff,
	onCutoffChange,
	onResetCutoff,
	portraitUrlOf,
	onSelect,
}: {
	groups: {
		conflicts: readonly IndexRow[]
		primary: readonly IndexRow[]
		other: readonly IndexRow[]
	}
	activeId: string
	searchQuery: string
	onSearchChange: (query: string) => void
	chapterCutoff: number
	totalChapters: number
	manualCutoff: boolean
	onCutoffChange: (value: number) => void
	onResetCutoff: () => void
	portraitUrlOf: (row: IndexRow) => string | undefined
	onSelect: (row: IndexRow) => void
}) {
	const searchRef = useRef<HTMLInputElement | null>(null)

	// `/` 聚焦搜索框：输入态（input/textarea/contenteditable）内不劫持
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== '/') return
			const target = event.target as HTMLElement | null
			if (
				target &&
				(target.tagName === 'INPUT' ||
					target.tagName === 'TEXTAREA' ||
					target.isContentEditable)
			)
				return
			if (event.metaKey || event.ctrlKey || event.altKey) return
			event.preventDefault()
			searchRef.current?.focus()
			searchRef.current?.select()
		}
		window.addEventListener('keydown', onKey)
		return () => window.removeEventListener('keydown', onKey)
	}, [])

	const empty =
		!groups.conflicts.length && !groups.primary.length && !groups.other.length

	// 只有一个分组可显示时隐藏「其他」组头：冲突/主要/其他三段并存才需要标签
	const visibleGroups = [
		groups.conflicts.length ? ('conflicts' as const) : null,
		groups.primary.length ? ('primary' as const) : null,
		groups.other.length ? ('other' as const) : null,
	].filter(Boolean)
	const singleGroup = visibleGroups.length === 1

	const cutoffOptions = Array.from({ length: totalChapters }, (_, index) => ({
		value: String(index + 1),
		label: t('显示到 第 {{chapter}} 章', { chapter: index + 1 }),
	}))

	return (
		<aside className={styles.indexPane} data-testid="bible-index">
			<div className={styles.indexSearch}>
				<div className={styles.indexSearchBox}>
					<Search
						aria-hidden="true"
						size={14}
						strokeWidth={1.8}
						className={styles.indexSearchIcon}
					/>
					<input
						ref={searchRef}
						data-testid="bible-search"
						className="nl-input"
						type="search"
						value={searchQuery}
						placeholder={t('搜索条目…')}
						aria-label={t('搜索条目')}
						onChange={(event) => onSearchChange(event.target.value)}
					/>
				</div>
			</div>
			<ScrollArea className={styles.indexScroll}>
				<div className={styles.indexGroups}>
					{empty ? (
						<p className={styles.indexEmpty}>
							{searchQuery ? t('没有匹配的条目') : t('暂无条目')}
						</p>
					) : (
						<>
							<IndexGroup
								label={singleGroup ? undefined : t('存在冲突')}
								rows={groups.conflicts}
								activeId={activeId}
								portraitUrlOf={portraitUrlOf}
								onSelect={onSelect}
							/>
							<IndexGroup
								label={singleGroup ? undefined : t('主要角色')}
								rows={groups.primary}
								activeId={activeId}
								portraitUrlOf={portraitUrlOf}
								onSelect={onSelect}
							/>
							<IndexGroup
								label={
									singleGroup
										? undefined
										: groups.primary.length
											? t('其他角色')
											: t('其他')
								}
								rows={groups.other}
								activeId={activeId}
								portraitUrlOf={portraitUrlOf}
								onSelect={onSelect}
							/>
						</>
					)}
				</div>
			</ScrollArea>
			<div className={styles.indexFooter}>
				<Tooltip
					text={t(
						'只显示截至所选章节的设定；模型写第 N 章时也只会拿到这些设定',
					)}
				>
					<CompactSelect
						aria-label={t('显示到的章节')}
						className={styles.indexCutoffSelect}
						value={String(chapterCutoff)}
						onChange={(value) => onCutoffChange(Number(value))}
						options={cutoffOptions}
					/>
				</Tooltip>
				{manualCutoff && (
					<button
						type="button"
						className={styles.indexCutoffReset}
						aria-label={t('重置为最新章')}
						title={t('重置为最新章')}
						onClick={onResetCutoff}
					>
						<RotateCcw aria-hidden="true" size={12} strokeWidth={1.8} />
					</button>
				)}
			</div>
		</aside>
	)
}
