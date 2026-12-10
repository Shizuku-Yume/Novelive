import type { CommandOutput, VisualIdea } from '@novelive/creator/contract'
import {
	ArrowDown,
	ArrowLeft,
	ArrowRight,
	ArrowUp,
	CheckSquare,
	Expand,
	Image,
	ImagePlus,
	Merge,
	Pencil,
	RotateCcw,
	Scissors,
	SplitSquareVertical,
	Square,
	Trash2,
	WandSparkles,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { Button, IconButton } from '../../components/Button'
import { Card, SectionLabel } from '../../components/Card'
import {
	Banner,
	Checkbox,
	ConfirmDialog,
	Tooltip,
} from '../../components/Extended'
import { ErrorNotice, LoadingState } from '../../components/Feedback'
import { Field, Select, TextInput, Toggle } from '../../components/Form'
import { Modal } from '../../components/Modal'
import { Page } from '../../components/Page'
import { ScrollArea } from '../../components/ScrollArea'
import {
	formatChapterLabel,
	formatChapterNumeral,
	formatChapterRange,
	formatParagraphLabel,
	formatVolumeLabel,
} from '../../format/chapter'
import type { HumanizedError } from '../../format/errors'
import { formatLanguage, languages } from '../../format/language'
import { scoped } from '../../i18n'
import styles from './ImportPage.module.css'
import {
	chapterLength,
	chapterRanges,
	deleteChapter,
	deleteChapters,
	deleteVolume,
	type ImportLayout,
	isVolumeStart,
	mergeChapter,
	mergeVolume,
	nudgeVolume,
	renameChapter,
	renameVolume,
	splitChapterAt,
	startVolume,
} from './layout'
import {
	DropZone,
	encodingNames,
	extensionOf,
	FileRow,
	WizardStepper,
} from './wizard'

const t = scoped('import')

const imageExtensions = ['png', 'jpg', 'jpeg', 'webp']
const referenceCap = 50

type Result = CommandOutput<'import.file'>
type Wizard = Extract<Result, { status: 'ready' }>
type PreviewParagraph = { index: number; text: string }

export function Review({
	wizard,
	step,
	canReturnToFiles,
	onStepChange,
	selectedIllustrations,
	onSelectIllustrations,
	visualIdea,
	onChangeVisualIdea,
	layout,
	busy,
	error,
	progress,
	onCancel,
	onChange,
	onFinish,
}: {
	wizard: Wizard
	step: 1 | 2
	canReturnToFiles: boolean
	onStepChange(step: 0 | 1 | 2): void
	selectedIllustrations: string[]
	onSelectIllustrations(ids: string[]): void
	visualIdea: VisualIdea
	onChangeVisualIdea(next: VisualIdea): void
	layout: ImportLayout
	busy: boolean
	error: HumanizedError | undefined
	/** IMP-3：开始准备（重写章节）期间的真实阶段文案；undefined 表示空闲。 */
	progress?: string
	/** IMP-3：取消在途的 revise 调用；后端随取消回滚到重写前的状态。 */
	onCancel?: () => void
	onChange(layout: ImportLayout): void
	onFinish(): void
}) {
	const total = wizard.paragraphs
	const [selectedChapter, setSelectedChapter] = useState(0)
	const [splitMode, setSplitMode] = useState(false)
	const [paragraphs, setParagraphs] = useState<PreviewParagraph[]>([])
	const [loadingText, setLoadingText] = useState(false)
	const [textError, setTextError] = useState<string>()
	// 内联重命名：默认清爽目录文本，仅在点击编辑或双击时切换单行输入框。
	const [editingTarget, setEditingTarget] = useState<
		{ kind: 'volume' | 'chapter'; index: number; draft: string } | undefined
	>()
	// 批量多选删除章节模式（支持按卷全选与 Shift 连选）。
	const [selectMode, setSelectMode] = useState(false)
	const [checkedChapters, setCheckedChapters] = useState<Set<number>>(
		() => new Set(),
	)
	const [lastCheckedIndex, setLastCheckedIndex] = useState<number>()
	// 破坏性或结构变更确认弹窗（删章 / 批量删章 / 删卷 / 精准拆分）。
	const [pendingDeleteChapter, setPendingDeleteChapter] = useState<number>()
	const [pendingBatchDelete, setPendingBatchDelete] = useState(false)
	const [pendingDeleteVolume, setPendingDeleteVolume] = useState<number>()
	const [pendingSplit, setPendingSplit] = useState<{
		offset: number
		preview: string
		nextTitle: string
	}>()
	const [zoomIllustration, setZoomIllustration] = useState<{
		preview: string
		label: string
		coordinate: string
	}>()
	const safeChapterIndex = Math.min(
		selectedChapter,
		Math.max(0, layout.chapters.length - 1),
	)
	useEffect(() => {
		if (selectedChapter !== safeChapterIndex) {
			setSelectedChapter(safeChapterIndex)
		}
	}, [selectedChapter, safeChapterIndex])

	useEffect(() => {
		if (!selectMode) return
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== 'Escape') return
			if (
				pendingBatchDelete ||
				pendingDeleteChapter !== undefined ||
				pendingDeleteVolume !== undefined ||
				pendingSplit !== undefined ||
				editingTarget !== undefined
			)
				return
			setSelectMode(false)
			setCheckedChapters(new Set())
			setLastCheckedIndex(undefined)
		}
		window.addEventListener('keydown', onKeyDown)
		return () => window.removeEventListener('keydown', onKeyDown)
	}, [
		selectMode,
		pendingBatchDelete,
		pendingDeleteChapter,
		pendingDeleteVolume,
		pendingSplit,
		editingTarget,
	])

	const rangesKey = useMemo(
		() => JSON.stringify(chapterRanges(layout, safeChapterIndex, total)),
		[layout, safeChapterIndex, total],
	)

	useEffect(() => {
		if (step !== 1) return
		const ranges = JSON.parse(rangesKey) as { start: number; end: number }[]
		if (!ranges.length) return
		let active = true
		setLoadingText(true)
		setTextError(undefined)
		const call = window.novelive.call('import.readParagraphs', {
			projectDir: wizard.projectDir,
			ranges,
		})
		void call.promise.then(
			(result) => {
				if (!active) return
				setParagraphs(result.paragraphs)
				setLoadingText(false)
			},
			(failure: unknown) => {
				if (!active) return
				setTextError(
					failure instanceof Error ? failure.message : t('无法读取章节正文'),
				)
				setLoadingText(false)
			},
		)
		return () => {
			active = false
			call.cancel()
		}
	}, [step, wizard.projectDir, rangesKey])

	const chapterAt = (paragraph: number) => {
		const found = layout.chapters.findIndex((_, index) =>
			chapterRanges(layout, index, total).some(
				(range) => paragraph >= range.start && paragraph < range.end,
			),
		)
		return Math.max(found, 0)
	}

	const valid =
		layout.title.trim() &&
		layout.chapters.length > 0 &&
		layout.chapters.every((chapter) => chapter.title.trim()) &&
		layout.volumes.every((volume) => volume.title.trim())

	const structureModified = useMemo(() => {
		const s = wizard.suggested
		if (
			layout.chapters.length !== s.chapters.length ||
			layout.volumes.length !== s.volumes.length
		)
			return true
		for (let i = 0; i < layout.volumes.length; i++) {
			if (
				layout.volumes[i].title !== s.volumes[i].title ||
				layout.volumes[i].start !== s.volumes[i].start
			)
				return true
		}
		for (let i = 0; i < layout.chapters.length; i++) {
			if (layout.chapters[i].title !== s.chapters[i].title) return true
			const ra = chapterRanges(layout, i, total)
			const rb = chapterRanges(s, i, total)
			if (ra.length !== rb.length) return true
			for (let j = 0; j < ra.length; j++) {
				if (ra[j].start !== rb[j].start || ra[j].end !== rb[j].end) return true
			}
		}
		return false
	}, [layout, wizard.suggested, total])

	const [rejectedDrop, setRejectedDrop] = useState(false)
	const addReferences = (paths: string[]) => {
		if (busy) return
		const images = paths.filter((item) =>
			imageExtensions.includes(extensionOf(item)),
		)
		setRejectedDrop(images.length < paths.length)
		if (!images.length) return
		onChangeVisualIdea({
			...visualIdea,
			references: [...new Set([...visualIdea.references, ...images])].slice(
				0,
				referenceCap,
			),
		})
	}
	const pickReferences = () => {
		void window.novelive.pickFiles('image').then((paths) => {
			if (paths.length) addReferences(paths)
		})
	}

	const languageOptions = [
		...languages.map(([value]) => ({ value, label: formatLanguage(value) })),
		...(!languages.some(([value]) => value === layout.language)
			? [{ value: layout.language, label: layout.language }]
			: []),
	]

	const backToLibrary = (
		<Link to="/" className={styles.backLink}>
			<ArrowLeft size={14} strokeWidth={1.8} aria-hidden="true" />
			{t('返回书库')}
		</Link>
	)

	const activeChapter = layout.chapters[safeChapterIndex]
	const activeChapterLength = activeChapter
		? chapterLength(layout, safeChapterIndex, total)
		: 0
	const canDeleteChapter = layout.chapters.length > 1
	const canSplitActive = activeChapterLength >= 2

	const commitRename = () => {
		if (!editingTarget) return
		const trimmed = editingTarget.draft.trim()
		if (trimmed) {
			if (editingTarget.kind === 'volume') {
				onChange(renameVolume(layout, editingTarget.index, trimmed))
			} else {
				onChange(renameChapter(layout, editingTarget.index, trimmed))
			}
		}
		setEditingTarget(undefined)
	}

	const exitSelectMode = () => {
		setSelectMode(false)
		setCheckedChapters(new Set())
		setLastCheckedIndex(undefined)
	}

	const toggleChapterCheck = (index: number, shiftKey = false) => {
		setCheckedChapters((prev) => {
			const next = new Set(prev)
			const shouldCheck = !prev.has(index)
			if (shiftKey && lastCheckedIndex !== undefined) {
				const from = Math.min(lastCheckedIndex, index)
				const to = Math.max(lastCheckedIndex, index)
				for (let k = from; k <= to; k++) {
					if (shouldCheck) next.add(k)
					else next.delete(k)
				}
			} else if (shouldCheck) {
				next.add(index)
			} else {
				next.delete(index)
			}
			return next
		})
		setLastCheckedIndex(index)
		setSelectedChapter(index)
		setSplitMode(false)
	}

	const toggleVolumeCheck = (start: number, end: number) => {
		setCheckedChapters((prev) => {
			const next = new Set(prev)
			let allInVol = true
			for (let k = start; k < end; k++) {
				if (!prev.has(k)) {
					allInVol = false
					break
				}
			}
			for (let k = start; k < end; k++) {
				if (allInVol) next.delete(k)
				else next.add(k)
			}
			return next
		})
		setLastCheckedIndex(undefined)
	}

	const allChaptersChecked =
		layout.chapters.length > 0 &&
		checkedChapters.size === layout.chapters.length
	const toggleAllChapters = () => {
		if (allChaptersChecked) {
			setCheckedChapters(new Set())
		} else {
			setCheckedChapters(new Set(layout.chapters.map((_, idx) => idx)))
		}
		setLastCheckedIndex(undefined)
	}

	const confirmDeleteChapter = () => {
		if (
			pendingDeleteChapter === undefined ||
			layout.chapters.length <= 1 ||
			busy
		)
			return
		const index = pendingDeleteChapter
		onChange(deleteChapter(layout, index, total))
		setPendingDeleteChapter(undefined)
		setSplitMode(false)
		setCheckedChapters(new Set())
		if (selectedChapter >= index && selectedChapter > 0) {
			setSelectedChapter(Math.max(0, selectedChapter - 1))
		}
	}

	const confirmBatchDelete = () => {
		if (
			busy ||
			checkedChapters.size === 0 ||
			checkedChapters.size >= layout.chapters.length
		)
			return
		const next = deleteChapters(layout, [...checkedChapters], total)
		onChange(next)
		setPendingBatchDelete(false)
		setSplitMode(false)
		setCheckedChapters(new Set())
		setLastCheckedIndex(undefined)
		setSelectedChapter((prev) => Math.min(prev, next.chapters.length - 1))
		if (next.chapters.length <= 1) setSelectMode(false)
	}

	const confirmDeleteVolume = () => {
		if (pendingDeleteVolume === undefined || layout.volumes.length <= 1 || busy)
			return
		const next = deleteVolume(layout, pendingDeleteVolume, total)
		onChange(next)
		setPendingDeleteVolume(undefined)
		setSplitMode(false)
		setCheckedChapters(new Set())
		setSelectedChapter((prev) => Math.min(prev, next.chapters.length - 1))
	}
	const confirmSplit = () => {
		if (!pendingSplit || busy) return
		const { offset, nextTitle } = pendingSplit
		if (offset < 1 || offset >= activeChapterLength) {
			setPendingSplit(undefined)
			return
		}
		onChange(splitChapterAt(layout, safeChapterIndex, offset, total, nextTitle))
		setPendingSplit(undefined)
		setSelectedChapter(safeChapterIndex + 1)
		setSplitMode(false)
	}

	const allIllustrationIds = useMemo(
		() => wizard.illustrations.map((item) => item.id),
		[wizard.illustrations],
	)
	const allSelected =
		allIllustrationIds.length > 0 &&
		selectedIllustrations.length === allIllustrationIds.length

	return (
		<Page
			eyebrow={backToLibrary}
			title={t('新建工程')}
			width={step === 1 ? 'workbench' : 'list'}
		>
			<div className={styles.flow}>
				<WizardStepper
					current={step}
					maxReachable={2}
					disabled={busy}
					onSelectStep={(target) => {
						if (target === 0 && !canReturnToFiles) return
						if (target === 0 || target === 1 || target === 2) {
							onStepChange(target)
						}
					}}
				/>
				{error && <ErrorNotice error={error} />}
				{step === 1 && (
					<Card className={styles.cardBody}>
						<div className={styles.grid}>
							<Field label={t('作品名')}>
								<TextInput
									value={layout.title}
									onChange={(title) => onChange({ ...layout, title })}
								/>
							</Field>
							<Field
								label={t('目标语言')}
								hint={t('默认跟随应用语言，可按需切换 · {{format}}', {
									format: `${
										wizard.format === 'markdown'
											? 'Markdown'
											: wizard.format.toUpperCase()
									}${
										wizard.format === 'txt' && wizard.encoding
											? ` · ${t(encodingNames[wizard.encoding])}`
											: ''
									}`,
								})}
							>
								<Select
									value={layout.language}
									onChange={(language) => onChange({ ...layout, language })}
									options={languageOptions}
								/>
							</Field>
						</div>
						{wizard.findings.length > 0 && (
							<section className={styles.findings} aria-label={t('整理建议')}>
								<div className={styles.sectionHead}>
									<SectionLabel>{t('整理建议')}</SectionLabel>
								</div>
								{wizard.findings.map((finding, i) => (
									// biome-ignore lint/suspicious/noArrayIndexKey: findings are a fixed list from the import report
									<div key={i} className={styles.finding}>
										<strong>
											{finding.paragraph === undefined
												? t('全书')
												: layout.chapters[chapterAt(finding.paragraph)]?.title}
										</strong>
										<span>{finding.note}</span>
									</div>
								))}
							</section>
						)}
						<div className={styles.sectionHead}>
							<SectionLabel>
								{t('分卷与章节 · {{volumes}} 卷 {{chapters}} 章', {
									volumes: layout.volumes.length,
									chapters: layout.chapters.length,
								})}
							</SectionLabel>
							<div className={styles.sectionTools}>
								{layout.chapters.length > 1 && (
									<Button
										variant={selectMode ? 'primary' : 'secondary'}
										size="sm"
										icon={CheckSquare}
										disabled={busy}
										onClick={() => {
											if (selectMode) exitSelectMode()
											else {
												setSelectMode(true)
												setEditingTarget(undefined)
												setSplitMode(false)
											}
										}}
									>
										{selectMode ? t('退出多选') : t('批量选择')}
									</Button>
								)}
								{structureModified && (
									<Button
										variant="ghost"
										size="sm"
										icon={RotateCcw}
										disabled={busy}
										onClick={() => {
											onChange({
												...wizard.suggested,
												title: layout.title,
												language: layout.language,
												autoFinalize: layout.autoFinalize,
												confirmFirstChapter: layout.confirmFirstChapter,
											})
											setSelectedChapter(0)
											setSplitMode(false)
											exitSelectMode()
										}}
									>
										{t('恢复默认划分')}
									</Button>
								)}
							</div>
						</div>
						<div className={styles.reviewSplit}>
							<div className={styles.outlinePane}>
								{selectMode && (
									<div className={styles.outlineBatchBar}>
										<Checkbox
											checked={allChaptersChecked}
											disabled={busy}
											label={
												checkedChapters.size > 0
													? t('已选 {{count}} / {{total}} 章', {
															count: checkedChapters.size,
															total: layout.chapters.length,
														})
													: t('全选')
											}
											onChange={toggleAllChapters}
										/>
										<div className={styles.outlineBatchActions}>
											{allChaptersChecked && (
												<span className={styles.batchLimitHint}>
													{t('至少保留 1 章')}
												</span>
											)}
											<Button
												size="sm"
												variant="danger"
												icon={Trash2}
												disabled={
													busy ||
													checkedChapters.size === 0 ||
													checkedChapters.size >= layout.chapters.length
												}
												onClick={() => setPendingBatchDelete(true)}
											>
												{checkedChapters.size > 0
													? t('删除所选 ({{count}})', {
															count: checkedChapters.size,
														})
													: t('删除所选')}
											</Button>
										</div>
									</div>
								)}
								<ScrollArea className={styles.outlineScroll}>
									<div className={styles.outlineList}>
										{layout.volumes.map((volume, v) => {
											const end =
												layout.volumes[v + 1]?.start ?? layout.chapters.length
											const nextEnd =
												layout.volumes[v + 2]?.start ?? layout.chapters.length
											const canNudgeDown =
												v < layout.volumes.length - 1 &&
												layout.volumes[v + 1].start + 1 < nextEnd
											const canNudgeUp =
												v < layout.volumes.length - 1 &&
												layout.volumes[v + 1].start - 1 > volume.start
											const editingThisVolume =
												editingTarget?.kind === 'volume' &&
												editingTarget.index === v
											return (
												<section
													key={volume.start}
													className={styles.volume}
													aria-label={formatVolumeLabel({ index: v + 1 })}
												>
													<div className={`hover-row ${styles.volumeHead}`}>
														{selectMode ? (
															<span className={styles.volumeCheck}>
																<Checkbox
																	checked={(() => {
																		for (let k = volume.start; k < end; k++) {
																			if (!checkedChapters.has(k)) return false
																		}
																		return end > volume.start
																	})()}
																	disabled={busy}
																	onChange={() =>
																		toggleVolumeCheck(volume.start, end)
																	}
																/>
															</span>
														) : null}
														{editingThisVolume && !selectMode ? (
															<TextInput
																className={styles.volumeTitleInput}
																aria-label={t('第 {{value}} 卷标题', {
																	value: v + 1,
																})}
																value={editingTarget.draft}
																autoFocus
																onChange={(draft) =>
																	setEditingTarget({ ...editingTarget, draft })
																}
																onBlur={commitRename}
																onKeyDown={(event) => {
																	if (event.key === 'Enter') commitRename()
																	if (event.key === 'Escape')
																		setEditingTarget(undefined)
																}}
															/>
														) : (
															<button
																type="button"
																className={styles.volumeHeading}
																onClick={() => {
																	if (selectMode && !busy)
																		toggleVolumeCheck(volume.start, end)
																}}
																onDoubleClick={() =>
																	!busy &&
																	!selectMode &&
																	setEditingTarget({
																		kind: 'volume',
																		index: v,
																		draft: volume.title,
																	})
																}
															>
																<span className={styles.volumeName}>
																	{volume.title}
																</span>
																<span className={styles.volumeMeta}>
																	{volume.start + 1 === end
																		? formatChapterLabel({ index: end })
																		: formatChapterRange(volume.start + 1, end)}
																</span>
															</button>
														)}
														{!selectMode && (
															<span
																className={`row-actions ${styles.volumeActions}`}
															>
																<Tooltip text={t('重命名分卷')}>
																	<IconButton
																		icon={Pencil}
																		label={t('重命名分卷')}
																		title={undefined}
																		size={24}
																		iconSize={13}
																		disabled={busy}
																		onClick={() =>
																			setEditingTarget({
																				kind: 'volume',
																				index: v,
																				draft: volume.title,
																			})
																		}
																	/>
																</Tooltip>
																{layout.volumes.length > 1 && (
																	<>
																		<Tooltip text={t('往下挪一章')}>
																			<IconButton
																				icon={ArrowDown}
																				label={t('往下挪一章')}
																				title={undefined}
																				size={24}
																				iconSize={13}
																				disabled={!canNudgeDown || busy}
																				onClick={() =>
																					onChange(
																						nudgeVolume(
																							layout,
																							v,
																							1,
																							layout.chapters.length,
																						),
																					)
																				}
																			/>
																		</Tooltip>
																		<Tooltip text={t('往上收一章')}>
																			<IconButton
																				icon={ArrowUp}
																				label={t('往上收一章')}
																				title={undefined}
																				size={24}
																				iconSize={13}
																				disabled={!canNudgeUp || busy}
																				onClick={() =>
																					onChange(
																						nudgeVolume(
																							layout,
																							v,
																							-1,
																							layout.chapters.length,
																						),
																					)
																				}
																			/>
																		</Tooltip>
																	</>
																)}
																{v > 0 && (
																	<Tooltip text={t('并入上一卷')}>
																		<IconButton
																			icon={Merge}
																			label={t('并入上一卷')}
																			title={undefined}
																			size={24}
																			iconSize={13}
																			disabled={busy}
																			onClick={() =>
																				onChange(mergeVolume(layout, v))
																			}
																		/>
																	</Tooltip>
																)}
																{layout.volumes.length > 1 && (
																	<Tooltip text={t('删除整卷')}>
																		<IconButton
																			icon={Trash2}
																			label={t('删除整卷')}
																			title={undefined}
																			size={24}
																			iconSize={13}
																			disabled={busy}
																			onClick={() => setPendingDeleteVolume(v)}
																		/>
																	</Tooltip>
																)}
															</span>
														)}
													</div>
													<div className={styles.chapterList}>
														{layout.chapters
															.slice(volume.start, end)
															.map((chapter, offset) => {
																const i = volume.start + offset
																const length = chapterLength(layout, i, total)
																const locked =
																	i === 0 || isVolumeStart(layout, i)
																const selected = i === safeChapterIndex
																const checked = checkedChapters.has(i)
																const editingThisChapter =
																	!selectMode &&
																	editingTarget?.kind === 'chapter' &&
																	editingTarget.index === i
																return (
																	<div
																		key={`${chapter.start}-${chapter.end ?? ''}`}
																		className={`hover-row ${styles.chapter} ${
																			selected ? styles.chapterSelected : ''
																		} ${
																			selectMode && checked
																				? styles.chapterChecked
																				: ''
																		}`}
																	>
																		{selectMode ? (
																			<span className={styles.chapterCheck}>
																				<Checkbox
																					checked={checked}
																					disabled={busy}
																					onChange={() => toggleChapterCheck(i)}
																				/>
																			</span>
																		) : null}
																		{editingThisChapter ? (
																			<div className={styles.chapterEditRow}>
																				<span className={styles.index}>
																					{formatChapterNumeral(i)}
																				</span>
																				<TextInput
																					className={styles.chapterTitleInput}
																					aria-label={t('第 {{value}} 章标题', {
																						value: i + 1,
																					})}
																					value={editingTarget.draft}
																					autoFocus
																					onChange={(draft) =>
																						setEditingTarget({
																							...editingTarget,
																							draft,
																						})
																					}
																					onBlur={commitRename}
																					onKeyDown={(event) => {
																						if (event.key === 'Enter')
																							commitRename()
																						if (event.key === 'Escape')
																							setEditingTarget(undefined)
																					}}
																				/>
																			</div>
																		) : (
																			<button
																				type="button"
																				className={styles.chapterMain}
																				aria-current={
																					selected ? 'true' : undefined
																				}
																				onClick={(event) => {
																					if (selectMode) {
																						if (!busy)
																							toggleChapterCheck(
																								i,
																								event.shiftKey,
																							)
																						return
																					}
																					setSelectedChapter(i)
																					setSplitMode(false)
																				}}
																				onDoubleClick={() => {
																					if (!busy && !selectMode)
																						setEditingTarget({
																							kind: 'chapter',
																							index: i,
																							draft: chapter.title,
																						})
																				}}
																			>
																				<span className={styles.index}>
																					{formatChapterNumeral(i)}
																				</span>
																				<span
																					className={styles.chapterName}
																					title={chapter.title}
																				>
																					{chapter.title}
																				</span>
																				<span className={styles.chapterCount}>
																					{t('{{length}} 段', { length })}
																				</span>
																			</button>
																		)}
																		{!editingThisChapter && !selectMode && (
																			<span
																				className={`row-actions ${styles.chapterActions}`}
																			>
																				<Tooltip text={t('重命名')}>
																					<IconButton
																						icon={Pencil}
																						label={t('重命名')}
																						title={undefined}
																						size={24}
																						iconSize={13}
																						disabled={busy}
																						onClick={() =>
																							setEditingTarget({
																								kind: 'chapter',
																								index: i,
																								draft: chapter.title,
																							})
																						}
																					/>
																				</Tooltip>
																				<Tooltip text={t('并入上一章')}>
																					<IconButton
																						icon={Merge}
																						label={t('并入上一章')}
																						title={undefined}
																						size={24}
																						iconSize={13}
																						disabled={locked || busy}
																						onClick={() => {
																							onChange(
																								mergeChapter(layout, i, total),
																							)
																							setSplitMode(false)
																						}}
																					/>
																				</Tooltip>
																				<Tooltip text={t('从此分卷')}>
																					<IconButton
																						icon={SplitSquareVertical}
																						label={t('从此分卷')}
																						title={undefined}
																						size={24}
																						iconSize={13}
																						disabled={locked || busy}
																						onClick={() =>
																							onChange(startVolume(layout, i))
																						}
																					/>
																				</Tooltip>
																			</span>
																		)}
																	</div>
																)
															})}
													</div>
												</section>
											)
										})}
									</div>
								</ScrollArea>
							</div>
							<section
								className={styles.viewerPane}
								aria-label={t('章节正文预览')}
							>
								<header className={styles.viewerHeader}>
									<div className={styles.viewerTitleGroup}>
										<strong className={styles.viewerTitle}>
											{activeChapter
												? `${formatChapterNumeral(safeChapterIndex)} · ${activeChapter.title}`
												: t('正文预览')}
										</strong>
										<span className={styles.meta}>
											{t('共 {{length}} 段', { length: activeChapterLength })}
										</span>
									</div>
									<div className={styles.viewerTools}>
										<Button
											size="sm"
											variant={splitMode ? 'primary' : 'secondary'}
											icon={Scissors}
											disabled={!canSplitActive || busy}
											onClick={() => setSplitMode((prev) => !prev)}
										>
											{splitMode ? t('退出拆分') : t('拆分章节')}
										</Button>
										<Button
											size="sm"
											variant="ghost"
											icon={Trash2}
											disabled={!canDeleteChapter || busy}
											onClick={() => setPendingDeleteChapter(safeChapterIndex)}
										>
											{t('删除本章')}
										</Button>
									</div>
								</header>
								{splitMode && (
									<div className={styles.splitNotice}>
										{t(
											'拆分模式已开启：直接点击下方任意段落（第 2 段起），即可从该段起拆分为新章节。',
										)}
									</div>
								)}
								<ScrollArea className={styles.viewerScroll}>
									{loadingText ? (
										<div className={styles.viewerState}>
											<LoadingState text={t('正在读取章节正文…')} />
										</div>
									) : textError ? (
										<div className={styles.viewerState}>
											<ErrorNotice message={textError} />
										</div>
									) : paragraphs.length === 0 ? (
										<div className={styles.viewerState}>
											<span className={styles.hint}>
												{t('本章暂无文本内容')}
											</span>
										</div>
									) : (
										<div className={styles.paragraphList}>
											{paragraphs.map((item, idx) =>
												splitMode && idx > 0 ? (
													<button
														key={item.index}
														type="button"
														className={`${styles.paragraphItem} ${styles.paragraphSplitTarget}`}
														disabled={busy}
														onClick={() =>
															setPendingSplit({
																offset: idx,
																preview: item.text.slice(0, 80),
																nextTitle: t('{{title}}（续）', {
																	title: activeChapter?.title ?? '',
																}),
															})
														}
													>
														<span className={styles.paragraphNum}>
															{idx + 1}
														</span>
														<span className={styles.paragraphText}>
															{item.text}
														</span>
														<span className={styles.splitHoverBadge}>
															<Scissors
																size={11}
																strokeWidth={1.8}
																aria-hidden="true"
															/>
															{t('从此段拆分为新章')}
														</span>
													</button>
												) : (
													<div
														key={item.index}
														className={styles.paragraphItem}
													>
														<span className={styles.paragraphNum}>
															{idx + 1}
														</span>
														<p className={styles.paragraphText}>{item.text}</p>
													</div>
												),
											)}
										</div>
									)}
								</ScrollArea>
							</section>
						</div>
					</Card>
				)}
				{step === 2 && (
					<Card className={styles.cardBody}>
						<Banner kind="info">
							{t(
								'完成导入后将先执行作品通读、人物设定集整理，并将选中的原书插画自动裁切并对应到各个角色。准备完成后，你可以在设定集里补充人物信息、选择画风并生成角色形象，满意后再开始制作第一章。',
							)}
						</Banner>
						{wizard.illustrations.length > 0 && (
							<section
								className={styles.ideaSection}
								aria-label={t('原书插画参考')}
							>
								<div className={styles.sectionHead}>
									<SectionLabel>
										{t('原书插画参考 · 已选 {{selected}} / {{total}} 张', {
											selected: selectedIllustrations.length,
											total: wizard.illustrations.length,
										})}
									</SectionLabel>
									<div className={styles.illustrationBatchActions}>
										<Button
											size="sm"
											variant="ghost"
											icon={allSelected ? Square : CheckSquare}
											disabled={busy}
											onClick={() =>
												onSelectIllustrations(
													allSelected ? [] : allIllustrationIds,
												)
											}
										>
											{allSelected ? t('取消全选') : t('全选')}
										</Button>
									</div>
								</div>
								<span className={styles.hint}>
									{t(
										'默认全选所有原书插画，为人物形象与服装提供完整参考；可以取消勾选版权页、目录装饰等不需要的图片。',
									)}
								</span>
								<div className={styles.illustrations}>
									{wizard.illustrations.map((candidate, index) => {
										const checked = selectedIllustrations.includes(candidate.id)
										const chapter = formatChapterLabel({
											index: candidate.chapter + 1,
										})
										const coordinate = [
											formatVolumeLabel({ index: candidate.volume + 1 }),
											chapter,
											candidate.paragraph === undefined
												? ''
												: formatParagraphLabel(candidate.paragraph + 1),
										]
											.filter(Boolean)
											.join(' · ')
										const labelText = t('插图 {{value}} · {{chapter}}', {
											value: index + 1,
											chapter,
										})
										return (
											<div
												key={candidate.id}
												className={`${styles.illustrationCard} ${
													checked ? styles.illustrationSelected : ''
												}`}
											>
												<Checkbox
													className={styles.illustration}
													checked={checked}
													disabled={busy}
													onChange={(next) =>
														onSelectIllustrations(
															next
																? [...selectedIllustrations, candidate.id]
																: selectedIllustrations.filter(
																		(id) => id !== candidate.id,
																	),
														)
													}
													label={
														<span className={styles.illustrationBody}>
															{candidate.preview !== undefined && (
																<img
																	src={candidate.preview}
																	alt={t('插图 {{value}}', {
																		value: index + 1,
																	})}
																/>
															)}
															<Tooltip text={coordinate}>
																<span className={styles.illustrationCaption}>
																	{labelText}
																</span>
															</Tooltip>
														</span>
													}
												/>
												{candidate.preview !== undefined && (
													<button
														type="button"
														className={styles.illustrationZoom}
														aria-label={t('放大查看插图 {{value}}', {
															value: index + 1,
														})}
														onClick={() =>
															setZoomIllustration({
																preview: candidate.preview as string,
																label: labelText,
																coordinate,
															})
														}
													>
														<Expand
															size={13}
															strokeWidth={1.8}
															aria-hidden="true"
														/>
													</button>
												)}
											</div>
										)
									})}
								</div>
							</section>
						)}
						<section
							className={styles.ideaSection}
							aria-label={t('额外参考图')}
						>
							<SectionLabel>
								{t('额外参考图（可选 · 已选 {{length}} 张）', {
									length: visualIdea.references.length,
								})}
							</SectionLabel>
							<DropZone
								icon={ImagePlus}
								title={t('补充人物或设定参考图')}
								caption={t(
									'支持多选或拖入 PNG、JPG、WebP（最多 {{cap}} 张），准备阶段会自动匹配角色；进入设定集后仍可随时增删',
									{ cap: referenceCap },
								)}
								aria-label={t('添加参考图')}
								disabled={busy || visualIdea.references.length >= referenceCap}
								onPick={pickReferences}
								onDropFiles={addReferences}
							/>
							{rejectedDrop && (
								<Banner kind="warning">
									{t('参考图只支持 PNG、JPG、WebP。')}
								</Banner>
							)}
							{visualIdea.references.length > 0 && (
								<div className={styles.files}>
									{visualIdea.references.map((path) => (
										<FileRow
											key={path}
											path={path}
											icon={Image}
											tag={t('参考图')}
											onRemove={() =>
												onChangeVisualIdea({
													...visualIdea,
													references: visualIdea.references.filter(
														(item) => item !== path,
													),
												})
											}
										/>
									))}
								</div>
							)}
						</section>
						<div className={styles.toggleRow}>
							<span className={styles.toggleCopy}>
								<strong>{t('自动定稿')}</strong>
								<span className={styles.hint}>
									{t(
										'关闭时会在整理设定集与裁切人物参考后停下，方便你先核对并选择画风。',
									)}
								</span>
							</span>
							<Toggle
								on={layout.autoFinalize}
								disabled={busy}
								aria-label={t('自动定稿')}
								onChange={(autoFinalize) =>
									onChange({ ...layout, autoFinalize })
								}
							/>
						</div>
						<div className={styles.toggleRow}>
							<span className={styles.toggleCopy}>
								<strong>{t('第一章做完后停下')}</strong>
								<span className={styles.hint}>
									{t('先看第一章成片效果，满意后再继续批量制作后续章节。')}
								</span>
							</span>
							<Toggle
								on={layout.confirmFirstChapter}
								disabled={busy}
								aria-label={t('第一章做完后停下')}
								onChange={(confirmFirstChapter) =>
									onChange({ ...layout, confirmFirstChapter })
								}
							/>
						</div>
					</Card>
				)}
				<footer className={styles.footer}>
					{step === 1 && canReturnToFiles ? (
						<Button
							variant="ghost"
							icon={ArrowLeft}
							className={styles.footerBack}
							disabled={busy}
							onClick={() => onStepChange(0)}
						>
							{t('上一步')}
						</Button>
					) : step === 2 ? (
						<Button
							variant="ghost"
							icon={ArrowLeft}
							className={styles.footerBack}
							disabled={busy}
							onClick={() => onStepChange(1)}
						>
							{t('上一步')}
						</Button>
					) : null}
					<span className={styles.footerActions}>
						{step === 1 ? (
							<>
								<Button
									variant="ghost"
									disabled={busy}
									onClick={() => onStepChange(2)}
								>
									{t('跳过核对')}
								</Button>
								<Button
									variant="primary"
									icon={ArrowRight}
									disabled={busy || !valid}
									onClick={() => onStepChange(2)}
								>
									{t('下一步')}
								</Button>
							</>
						) : (
							<>
								{busy && progress && (
									<span className={styles.footerProgress}>{t(progress)}</span>
								)}
								{busy && onCancel ? (
									<Button variant="ghost" onClick={onCancel}>
										{t('取消')}
									</Button>
								) : null}
								<Button
									variant="primary"
									icon={WandSparkles}
									loading={busy}
									disabled={busy}
									onClick={() => onFinish()}
								>
									{t('开始准备')}
								</Button>
							</>
						)}
					</span>
				</footer>
			</div>
			<ConfirmDialog
				open={pendingDeleteChapter !== undefined}
				title={t('删除章节')}
				message={
					pendingDeleteChapter !== undefined &&
					layout.chapters[pendingDeleteChapter]
						? t(
								'确定删除《{{title}}》（共 {{length}} 段）？删除后本章不会出现在编排目录与作品正文中，但完整原文仍会保留供后续通读、设定集与 Agent 参考；核对完成前可随时点「恢复默认划分」还原。',
								{
									title: layout.chapters[pendingDeleteChapter].title,
									length: chapterLength(layout, pendingDeleteChapter, total),
								},
							)
						: ''
				}
				confirmLabel={t('删除本章')}
				danger
				busy={busy}
				onConfirm={confirmDeleteChapter}
				onCancel={() => setPendingDeleteChapter(undefined)}
			/>
			<ConfirmDialog
				open={pendingBatchDelete}
				title={t('批量删除 {{count}} 章', { count: checkedChapters.size })}
				message={(() => {
					const sorted = [...checkedChapters].sort((a, b) => a - b)
					const sample = sorted
						.slice(0, 5)
						.map((idx) => `《${layout.chapters[idx]?.title ?? ''}》`)
						.join('、')
					const listText =
						sorted.length > 5
							? t('{{sample}} 等 {{count}} 章', {
									sample,
									count: sorted.length,
								})
							: sample
					return t(
						'确定删除 {{list}}？删除后这些章节不会出现在编排目录与作品正文中，但完整原文仍会保留供后续通读、设定集与 Agent 参考；核对完成前可随时点「恢复默认划分」还原。',
						{ list: listText },
					)
				})()}
				confirmLabel={t('删除所选')}
				danger
				busy={busy}
				onConfirm={confirmBatchDelete}
				onCancel={() => setPendingBatchDelete(false)}
			/>
			<ConfirmDialog
				open={pendingDeleteVolume !== undefined}
				title={t('删除分卷')}
				message={
					pendingDeleteVolume !== undefined &&
					layout.volumes[pendingDeleteVolume]
						? (() => {
								const vol = layout.volumes[pendingDeleteVolume]
								const volEnd =
									layout.volumes[pendingDeleteVolume + 1]?.start ??
									layout.chapters.length
								return t(
									'确定删除分卷《{{title}}》及其包含的 {{count}} 章？删除后这些内容不会出现在编排目录与作品正文中，但完整原文仍会保留供后续通读、设定集与 Agent 参考；核对完成前可随时点「恢复默认划分」还原。',
									{
										title: vol.title,
										count: volEnd - vol.start,
									},
								)
							})()
						: ''
				}
				confirmLabel={t('删除整卷')}
				danger
				busy={busy}
				onConfirm={confirmDeleteVolume}
				onCancel={() => setPendingDeleteVolume(undefined)}
			/>
			<Modal
				open={pendingSplit !== undefined}
				title={t('确认拆分章节')}
				width={480}
				closeDisabled={busy}
				onClose={() => setPendingSplit(undefined)}
				footer={
					<>
						<Button
							variant="ghost"
							disabled={busy}
							onClick={() => setPendingSplit(undefined)}
						>
							{t('取消')}
						</Button>
						<Button
							variant="primary"
							icon={Scissors}
							disabled={busy || !pendingSplit?.nextTitle.trim()}
							onClick={confirmSplit}
						>
							{t('确认拆分')}
						</Button>
					</>
				}
			>
				{pendingSplit && activeChapter && (
					<div className={styles.splitConfirmBody}>
						<p className={styles.splitConfirmSummary}>
							{t(
								'将《{{title}}》从第 {{offset}} 段起拆分为两章：前半章保留第 1–{{prev}} 段，后半章包含第 {{offset}}–{{end}} 段。',
								{
									title: activeChapter.title,
									offset: pendingSplit.offset + 1,
									prev: pendingSplit.offset,
									end: activeChapterLength,
								},
							)}
						</p>
						<div className={styles.splitConfirmExcerpt}>
							<span className={styles.splitConfirmLabel}>
								{t('新章起始段预览')}
							</span>
							<p>{pendingSplit.preview}</p>
						</div>
						<Field label={t('新章节标题')}>
							<TextInput
								value={pendingSplit.nextTitle}
								autoFocus
								onChange={(nextTitle) =>
									setPendingSplit({ ...pendingSplit, nextTitle })
								}
								onKeyDown={(event) => {
									if (event.key === 'Enter' && pendingSplit.nextTitle.trim())
										confirmSplit()
								}}
							/>
						</Field>
					</div>
				)}
			</Modal>
			<Modal
				open={zoomIllustration !== undefined}
				title={zoomIllustration?.label ?? ''}
				width={680}
				onClose={() => setZoomIllustration(undefined)}
			>
				{zoomIllustration && (
					<div className={styles.zoomBody}>
						<img
							src={zoomIllustration.preview}
							alt={zoomIllustration.label}
							className={styles.zoomImage}
						/>
						<span className={styles.hint}>{zoomIllustration.coordinate}</span>
					</div>
				)}
			</Modal>
		</Page>
	)
}
