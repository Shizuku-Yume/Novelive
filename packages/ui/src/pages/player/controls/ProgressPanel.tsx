import {
	BookmarkPlus,
	ChevronLeft,
	ChevronRight,
	History,
	Pencil,
	Save,
	Trash2,
} from 'lucide-react'
import { type KeyboardEvent, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type {
	PlaybackHistory,
	SaveEntry,
	SaveSlot,
	WorkProgress,
} from '../../../../../player/src/contract'
import { manualSaveSlots } from '../../../../../player/src/contract'
import { slotKey } from '../../../../../player/src/progress'
import { ConfirmDialog } from '../../../components/Extended'
import { ErrorNotice } from '../../../components/Feedback'
import { EmptyState } from '../../../components/Page'
import { formatChapterLabel } from '../../../format/chapter'
import {
	formatErrorText,
	type HumanizedError,
	humanizeError,
} from '../../../format/errors'
import { scoped } from '../../../i18n'
import {
	type LegacySaveActions,
	LegacySavePanel,
} from './legacy-saves/LegacySavePanel'

const t = scoped('player')
const slotsPerPage = 6
const pageCount = Math.ceil(manualSaveSlots / slotsPerPage)

export interface ProgressControlsProps {
	workId: string
	progress: WorkProgress
	history: PlaybackHistory
	legacySaves?: LegacySaveActions
	onSave(slot: SaveSlot): Promise<void>
	onLoad(slot: SaveSlot): Promise<void>
	/** PLY-3：删除存档（含快速存档）。 */
	onDelete?(slot: SaveSlot): Promise<void>
	/** PLY-3：重命名存档；空字符串清除昵称。 */
	onRename?(slot: SaveSlot, label: string): Promise<void>
	onHistory(index: number): void
	onHistoryStep(direction: 'back' | 'forward'): void
}

interface HistoryChapter {
	chapterId: string
	title: string
}

export function ProgressPanel({
	view,
	workId,
	progress,
	history,
	chapters = [],
	legacySaves,
	onDelete,
	onRename,
	onSlot,
	onHistory,
	onHistoryStep,
}: ProgressControlsProps & {
	view: 'save' | 'load' | 'history'
	chapters?: readonly HistoryChapter[]
	onSlot(slot: SaveSlot): void
}) {
	const { i18n } = useTranslation()
	/** 存档时间跟随 UI 语言，精确到分（不显示秒），与运行记录格式一致 */
	const saveTimeFormatter = useMemo(
		() =>
			new Intl.DateTimeFormat(i18n.language, {
				dateStyle: 'medium',
				timeStyle: 'short',
			}),
		[i18n.language],
	)
	const formatSaveTime = (savedAt: string): string => {
		const date = new Date(savedAt)
		if (Number.isNaN(date.getTime())) return ''
		return saveTimeFormatter.format(date)
	}
	const [thumbnails, setThumbnails] = useState<Record<string, string>>({})
	const [failure, setFailure] = useState<HumanizedError>()
	const [page, setPage] = useState(0)
	// PLY-3：存档删除与重命名。删除要确认（不可撤销）；重命名就地编辑。
	const [deleteTarget, setDeleteTarget] = useState<SaveSlot | null>(null)
	const [deleting, setDeleting] = useState(false)
	const [editing, setEditing] = useState<string | null>(null)
	const [editLabel, setEditLabel] = useState('')
	const occurrences = new Map<string, number>()
	const historyEntries = history.entries.map((snapshot) => {
		const position = JSON.stringify(snapshot.position)
		const occurrence = (occurrences.get(position) ?? 0) + 1
		occurrences.set(position, occurrence)
		return { snapshot, key: `${position}-${occurrence}` }
	})
	const historyGroups: {
		chapterId: string
		rows: ((typeof historyEntries)[number] & { index: number })[]
	}[] = []
	historyEntries.forEach((entry, index) => {
		const chapterId = entry.snapshot.position.chapterId
		const last = historyGroups.at(-1)
		if (last?.chapterId === chapterId) last.rows.push({ ...entry, index })
		else historyGroups.push({ chapterId, rows: [{ ...entry, index }] })
	})
	const chapterLabelFor = (chapterId: string) => {
		const order = chapters.findIndex(
			(chapter) => chapter.chapterId === chapterId,
		)
		return order === -1
			? t('未知章节')
			: formatChapterLabel({
					index: order + 1,
					title: chapters[order].title,
				})
	}
	useEffect(() => {
		if (view === 'history') return
		let cancelled = false
		setFailure(undefined)
		void Promise.all(
			progress.saves
				.filter(
					(entry) =>
						entry.slot.kind === 'quick' || entry.slot.kind === 'manual',
				)
				.map(async (entry) => {
					const image = await window.novelive.host.progress?.thumbnail(
						workId,
						entry.slot,
					)
					return [slotKey(entry.slot), image ?? ''] as const
				}),
		)
			.then((images) => {
				if (!cancelled) setThumbnails(Object.fromEntries(images))
			})
			.catch((error: unknown) => {
				if (!cancelled) {
					const humanized = humanizeError(error)
					setFailure({
						...humanized,
						message: `${t('无法加载存档缩略图，请重试。')} ${formatErrorText(humanized)}`,
					})
				}
			})
		return () => {
			cancelled = true
		}
	}, [view, workId, progress.saves])
	if (view === 'history')
		return (
			<>
				<div className="nl-history-navigation">
					<button
						type="button"
						disabled={!history.cursor}
						onClick={() => onHistoryStep('back')}
					>
						{t('后退一句')}
					</button>
					<button
						type="button"
						disabled={
							history.cursor === null ||
							history.cursor >= history.entries.length - 1
						}
						onClick={() => onHistoryStep('forward')}
					>
						{t('前进一句')}
					</button>
				</div>
				{history.entries.length ? (
					<div className="nl-history-groups">
						{historyGroups.map(({ chapterId, rows }) => (
							<section
								key={rows[0].key}
								className="nl-history-list"
								aria-label={chapterLabelFor(chapterId)}
							>
								<h3 className="nl-history-chapter">
									{chapterLabelFor(chapterId)}
								</h3>
								{rows.map(({ snapshot, key, index }) => (
									<button
										type="button"
										key={key}
										className="nl-history-row"
										aria-current={index === history.cursor ? 'step' : undefined}
										onClick={() => onHistory(index)}
									>
										{snapshot.stage.text.displayName && (
											<span className="nl-history-speaker" aria-hidden="true">
												{snapshot.stage.text.displayName}
											</span>
										)}
										<span className="nl-history-text">
											<span className="nl-history-index">{index + 1}.</span>{' '}
											{snapshot.stage.text.content
												.map((part) => (part.type === 'text' ? part.text : ''))
												.join('')}
										</span>
									</button>
								))}
							</section>
						))}
					</div>
				) : (
					<EmptyState icon={History} text={t('暂无历史记录')} />
				)}
			</>
		)
	const slotMeta = (entry: SaveEntry) => {
		const chapter = chapterLabelFor(entry.snapshot.position.chapterId)
		const line = entry.snapshot.stage.text.content
			.map((part) => (part.type === 'text' ? part.text : ''))
			.join('')
		return line ? `${chapter} · ${line}` : chapter
	}
	// PLY-3：删除与重命名的实际动作，错误按统一人话呈现。
	async function confirmDelete() {
		if (!deleteTarget || !onDelete) return
		setDeleting(true)
		setFailure(undefined)
		try {
			await onDelete(deleteTarget)
			setDeleteTarget(null)
		} catch (error) {
			const humanized = humanizeError(error)
			setFailure({
				...humanized,
				message: `${t('无法删除存档，请重试。')} ${formatErrorText(humanized)}`,
			})
		} finally {
			setDeleting(false)
		}
	}
	async function submitRename(slot: SaveSlot) {
		if (!onRename) return
		setFailure(undefined)
		try {
			await onRename(slot, editLabel)
			setEditing(null)
		} catch (error) {
			const humanized = humanizeError(error)
			setFailure({
				...humanized,
				message: `${t('无法重命名存档，请重试。')} ${formatErrorText(humanized)}`,
			})
		}
	}
	// 键盘可达的重命名/删除：行内动作按钮不进 Tab 链（60 格网格会把分页
	// 淹没在数百站里），聚焦槽位后改用文件管理器通用的 F2 重命名、
	// Delete 删除——与悬停显现的行内按钮触发同一套流程（PLY-3，a11y）。
	function slotKeyDown(slot: SaveSlot, entry: SaveEntry | undefined) {
		return (event: KeyboardEvent<HTMLButtonElement>) => {
			if (!entry) return
			// 编辑进行中的槽位免疫快捷键：输入框渲染在槽位行内（不在按钮里，
			// 输入框按键不会冒泡进这个处理器），但玩家编辑途中焦点可以回到
			// 槽位按钮——指针点击槽位、输入框 blur 提交后焦点回落——此时按
			// Delete/F2 绝不能重开重命名（清空在输内容）或对存档本身弹删除。
			if (editing === slotKey(slot)) return
			const name = slotKey(slot)
			if (event.key === 'F2' && onRename) {
				event.preventDefault()
				event.stopPropagation()
				setEditing(name)
				setEditLabel(entry.label ?? '')
			}
			if (event.key === 'Delete' && onDelete) {
				event.preventDefault()
				event.stopPropagation()
				setDeleteTarget(slot)
			}
		}
	}
	function slotActions(slot: SaveSlot, entry: SaveEntry) {
		if (!onDelete && !onRename) return null
		const name = slotKey(slot)
		if (editing === name)
			return (
				<span className="nl-save-edit">
					<input
						className="nl-save-edit-input"
						value={editLabel}
						maxLength={60}
						aria-label={t('存档名称')}
						ref={(input) => input?.focus()}
						onChange={(event) => setEditLabel(event.target.value)}
						onKeyDown={(event) => {
							if (event.key === 'Enter') void submitRename(slot)
							if (event.key === 'Escape') setEditing(null)
						}}
						onBlur={() => void submitRename(slot)}
					/>
				</span>
			)
		return (
			<span className="nl-save-actions">
				{onRename && (
					<button
						type="button"
						className="nl-save-action"
						// 60 格存档网格里每个格子都带行内动作时 Tab 链会膨胀到数百站、
						// 把分页与槽位本身淹没；菜单键盘契约要求分页少数几站可达、
						// 网格末位循环回退落在槽位按钮上。行内动作因此不进 Tab 链
						// （指针可点）——键盘玩家改用文件管理器通用的 F2/Delete
						// 快捷键在聚焦槽位上触发同一流程（见 slotKeyDown）。
						tabIndex={-1}
						aria-label={t('重命名存档')}
						onClick={(event) => {
							event.stopPropagation()
							setEditing(name)
							setEditLabel(entry.label ?? '')
						}}
					>
						<Pencil size={13} strokeWidth={1.8} aria-hidden="true" />
					</button>
				)}
				{onDelete && (
					<button
						type="button"
						className="nl-save-action"
						tabIndex={-1}
						aria-label={t('删除存档')}
						onClick={(event) => {
							event.stopPropagation()
							setDeleteTarget(slot)
						}}
					>
						<Trash2 size={13} strokeWidth={1.8} aria-hidden="true" />
					</button>
				)}
			</span>
		)
	}
	const quickSlot: SaveSlot = { kind: 'quick' }
	const quickEntry = progress.saves.find((entry) => entry.slot.kind === 'quick')
	return (
		<>
			{failure && <ErrorNotice error={failure} />}
			{view === 'load' && legacySaves && (
				<LegacySavePanel
					key={workId}
					workId={workId}
					chapters={chapters}
					actions={legacySaves}
				/>
			)}
			{page === 0 && (
				<div className="nl-quicksave-strip">
					<button
						type="button"
						className="nl-focus-skip"
						aria-label={view === 'save' ? t('快速存档') : t('快速读档')}
						disabled={view === 'load' && !quickEntry}
						onClick={() => onSlot(quickSlot)}
						onKeyDown={slotKeyDown(quickSlot, quickEntry)}
					>
						{thumbnails[slotKey(quickSlot)] ? (
							<img
								src={thumbnails[slotKey(quickSlot)]}
								width={480}
								height={270}
								alt={t('快速存档缩略图')}
							/>
						) : (
							<span className="nl-save-empty">
								<BookmarkPlus size={22} strokeWidth={1.8} aria-hidden="true" />
							</span>
						)}
						<span className="nl-quicksave-badge">
							<BookmarkPlus size={12} strokeWidth={1.8} aria-hidden="true" />
							{t('快速')}
						</span>
						<span className="nl-save-title">
							{quickEntry
								? slotMeta(quickEntry)
								: view === 'save'
									? t('快速存档')
									: t('暂无快速存档')}
						</span>
						{quickEntry ? (
							<time dateTime={quickEntry.savedAt}>
								{formatSaveTime(quickEntry.savedAt)}
							</time>
						) : (
							<span className="nl-save-meta">—</span>
						)}
					</button>
					{quickEntry && slotActions(quickSlot, quickEntry)}
				</div>
			)}
			<div className="nl-save-grid">
				{Array.from({ length: manualSaveSlots }, (_, index) => {
					const slot: SaveSlot = { kind: 'manual', slot: index + 1 }
					const name = slotKey(slot)
					const entry = progress.saves.find(
						(entry) => slotKey(entry.slot) === name,
					)
					return (
						<div
							key={name}
							className="nl-save-slot"
							hidden={Math.floor(index / slotsPerPage) !== page}
						>
							<button
								type="button"
								aria-label={
									view === 'save'
										? t('存入存档 {{index}}', { index: index + 1 })
										: t('读取存档 {{index}}', { index: index + 1 })
								}
								disabled={view === 'load' && !entry}
								onClick={() => onSlot(slot)}
								onKeyDown={slotKeyDown(slot, entry)}
							>
								{thumbnails[name] ? (
									<img
										src={thumbnails[name]}
										width={480}
										height={270}
										alt={t('存档 {{index}} 缩略图', { index: index + 1 })}
									/>
								) : (
									<span className="nl-save-empty">
										<Save size={22} strokeWidth={1.8} aria-hidden="true" />
									</span>
								)}
								<span className="nl-save-title">
									{entry ? slotMeta(entry) : t('空存档位')}
								</span>
								<span className="nl-save-excerpt">
									{entry?.label ?? t('存档 {{index}}', { index: index + 1 })}
								</span>
								{entry ? (
									<time dateTime={entry.savedAt}>
										{formatSaveTime(entry.savedAt)}
									</time>
								) : (
									<span className="nl-save-meta">—</span>
								)}
							</button>
							{entry && slotActions(slot, entry)}
						</div>
					)
				})}
			</div>
			<nav className="nl-save-pages" aria-label={t('存档分页')}>
				<button
					type="button"
					className="nl-save-page-step nl-focus-skip"
					aria-label={t('上一页')}
					disabled={page === 0}
					onClick={() => setPage(page - 1)}
				>
					<ChevronLeft size={16} strokeWidth={1.8} aria-hidden="true" />
				</button>
				{Array.from({ length: pageCount }, (_, value) => (
					<button
						type="button"
						// biome-ignore lint/suspicious/noArrayIndexKey: pages are fixed positions
						key={value}
						className="nl-save-page nl-focus-skip"
						aria-current={value === page ? 'page' : undefined}
						onClick={() => setPage(value)}
					>
						{value + 1}
					</button>
				))}
				<button
					type="button"
					className="nl-save-page-step nl-focus-skip"
					aria-label={t('下一页')}
					disabled={page === pageCount - 1}
					onClick={() => setPage(page + 1)}
				>
					<ChevronRight size={16} strokeWidth={1.8} aria-hidden="true" />
				</button>
			</nav>
			<ConfirmDialog
				open={deleteTarget !== null}
				title={t('删除这个存档？')}
				message={t('删除后无法恢复。')}
				confirmLabel={t('删除')}
				cancelLabel={t('取消')}
				danger
				busy={deleting}
				onConfirm={() => void confirmDelete()}
				onCancel={() => setDeleteTarget(null)}
			/>
		</>
	)
}
