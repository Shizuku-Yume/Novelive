import { ChevronDown, Clapperboard } from 'lucide-react'
import {
	type CSSProperties,
	type ReactNode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from 'react'
import { chapterPrefix, formatChapterNumeral } from '../../format/chapter'
import { scoped } from '../../i18n'
import { StatusWord, type StatusWordTone } from '../content/StatusWord'
import { Checkbox } from '../controls/Checkbox'
import { ScrollArea } from '../layout/ScrollArea'
import styles from './ChapterNav.module.css'

const t = scoped('kit')

const AUTO_VIRTUALIZE_THRESHOLD = 80
const VOLUME_HEAD_ESTIMATE = 44
const CHAPTER_ROW_ESTIMATE = 52
const SCENE_ROW_ESTIMATE = 40
const SCENE_ROW_GAP = 2
const SCENE_LIST_PADDING = 8
const DETAIL_ESTIMATE = 48
const OVERSCAN = 8
const INITIAL_WINDOW = 24
const FALLBACK_VIEWPORT_HEIGHT = 600

export interface ChapterNavScene {
	readonly sceneId: string
	/** 1-based 显示序号覆盖；未传时按列表位置展示 */
	readonly index?: number
	readonly title: string
	readonly meta?: ReactNode
}

export interface ChapterNavChapter {
	readonly chapterId: string
	/** 章序号（如 "01"）；目录里有标题自带章号时整列不显示 */
	readonly numberLabel?: string
	readonly title: string
	readonly status?: string
	readonly statusTone?: StatusWordTone
	/** 不参与改编 / 仅参考 */
	readonly excluded?: boolean
	readonly scenes?: readonly ChapterNavScene[]
}

export interface ChapterNavVolume {
	readonly volumeId: string
	readonly title: string
	readonly meta?: ReactNode
	readonly chapters: readonly ChapterNavChapter[]
}

export interface ChapterNavProps {
	volumes: readonly ChapterNavVolume[]
	activeChapterId?: string | null
	activeSceneId?: string | null
	/** 受控展开章集合；省略时默认展开 activeChapterId */
	expandedChapterIds?: ReadonlySet<string>
	onSelectChapter?: (chapterId: string, volumeId: string) => void
	onSelectScene?: (chapterId: string, sceneId: string, volumeId: string) => void
	selectable?: boolean
	selectedChapterIds?: ReadonlySet<string>
	onToggleSelectChapter?: (chapterId: string, selected: boolean) => void
	onToggleSelectVolume?: (volumeId: string, selected: boolean) => void
	renderExtra?: (
		chapter: ChapterNavChapter,
		volume: ChapterNavVolume,
	) => ReactNode
	renderActions?: (
		chapter: ChapterNavChapter,
		volume: ChapterNavVolume,
	) => ReactNode
	renderDetail?: (
		chapter: ChapterNavChapter,
		volume: ChapterNavVolume,
	) => ReactNode
	emptyText?: ReactNode
	/** 显式开关虚拟滚动；默认总章数 >= 80 时自动启用窗口化渲染 */
	virtualize?: boolean
	/** 'fill' 内置 ScrollArea 占满父容器，'auto' 跟随外层滚动容器 */
	height?: 'fill' | 'auto'
	/** 章节行间展示 1px --hairline 分隔线（制作台看板用） */
	divided?: boolean
	/** 允许点击卷头折叠/展开分卷（默认 false；多卷原文阅读器开启） */
	collapsibleVolumes?: boolean
	className?: string
	testId?: string
}

type FlatEntry =
	| {
			readonly kind: 'volume'
			readonly key: string
			readonly volume: ChapterNavVolume
	  }
	| {
			readonly kind: 'chapter'
			readonly key: string
			readonly volume: ChapterNavVolume
			readonly chapter: ChapterNavChapter
			readonly indexInVolume: number
	  }

function inferStatusTone(status: string): StatusWordTone {
	if (
		status === t('待确认') ||
		status === t('需要处理') ||
		status === t('出错')
	) {
		return 'danger'
	}
	if (status === t('已发布')) return 'success'
	return 'neutral'
}

function findScrollContainer(el: HTMLElement | null): HTMLElement | Window {
	let node = el?.parentElement ?? null
	while (node) {
		if (node.hasAttribute('data-scroll-viewport')) return node
		const { overflowY } = window.getComputedStyle(node)
		if (
			overflowY === 'auto' ||
			overflowY === 'scroll' ||
			overflowY === 'overlay'
		) {
			return node
		}
		node = node.parentElement
	}
	return window
}

function lowerBound(offsets: readonly number[], value: number): number {
	let lo = 0
	let hi = offsets.length - 1
	while (lo < hi) {
		const mid = (lo + hi) >>> 1
		if (offsets[mid + 1] <= value) {
			lo = mid + 1
		} else {
			hi = mid
		}
	}
	return lo
}

function upperBound(offsets: readonly number[], value: number): number {
	let lo = 0
	let hi = offsets.length - 1
	while (lo < hi) {
		const mid = (lo + hi) >>> 1
		if (offsets[mid] < value) {
			lo = mid + 1
		} else {
			hi = mid
		}
	}
	return lo
}

/** 卷/章/场次统一目录：剧本、制作台看板、审阅回看与播放器共用 */
export function ChapterNav({
	volumes,
	activeChapterId = null,
	activeSceneId = null,
	expandedChapterIds,
	onSelectChapter,
	onSelectScene,
	selectable = false,
	selectedChapterIds,
	onToggleSelectChapter,
	onToggleSelectVolume,
	renderExtra,
	renderActions,
	renderDetail,
	emptyText,
	virtualize,
	height = 'auto',
	divided = false,
	collapsibleVolumes = false,
	className,
	testId,
}: ChapterNavProps) {
	const totalChapters = useMemo(
		() => volumes.reduce((sum, vol) => sum + vol.chapters.length, 0),
		[volumes],
	)

	// 原书标题自带章号时不再叠一列序号：封面、序章会让两套数字错开。
	const numbered = useMemo(
		() =>
			!volumes.some((vol) =>
				vol.chapters.some((ch) => chapterPrefix.test(ch.title)),
			),
		[volumes],
	)

	const shouldVirtualize =
		virtualize === true ||
		(virtualize !== false && totalChapters >= AUTO_VIRTUALIZE_THRESHOLD)

	const isChapterExpanded = useCallback(
		(chapterId: string): boolean => {
			if (expandedChapterIds) return expandedChapterIds.has(chapterId)
			return activeChapterId !== null && chapterId === activeChapterId
		},
		[expandedChapterIds, activeChapterId],
	)
	const [collapsedVolumes, setCollapsedVolumes] = useState<ReadonlySet<string>>(
		() => new Set(),
	)
	const canCollapseVolumes = collapsibleVolumes && volumes.length > 1
	const toggleVolume = useCallback((volumeId: string) => {
		setCollapsedVolumes((prev) => {
			const next = new Set(prev)
			if (next.has(volumeId)) next.delete(volumeId)
			else next.add(volumeId)
			return next
		})
	}, [])

	useEffect(() => {
		if (!activeChapterId) return
		const owner = volumes.find((vol) =>
			vol.chapters.some((ch) => ch.chapterId === activeChapterId),
		)
		if (owner) {
			setCollapsedVolumes((prev) => {
				if (!prev.has(owner.volumeId)) return prev
				const next = new Set(prev)
				next.delete(owner.volumeId)
				return next
			})
		}
	}, [activeChapterId, volumes])

	const entries = useMemo<FlatEntry[]>(() => {
		if (!shouldVirtualize) return []
		const flat: FlatEntry[] = []
		for (const volume of volumes) {
			flat.push({
				kind: 'volume',
				key: `v:${volume.volumeId}`,
				volume,
			})
			if (canCollapseVolumes && collapsedVolumes.has(volume.volumeId)) continue
			for (let i = 0; i < volume.chapters.length; i += 1) {
				const chapter = volume.chapters[i]
				flat.push({
					kind: 'chapter',
					key: `c:${volume.volumeId}:${chapter.chapterId}`,
					volume,
					chapter,
					indexInVolume: i,
				})
			}
		}
		return flat
	}, [shouldVirtualize, volumes, canCollapseVolumes, collapsedVolumes])

	const internalViewportRef = useRef<HTMLDivElement>(null)
	const listRef = useRef<HTMLDivElement>(null)
	const measuredHeightsRef = useRef<Map<string, number>>(new Map())
	const observedNodesRef = useRef<Map<Element, string>>(new Map())
	const roRef = useRef<ResizeObserver | null>(null)
	const measureRafRef = useRef<number | null>(null)
	const [measureTick, setMeasureTick] = useState(0)

	const estimateEntryHeight = useCallback(
		(entry: FlatEntry): number => {
			if (entry.kind === 'volume') return VOLUME_HEAD_ESTIMATE
			if (!isChapterExpanded(entry.chapter.chapterId)) {
				return CHAPTER_ROW_ESTIMATE
			}
			const sceneCount = entry.chapter.scenes?.length ?? 0
			const sceneHeight =
				sceneCount > 0
					? SCENE_LIST_PADDING +
						sceneCount * SCENE_ROW_ESTIMATE +
						(sceneCount - 1) * SCENE_ROW_GAP
					: 0
			const detailHeight = renderDetail ? DETAIL_ESTIMATE : 0
			return CHAPTER_ROW_ESTIMATE + detailHeight + sceneHeight
		},
		[isChapterExpanded, renderDetail],
	)

	const prefixOffsets = useMemo(() => {
		// 依赖 measureTick 让已测行高同步更新前缀和
		void measureTick
		const offsets = new Array<number>(entries.length + 1)
		offsets[0] = 0
		const measured = measuredHeightsRef.current
		for (let i = 0; i < entries.length; i += 1) {
			const entry = entries[i]
			const h = measured.get(entry.key) ?? estimateEntryHeight(entry)
			offsets[i + 1] = offsets[i] + h
		}
		return offsets
	}, [entries, estimateEntryHeight, measureTick])

	const prefixOffsetsRef = useRef(prefixOffsets)
	prefixOffsetsRef.current = prefixOffsets

	// 当条目大量更换时清理陈旧测量缓存，避免内存累积
	useEffect(() => {
		if (!shouldVirtualize) return
		const map = measuredHeightsRef.current
		if (map.size <= entries.length + 200) return
		const activeKeys = new Set(entries.map((e) => e.key))
		for (const key of map.keys()) {
			if (!activeKeys.has(key)) map.delete(key)
		}
	}, [shouldVirtualize, entries])

	const [range, setRange] = useState<{ start: number; end: number }>(() => ({
		start: 0,
		end: Math.min(entries.length, INITIAL_WINDOW),
	}))

	const computeVisibleRange = useCallback(
		(scrollTarget: HTMLElement | Window, offsets: readonly number[]) => {
			const count = offsets.length - 1
			if (count <= 0) {
				setRange((prev) =>
					prev.start === 0 && prev.end === 0 ? prev : { start: 0, end: 0 },
				)
				return
			}

			const listEl = listRef.current
			let visibleTop = 0
			let viewportHeight = FALLBACK_VIEWPORT_HEIGHT

			if (listEl) {
				const listRect = listEl.getBoundingClientRect()
				if (scrollTarget instanceof HTMLElement) {
					viewportHeight = scrollTarget.clientHeight || FALLBACK_VIEWPORT_HEIGHT
					const targetRect = scrollTarget.getBoundingClientRect()
					const listTopInViewport = listRect.top - targetRect.top
					visibleTop = Math.max(0, -listTopInViewport)
				} else {
					viewportHeight = window.innerHeight || FALLBACK_VIEWPORT_HEIGHT
					visibleTop = Math.max(0, -listRect.top)
				}
			}

			const visibleBottom = visibleTop + viewportHeight
			const rawStart = lowerBound(offsets, visibleTop)
			const rawEnd = upperBound(offsets, visibleBottom)
			const nextStart = Math.max(0, rawStart - OVERSCAN)
			const nextEnd = Math.min(
				count,
				Math.max(nextStart + 1, rawEnd + OVERSCAN),
			)

			setRange((prev) =>
				prev.start === nextStart && prev.end === nextEnd
					? prev
					: { start: nextStart, end: nextEnd },
			)
		},
		[],
	)

	useLayoutEffect(() => {
		if (!shouldVirtualize) return

		const scrollTarget =
			height === 'fill'
				? (internalViewportRef.current ?? window)
				: findScrollContainer(listRef.current)

		computeVisibleRange(scrollTarget, prefixOffsetsRef.current)

		let scrollRaf: number | null = null
		const scheduleRange = () => {
			if (scrollRaf !== null) return
			scrollRaf = window.requestAnimationFrame(() => {
				scrollRaf = null
				computeVisibleRange(scrollTarget, prefixOffsetsRef.current)
			})
		}

		scrollTarget.addEventListener('scroll', scheduleRange, { passive: true })

		let resizeObserver: ResizeObserver | null = null
		if (scrollTarget instanceof HTMLElement) {
			resizeObserver = new ResizeObserver(scheduleRange)
			resizeObserver.observe(scrollTarget)
		} else {
			window.addEventListener('resize', scheduleRange, { passive: true })
		}

		return () => {
			scrollTarget.removeEventListener('scroll', scheduleRange)
			if (resizeObserver) {
				resizeObserver.disconnect()
			} else {
				window.removeEventListener('resize', scheduleRange)
			}
			if (scrollRaf !== null) window.cancelAnimationFrame(scrollRaf)
		}
	}, [shouldVirtualize, height, computeVisibleRange])

	// 条目高度变化（展开/收起、列表变动或 detail 撑开）后同步刷新窗口
	useLayoutEffect(() => {
		if (!shouldVirtualize) return
		const scrollTarget =
			height === 'fill'
				? (internalViewportRef.current ?? window)
				: findScrollContainer(listRef.current)
		computeVisibleRange(scrollTarget, prefixOffsets)
	}, [shouldVirtualize, height, computeVisibleRange, prefixOffsets])

	// 激活章变化或滚动区尺寸变化时同步滚入可见区（跨卷跳转、搜索命中或窄屏缩放不丢位置感）
	useLayoutEffect(() => {
		if (!activeChapterId) return
		const scrollTarget =
			height === 'fill'
				? (internalViewportRef.current ?? window)
				: findScrollContainer(listRef.current)
		const sync = () => {
			if (shouldVirtualize) {
				const idx = entries.findIndex(
					(e) =>
						e.kind === 'chapter' && e.chapter.chapterId === activeChapterId,
				)
				if (idx < 0) return
				const offsets = prefixOffsetsRef.current
				const itemTop = offsets[idx] ?? 0
				const itemBottom = offsets[idx + 1] ?? itemTop + CHAPTER_ROW_ESTIMATE
				if (scrollTarget instanceof HTMLElement) {
					const viewTop = scrollTarget.scrollTop
					const viewBottom = viewTop + scrollTarget.clientHeight
					if (itemTop < viewTop || itemBottom > viewBottom) {
						const targetTop =
							itemTop -
							scrollTarget.clientHeight / 2 +
							(itemBottom - itemTop) / 2
						scrollTarget.scrollTop = Math.max(0, Math.round(targetTop))
					}
				}
				computeVisibleRange(scrollTarget, offsets)
				return
			}
			const el = listRef.current?.querySelector<HTMLElement>(
				`[data-chapter-id="${CSS.escape(activeChapterId)}"]`,
			)
			if (!el) return
			if (scrollTarget instanceof HTMLElement) {
				const viewRect = scrollTarget.getBoundingClientRect()
				const elRect = el.getBoundingClientRect()
				if (elRect.top < viewRect.top || elRect.bottom > viewRect.bottom) {
					const delta =
						elRect.top -
						viewRect.top -
						scrollTarget.clientHeight / 2 +
						elRect.height / 2
					scrollTarget.scrollTop = Math.max(
						0,
						Math.round(scrollTarget.scrollTop + delta),
					)
				}
			} else {
				el.scrollIntoView({ block: 'center' })
			}
		}
		sync()
		if (!(scrollTarget instanceof HTMLElement)) return
		// 首次观察也会回调；尺寸未变时不能覆盖用户刚完成的滚动。
		let width = scrollTarget.clientWidth
		let viewportHeight = scrollTarget.clientHeight
		const ro = new ResizeObserver(() => {
			if (
				width === scrollTarget.clientWidth &&
				viewportHeight === scrollTarget.clientHeight
			)
				return
			width = scrollTarget.clientWidth
			viewportHeight = scrollTarget.clientHeight
			sync()
		})
		ro.observe(scrollTarget)
		return () => ro.disconnect()
	}, [activeChapterId, shouldVirtualize, entries, height, computeVisibleRange])

	useEffect(() => {
		if (!shouldVirtualize) return
		const ro = new ResizeObserver((records) => {
			let changed = false
			for (const record of records) {
				const key = observedNodesRef.current.get(record.target)
				if (!key) continue
				const nextHeight = record.borderBoxSize?.[0]?.blockSize
					? Math.round(record.borderBoxSize[0].blockSize)
					: Math.round(record.target.getBoundingClientRect().height)
				if (nextHeight <= 0) continue
				const prevHeight = measuredHeightsRef.current.get(key)
				if (
					prevHeight === undefined ||
					Math.abs(prevHeight - nextHeight) > 0.5
				) {
					measuredHeightsRef.current.set(key, nextHeight)
					changed = true
				}
			}
			if (changed && measureRafRef.current === null) {
				measureRafRef.current = window.requestAnimationFrame(() => {
					measureRafRef.current = null
					setMeasureTick((n) => n + 1)
				})
			}
		})
		roRef.current = ro
		for (const node of observedNodesRef.current.keys()) {
			ro.observe(node)
		}
		return () => {
			ro.disconnect()
			roRef.current = null
			if (measureRafRef.current !== null) {
				window.cancelAnimationFrame(measureRafRef.current)
				measureRafRef.current = null
			}
		}
	}, [shouldVirtualize])

	const bindMeasuredNode = useCallback(
		(key: string) => (node: HTMLDivElement | null) => {
			for (const [el, existingKey] of observedNodesRef.current.entries()) {
				if (existingKey === key && el !== node) {
					roRef.current?.unobserve(el)
					observedNodesRef.current.delete(el)
				}
			}
			if (!node) return
			observedNodesRef.current.set(node, key)
			roRef.current?.observe(node)
		},
		[],
	)

	const renderVolumeHeader = (volume: ChapterNavVolume) => {
		const volumeSelected =
			selectable &&
			volume.chapters.length > 0 &&
			volume.chapters.every((c) => selectedChapterIds?.has(c.chapterId))
		const collapsed =
			canCollapseVolumes && collapsedVolumes.has(volume.volumeId)

		return (
			<div className={styles.volumeHeader} data-volume-id={volume.volumeId}>
				{selectable && onToggleSelectVolume ? (
					<Checkbox
						checked={volumeSelected}
						onChange={(next) => onToggleSelectVolume(volume.volumeId, next)}
					/>
				) : null}
				{canCollapseVolumes ? (
					<button
						type="button"
						className={styles.volumeToggle}
						aria-expanded={!collapsed}
						onClick={() => toggleVolume(volume.volumeId)}
					>
						<ChevronDown
							size={14}
							strokeWidth={1.8}
							className={[
								styles.volumeChevron,
								collapsed && styles.volumeChevronCollapsed,
							]
								.filter(Boolean)
								.join(' ')}
							aria-hidden="true"
						/>
						<span className={styles.volumeTitle}>{volume.title}</span>
						{volume.meta ? (
							<span className={styles.volumeMeta}>{volume.meta}</span>
						) : null}
					</button>
				) : (
					<>
						<h3 className={styles.volumeTitle}>{volume.title}</h3>
						{volume.meta ? (
							<span className={styles.volumeMeta}>{volume.meta}</span>
						) : null}
					</>
				)}
			</div>
		)
	}

	const renderChapterEntry = (
		volume: ChapterNavVolume,
		chapter: ChapterNavChapter,
		indexInVolume: number,
	) => {
		const isActiveChapter = chapter.chapterId === activeChapterId
		const isExpanded = isChapterExpanded(chapter.chapterId)
		const isSelected = selectedChapterIds?.has(chapter.chapterId) ?? false
		const numText =
			numbered && (chapter.numberLabel ?? formatChapterNumeral(indexInVolume))
		const statusLabel =
			chapter.status ?? (chapter.excluded ? t('仅参考') : undefined)
		const statusTone: StatusWordTone = chapter.excluded
			? (chapter.statusTone ?? 'neutral')
			: (chapter.statusTone ??
				(statusLabel ? inferStatusTone(statusLabel) : 'neutral'))

		const extra = renderExtra?.(chapter, volume)
		const actions = renderActions?.(chapter, volume)
		const detail = isExpanded ? renderDetail?.(chapter, volume) : null
		const scenes = isExpanded ? chapter.scenes : undefined

		return (
			<div
				className={styles.chapterEntry}
				data-chapter-id={chapter.chapterId}
				data-active={isActiveChapter ? 'true' : 'false'}
				data-excluded={chapter.excluded ? 'true' : undefined}
			>
				<div className={styles.chapterLine}>
					{selectable ? (
						<Checkbox
							checked={isSelected}
							onChange={(next) =>
								onToggleSelectChapter?.(chapter.chapterId, next)
							}
							className={styles.rowCheck}
						/>
					) : null}
					<button
						type="button"
						className={[
							styles.chapterRow,
							isActiveChapter && styles.chapterRowSelected,
							chapter.excluded && styles.chapterRowExcluded,
						]
							.filter(Boolean)
							.join(' ')}
						aria-current={isActiveChapter ? 'true' : undefined}
						aria-expanded={
							chapter.scenes?.length || renderDetail ? isExpanded : undefined
						}
						onClick={() =>
							onSelectChapter?.(chapter.chapterId, volume.volumeId)
						}
					>
						{numText ? (
							<span className={styles.chapterNum}>{numText}</span>
						) : null}
						<span className={styles.chapterTitle}>{chapter.title}</span>
						{extra ? (
							<span className={styles.chapterExtra}>{extra}</span>
						) : null}
						{statusLabel ? (
							<StatusWord tone={statusTone} className={styles.chapterStatus}>
								{statusLabel}
							</StatusWord>
						) : null}
					</button>
					{actions ? <div className={styles.rowActions}>{actions}</div> : null}
				</div>

				{detail ? <div className={styles.chapterDetail}>{detail}</div> : null}

				{scenes && scenes.length > 0 ? (
					<div className={styles.chapterScenes}>
						{scenes.map((scene, sceneIdx) => {
							const isActiveScene =
								scene.sceneId === activeSceneId &&
								(activeChapterId === null || isActiveChapter)
							const sceneNum = String(scene.index ?? sceneIdx + 1).padStart(
								2,
								'0',
							)
							return (
								<button
									key={scene.sceneId}
									type="button"
									className={[
										styles.sceneRow,
										isActiveScene && styles.sceneRowActive,
									]
										.filter(Boolean)
										.join(' ')}
									aria-current={isActiveScene ? 'true' : undefined}
									data-scene-id={scene.sceneId}
									onClick={() =>
										onSelectScene?.(
											chapter.chapterId,
											scene.sceneId,
											volume.volumeId,
										)
									}
								>
									<Clapperboard
										size={14}
										strokeWidth={1.8}
										className={styles.sceneIcon}
										aria-hidden="true"
									/>
									<span className={styles.sceneNum}>{sceneNum}</span>
									<span className={styles.sceneTitle}>{scene.title}</span>
									{scene.meta ? (
										<span className={styles.sceneMeta}>{scene.meta}</span>
									) : null}
								</button>
							)
						})}
					</div>
				) : null}
			</div>
		)
	}

	const renderBody = () => {
		if (volumes.length === 0 || totalChapters === 0) {
			return (
				<p className={styles.empty}>{emptyText ?? t('没有符合条件的章节')}</p>
			)
		}

		if (shouldVirtualize) {
			const clampedStart = Math.min(range.start, entries.length)
			const clampedEnd = Math.min(
				Math.max(clampedStart, range.end),
				entries.length,
			)
			const totalHeight = prefixOffsets[entries.length] ?? 0
			const topSpacer = prefixOffsets[clampedStart] ?? 0
			const bottomSpacer = Math.max(
				0,
				totalHeight - (prefixOffsets[clampedEnd] ?? totalHeight),
			)
			const visibleSlice = entries.slice(clampedStart, clampedEnd)

			return (
				<div
					ref={listRef}
					className={styles.list}
					data-virtualized="true"
					data-total-chapters={totalChapters}
				>
					{topSpacer > 0 ? (
						<div
							className={styles.virtualSpacer}
							style={
								{ '--virtual-spacer-h': `${topSpacer}px` } as CSSProperties
							}
							aria-hidden="true"
						/>
					) : null}
					{visibleSlice.map((entry) => (
						<div key={entry.key} ref={bindMeasuredNode(entry.key)}>
							{entry.kind === 'volume'
								? renderVolumeHeader(entry.volume)
								: renderChapterEntry(
										entry.volume,
										entry.chapter,
										entry.indexInVolume,
									)}
						</div>
					))}
					{bottomSpacer > 0 ? (
						<div
							className={styles.virtualSpacer}
							style={
								{ '--virtual-spacer-h': `${bottomSpacer}px` } as CSSProperties
							}
							aria-hidden="true"
						/>
					) : null}
				</div>
			)
		}

		return (
			<div
				ref={listRef}
				className={styles.list}
				data-virtualized="false"
				data-total-chapters={totalChapters}
			>
				{volumes.map((volume) => {
					const collapsed =
						canCollapseVolumes && collapsedVolumes.has(volume.volumeId)
					return (
						<section key={volume.volumeId} className={styles.volumeSection}>
							{renderVolumeHeader(volume)}
							{!collapsed
								? volume.chapters.map((chapter, idx) => (
										<div key={chapter.chapterId}>
											{renderChapterEntry(volume, chapter, idx)}
										</div>
									))
								: null}
						</section>
					)
				})}
			</div>
		)
	}

	const rootClasses = [
		styles.root,
		height === 'fill' && styles.rootFill,
		divided && styles.divided,
		className,
	]
		.filter(Boolean)
		.join(' ')

	if (height === 'fill') {
		return (
			<nav className={rootClasses} data-testid={testId}>
				<ScrollArea
					className={styles.scrollFill}
					viewportRef={internalViewportRef}
				>
					{renderBody()}
				</ScrollArea>
			</nav>
		)
	}

	return (
		<nav className={rootClasses} data-testid={testId}>
			{renderBody()}
		</nav>
	)
}
