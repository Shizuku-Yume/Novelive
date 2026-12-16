import type {
	PlaybackHistory,
	SaveEntry,
	SaveSlot,
	WorkProgress,
} from '@novelive/player/contract'
import { slotKey } from '@novelive/player/progress'
import {
	ChevronLeft,
	ChevronRight,
	FolderOpen,
	History,
	Pencil,
	Plus,
	Trash2,
} from 'lucide-react'
import { type KeyboardEvent, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { formatChapterLabel } from '../../../format/chapter'
import {
	formatErrorText,
	type HumanizedError,
	humanizeError,
} from '../../../format/errors'
import { scoped } from '../../../i18n'
import {
	Button,
	ConfirmBar,
	EmptyState,
	ErrorNotice,
	IconButton,
	TextInput,
} from '../../../kit'
import {
	type LegacySaveActions,
	LegacySavePanel,
} from './legacy-saves/LegacySavePanel'

const t = scoped('player')
const slotsPerPage = 6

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
	onSlot(slot: SaveSlot, save?: boolean): void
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
	const highest = progress.saves.reduce(
		(last, { slot }) =>
			slot.kind === 'manual' ? Math.max(last, slot.slot) : last,
		0,
	)
	const pageCount = Math.max(
		1,
		Math.ceil((highest + Number(view === 'save')) / slotsPerPage),
	)
	const start = page * slotsPerPage
	const numbered = Math.max(pageCount, page + 1)
	const visiblePages = Array.from(
		{ length: Math.min(5, numbered) },
		(_, index) => Math.max(0, Math.min(page - 2, numbered - 5)) + index,
	)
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
						entry.slot.kind === 'quick' ||
						(entry.slot.slot > start &&
							entry.slot.slot <= start + slotsPerPage),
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
	}, [view, workId, progress.saves, start])
	if (view === 'history') {
		if (!history.entries.length)
			return (
				<EmptyState placement="page" icon={History} text={t('暂无历史记录')} />
			)
		return (
			<>
				<div className="play-history-navigation">
					<Button
						className="play-action"
						variant="unstyled"
						type="button"
						disabled={!history.cursor}
						onClick={() => onHistoryStep('back')}
					>
						{t('后退一句')}
					</Button>
					<Button
						className="play-action"
						variant="unstyled"
						type="button"
						disabled={
							history.cursor === null ||
							history.cursor >= history.entries.length - 1
						}
						onClick={() => onHistoryStep('forward')}
					>
						{t('前进一句')}
					</Button>
				</div>
				<div className="play-history-groups">
					{historyGroups.map(({ chapterId, rows }) => (
						<section
							key={rows[0].key}
							className="play-history-list"
							aria-label={chapterLabelFor(chapterId)}
						>
							<h3 className="play-history-chapter">
								{chapterLabelFor(chapterId)}
							</h3>
							{rows.map(({ snapshot, key, index }) => (
								<Button
									variant="unstyled"
									type="button"
									key={key}
									className="play-action play-history-row"
									aria-current={index === history.cursor ? 'step' : undefined}
									onClick={() => onHistory(index)}
								>
									{snapshot.stage.text.displayName && (
										<span className="play-history-speaker" aria-hidden="true">
											{snapshot.stage.text.displayName}
										</span>
									)}
									<span className="play-history-text">
										<span className="play-history-index">{index + 1}.</span>{' '}
										{snapshot.stage.text.content
											.map((part) => (part.type === 'text' ? part.text : ''))
											.join('')}
									</span>
								</Button>
							))}
						</section>
					))}
				</div>
			</>
		)
	}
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
	// 缩略图和文字读取按钮共用 F2、Delete 快捷键。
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
	function card(slot: SaveSlot, entry?: SaveEntry) {
		const name = slotKey(slot)
		const quick = slot.kind === 'quick'
		const saveLabel = quick
			? t('快速存档')
			: t('存入存档 {{index}}', { index: slot.slot })
		const readLabel = quick
			? t('快速读档')
			: t('读取存档 {{index}}', { index: slot.slot })
		const caption = quick
			? t('快速存档')
			: t('存档 {{index}}', { index: slot.slot })
		if (!entry)
			return (
				<Button
					key={name}
					variant="unstyled"
					className={quick ? 'play-new-save' : 'play-new-save play-save-slot'}
					disabled={view === 'load'}
					aria-label={view === 'save' ? saveLabel : readLabel}
					onClick={() => onSlot(slot)}
				>
					{view === 'save' && (
						<Plus size={22} strokeWidth={1.8} aria-hidden="true" />
					)}
					{quick ? (
						view === 'save' ? (
							caption
						) : (
							t('暂无快速存档')
						)
					) : (
						<>
							<strong>{caption}</strong>
							<span>{view === 'save' ? t('新存档') : t('空存档位')}</span>
						</>
					)}
				</Button>
			)
		const meta = slotMeta(entry)
		const label = entry.label || (quick ? caption : meta)
		return (
			<article
				key={name}
				className={quick ? 'play-quicksave-strip' : 'play-save-slot'}
			>
				<Button
					variant="unstyled"
					className="play-save-thumb"
					aria-label={readLabel}
					title={`${caption} · ${meta}`}
					onClick={() => onSlot(slot, false)}
					onKeyDown={slotKeyDown(slot, entry)}
				>
					{thumbnails[name] ? (
						<img
							src={thumbnails[name]}
							width={480}
							height={270}
							alt={
								quick
									? t('快速存档缩略图')
									: t('存档 {{index}} 缩略图', { index: slot.slot })
							}
						/>
					) : (
						<FolderOpen size={22} strokeWidth={1.8} aria-hidden="true" />
					)}
				</Button>
				{editing === name ? (
					<TextInput
						value={editLabel}
						maxLength={60}
						aria-label={t('存档名称')}
						ref={(input) => input?.focus()}
						onChange={setEditLabel}
						onKeyDown={(event) => {
							if (event.key === 'Enter') void submitRename(slot)
							if (event.key === 'Escape') setEditing(null)
						}}
						onBlur={() => void submitRename(slot)}
					/>
				) : (
					<b className="play-save-title" title={label}>
						{!quick && caption + ' · '}
						{label}
					</b>
				)}
				<time dateTime={entry.savedAt}>{formatSaveTime(entry.savedAt)}</time>
				<div className="play-save-actions">
					<Button
						icon={FolderOpen}
						size="sm"
						onClick={() => onSlot(slot, false)}
						onKeyDown={slotKeyDown(slot, entry)}
					>
						{t('读取')}
					</Button>
					{view === 'save' && (
						<Button size="sm" variant="ghost" onClick={() => onSlot(slot)}>
							{t('覆盖保存')}
						</Button>
					)}
					{onRename && (
						<IconButton
							icon={Pencil}
							label={t('重命名存档')}
							tabIndex={-1}
							onClick={() => {
								setEditing(name)
								setEditLabel(entry.label ?? '')
							}}
						/>
					)}
					{onDelete && (
						<IconButton
							icon={Trash2}
							label={t('删除存档')}
							tabIndex={-1}
							onClick={() => setDeleteTarget(slot)}
						/>
					)}
				</div>
			</article>
		)
	}

	const quickEntry = progress.saves.find((entry) => entry.slot.kind === 'quick')
	const manual = Array.from({ length: slotsPerPage }, (_, offset) => {
		const slot = { kind: 'manual', slot: start + offset + 1 } as const
		const entry = progress.saves.find(
			({ slot: saved }) => saved.kind === 'manual' && saved.slot === slot.slot,
		)
		return { slot, entry }
	})
	return (
		<div className="play-saves">
			{failure && <ErrorNotice error={failure} />}
			{page === 0 && (
				<div className="play-quick-save">
					<h3>{t('快速存档')}</h3>
					{card({ kind: 'quick' }, quickEntry)}
				</div>
			)}
			<h3>{t('手动存档')}</h3>
			<div className="play-save-grid">
				{manual.map(({ slot, entry }) => card(slot, entry))}
			</div>
			<nav className="play-save-pages" aria-label={t('存档分页')}>
				<Button
					variant="unstyled"
					type="button"
					className="play-action play-save-page-step play-focus-skip"
					aria-label={t('上一页')}
					disabled={page === 0}
					onClick={() => setPage(page - 1)}
				>
					<ChevronLeft size={16} strokeWidth={1.8} aria-hidden="true" />
				</Button>
				{visiblePages.map((value) => (
					<Button
						variant="unstyled"
						type="button"
						key={value}
						className="play-action play-save-page play-focus-skip"
						aria-current={value === page ? 'page' : undefined}
						onClick={() => setPage(value)}
					>
						{value + 1}
					</Button>
				))}
				<Button
					variant="unstyled"
					type="button"
					className="play-action play-save-page-step play-focus-skip"
					aria-label={t('下一页')}
					disabled={view === 'load' && page >= pageCount - 1}
					onClick={() => setPage(page + 1)}
				>
					<ChevronRight size={16} strokeWidth={1.8} aria-hidden="true" />
				</Button>
			</nav>
			{legacySaves && (
				<LegacySavePanel
					key={workId}
					workId={workId}
					chapters={chapters}
					actions={legacySaves}
				/>
			)}
			{deleteTarget !== null && (
				<ConfirmBar
					testId="delete-slot"
					message={t('删除这个存档？')}
					detail={t('删除后无法恢复。')}
					confirmLabel={t('删除')}
					cancelLabel={t('取消')}
					danger
					busy={deleting}
					onConfirm={() => void confirmDelete()}
					onCancel={() => setDeleteTarget(null)}
				/>
			)}
		</div>
	)
}
