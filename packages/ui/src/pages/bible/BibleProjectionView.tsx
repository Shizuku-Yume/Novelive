import {
	ChevronLeft,
	ChevronRight,
	FolderOpen,
	Hammer,
	Image as ImageIcon,
	RefreshCw,
	RotateCcw,
} from 'lucide-react'
import {
	type KeyboardEvent as ReactKeyboardEvent,
	useCallback,
	useEffect,
	useRef,
	useState,
} from 'react'
import {
	Banner,
	Button,
	ButtonLink,
	Chip,
	CompactSelect,
	EmptyState,
	ErrorNotice,
	IconButton,
	Modal,
	ScrollArea,
	SectionLabel,
	Skeleton,
	Spinner,
	Tooltip,
} from '../../components'
import { Dropdown } from '../../components/Dropdown'
import { SlidingIndicator } from '../../components/SlidingIndicator'
import { scoped } from '../../i18n'
import { workRoute } from '../../routes/production'
import styles from './BiblePage.module.css'
import {
	assetResourceUrl,
	type Bible,
	type BibleEntry,
	type BibleLocation,
	nameOrSlug,
} from './bibleHelpers'
import { CharacterDetail, CharacterRail } from './CharacterDetail'
import { type CategoryKey, categories, icons } from './categories'
import { ForeshadowingView } from './ForeshadowingView'
import { GlossaryTable } from './GlossaryTable'
import { IndexPane } from './IndexPane'
import { LocationCard, LocationRail } from './LocationCard'
import { OverflowMenu } from './OverflowMenu'
import { Occurrences } from './occurrences'
import { RelationList } from './RelationCard'
import { StylesView } from './StylesView'
import { TimelineView } from './TimelineView'
import { UndoToastStack } from './UndoToast'
import type {
	BibleProjectionData,
	ConflictItem,
	IndexRow,
} from './useBibleProjection'

const t = scoped('bible')

/** 一条冲突的内联渲染参数：各分类卡片/行接收后挂在受影响字段或条目内 */
export interface ConflictRenderProps {
	conflicts: readonly ConflictItem[]
	pendingIds: ReadonlySet<string>
	conflictFocusKey: string | undefined
	onAdopt: (item: ConflictItem) => void
	onKeepOriginal: (item: ConflictItem) => void
}

/** 三种工作台布局：三栏（角色/地点）、两栏（关系/风格）、满幅（时间线/伏笔/术语） */
const layoutOf: Record<CategoryKey, 'three' | 'two' | 'full'> = {
	characters: 'three',
	locations: 'three',
	relations: 'two',
	styles: 'two',
	timeline: 'full',
	foreshadowing: 'full',
	glossary: 'full',
}

/** 冷载骨架：索引列 + 档案列的结构占位（Skeleton 自带 150ms 延迟，快 IPC 不闪） */
function CodexSkeleton() {
	return (
		<div className={styles.skeletonWrap} data-testid="bible-skeleton">
			<div className={styles.skeletonIndex}>
				<Skeleton height={30} radius="var(--radius-md)" delay={150} />
				{[0, 1, 2, 3, 4].map((row) => (
					<Skeleton
						key={row}
						height={52}
						radius="var(--radius-md)"
						delay={150}
					/>
				))}
			</div>
			<div className={styles.skeletonMain}>
				<Skeleton
					height={28}
					width="38%"
					radius="var(--radius-md)"
					delay={150}
				/>
				<Skeleton height={16} width="72%" delay={150} />
				<Skeleton height={16} width="64%" delay={150} />
				<Skeleton height={16} width="80%" delay={150} />
				<Skeleton height={120} radius="var(--radius-lg)" delay={150} />
			</div>
		</div>
	)
}

/** 头部分类分段页签：SlidingIndicator + tabular-nums 计数 + 冲突数高亮 */
function CategoryTabs({
	category,
	setCategory,
	categoryCounts,
	conflictCountFor,
}: {
	category: CategoryKey
	setCategory: (key: CategoryKey) => void
	categoryCounts: Record<CategoryKey, number>
	conflictCountFor: (key: CategoryKey) => number
}) {
	const listRef = useRef<HTMLDivElement | null>(null)
	const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
		const index = categories.findIndex(([key]) => key === category)
		const next = {
			ArrowRight: index + 1,
			ArrowLeft: index - 1,
			Home: 0,
			End: categories.length - 1,
		}[event.key]
		if (next === undefined) return
		event.preventDefault()
		const key = categories[(next + categories.length) % categories.length][0]
		setCategory(key)
		document.getElementById(`bible-tab-${key}`)?.focus()
	}
	return (
		<div
			ref={listRef}
			className={styles.categoryTabs}
			role="tablist"
			aria-label={t('设定分类')}
			onKeyDown={onKeyDown}
		>
			<SlidingIndicator
				containerRef={listRef}
				activeSelector='[aria-selected="true"]'
				axis="x"
			/>
			{categories.map(([key, name]) => {
				const conflicted = conflictCountFor(key)
				return (
					<button
						key={key}
						id={`bible-tab-${key}`}
						data-testid={`bible-tab-${key}`}
						type="button"
						role="tab"
						aria-selected={key === category}
						tabIndex={key === category ? 0 : -1}
						className={styles.categoryTab}
						onClick={() => setCategory(key)}
					>
						{t(name)}
						<span
							className={`tabular-nums ${styles.categoryTabCount} ${
								conflicted > 0 ? styles.categoryTabCountConflict : ''
							}`}
							data-empty={categoryCounts[key] === 0 ? 'true' : undefined}
						>
							{categoryCounts[key]}
						</span>
					</button>
				)
			})}
		</div>
	)
}

/** 设定集页的纯渲染：全部状态与副作用由 useBibleProjection 提供。 */
export function BibleProjectionView({
	projection,
	volumeId,
	changeVolume,
}: {
	projection: BibleProjectionData
	volumeId: string
	changeVolume(volume: string): void
}) {
	const {
		bible,
		category,
		setCategory,
		error,
		loading,
		revalidating,
		focused,
		setFocused,
		preview,
		setPreview,
		chapterOrder,
		chapterCutoff,
		setChapterCutoff,
		manualCutoff,
		totalChapters,
		volumeOptions,
		entries,
		selected,
		selectedCharacter,
		resolvedAssets,
		assetVersions,
		regenKeys,
		handleAskAgent,
		regenMenuItems,
		regenModals,
		resetCutoff,
		patchEntry,
		openInFolder,
		conflictCount,
		unreviewedCount,
		categoryCounts,
		conflictCountFor,
		searchQuery,
		setSearchQuery,
		indexGroups,
		conflicts,
		conflictFocusKey,
		focusConflict,
		focusFirstConflict,
		focusNextConflict,
		focusPrevConflict,
		conflictsForEntry,
		pendingIds,
		adoptConflict,
		keepOriginal,
		undoableRejects,
		undoResolve,
		addReason,
		confirmBatch,
		confirmBatchPending,
		unreviewedOnly,
		setUnreviewedOnly,
		reload,
	} = projection

	// 灯箱图片加载失败：有缓存路径却加载不出是真实错误，上屏展示而非静默当成「还没画」。
	// url 变化（重绘出新版本）时在渲染期间复位失败标记，重新尝试加载。
	const [previewLoadFailed, setPreviewLoadFailed] = useState(false)
	const previewUrl = projection.previewUrl
	const [previousPreviewUrl, setPreviousPreviewUrl] = useState(previewUrl)
	if (previewUrl !== previousPreviewUrl) {
		setPreviousPreviewUrl(previewUrl)
		setPreviewLoadFailed(false)
	}

	// 索引行选中：切分类 + 聚焦条目（关系索引行是 `char:<id>` 角色组约定）
	const onSelectRow = useCallback(
		(row: IndexRow) => {
			if (row.category !== category) setCategory(row.category)
			setFocused(row.id)
		},
		[category, setCategory, setFocused],
	)

	// 索引行头像：角色与关系索引行（avatarEntryId 指向角色）有基准肖像；
	// 其余分类退回字母徽标
	const portraitUrlOf = useCallback(
		(row: IndexRow): string | undefined => {
			const avatarId = row.avatarEntryId
			if (row.category === 'characters') {
				const assetId = `${row.id}/base/base`
				return assetResourceUrl(resolvedAssets[assetId], assetVersions[assetId])
			}
			if (row.category === 'relations' && avatarId) {
				const assetId = `${avatarId}/base/base`
				return assetResourceUrl(resolvedAssets[assetId], assetVersions[assetId])
			}
			return undefined
		},
		[resolvedAssets, assetVersions],
	)

	// 相关角色跳转：切到关系页并聚焦该角色的关系分组
	const focusRelationCharacter = useCallback(
		(characterId: string) => {
			setCategory('relations')
			setFocused(`char:${characterId}`)
		},
		[setCategory, setFocused],
	)

	// J/K/A/R 键盘复核：输入态（含 textarea/contenteditable）内全部忽略
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.metaKey || event.ctrlKey || event.altKey) return
			const target = event.target as HTMLElement | null
			if (
				target &&
				(target.tagName === 'INPUT' ||
					target.tagName === 'TEXTAREA' ||
					target.isContentEditable)
			)
				return
			const key = event.key.toLowerCase()
			if (key === 'j') {
				if (!conflicts.length) return
				event.preventDefault()
				focusNextConflict()
			} else if (key === 'k') {
				if (!conflicts.length) return
				event.preventDefault()
				focusPrevConflict()
			} else if (key === 'a' || key === 'r') {
				const current = conflicts.find((item) => item.key === conflictFocusKey)
				if (!current || pendingIds.has(current.proposalId)) return
				event.preventDefault()
				if (key === 'a') adoptConflict(current)
				else keepOriginal(current)
			}
		}
		window.addEventListener('keydown', onKey)
		return () => window.removeEventListener('keydown', onKey)
	}, [
		conflicts,
		conflictFocusKey,
		pendingIds,
		focusNextConflict,
		focusPrevConflict,
		adoptConflict,
		keepOriginal,
	])

	// 冲突焦点滚动进视野：focusConflict 切了分类/条目后等下一帧布局稳定再滚动
	useEffect(() => {
		if (!conflictFocusKey) return
		const frame = window.requestAnimationFrame(() => {
			document
				.querySelector(`[data-conflict-key="${CSS.escape(conflictFocusKey)}"]`)
				?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
		})
		return () => window.cancelAnimationFrame(frame)
	}, [conflictFocusKey])

	// 深链/聚焦条目滚动进视野（角色档案、关系分组、卡片共用 bible-entry-* 锚）
	useEffect(() => {
		if (!focused) return
		const frame = window.requestAnimationFrame(() => {
			const anchor = focused.startsWith('char:')
				? `bible-entry-char-${focused.slice(5)}`
				: `bible-entry-${focused}`
			document.getElementById(anchor)?.scrollIntoView({ block: 'nearest' })
		})
		return () => window.cancelAnimationFrame(frame)
	}, [focused])

	const occurrencesOf = useCallback(
		(entry: BibleEntry, highlightTerms?: readonly string[]) => (
			<Occurrences
				entry={entry}
				chapterOrder={chapterOrder}
				workId={projection.workId}
				highlightTerms={highlightTerms}
			/>
		),
		[chapterOrder, projection.workId],
	)

	// 侧栏版出现位置：带「出现位置」节头 + 内联全部展开开关（表内展开行不走此路）
	const railOccurrencesOf = useCallback(
		(entry: BibleEntry, highlightTerms?: readonly string[]) => (
			<Occurrences
				entry={entry}
				chapterOrder={chapterOrder}
				workId={projection.workId}
				highlightTerms={highlightTerms}
				header={<SectionLabel>{t('出现位置')}</SectionLabel>}
			/>
		),
		[chapterOrder, projection.workId],
	)

	// 其他分类的冲突跳转条：本类之外还存在冲突时给出 1 击可达入口
	const otherConflicts = conflicts.filter((item) => item.category !== category)

	// 传给分类卡片的行内冲突渲染参数：各卡片把对比块挂在受影响字段/条目内，
	// 不再脱队在分类底部整段渲染
	const conflictFor = (entryId: string): ConflictRenderProps | undefined => {
		const items = conflictsForEntry(category, entryId)
		if (!items.length) return undefined
		return {
			conflicts: items,
			pendingIds,
			conflictFocusKey,
			onAdopt: adoptConflict,
			onKeepOriginal: keepOriginal,
		}
	}

	const overflowItems = [
		{
			label: t('本类全部标为已核对'),
			disabled: confirmBatchPending,
			testId: 'bible-confirm-batch-category',
			onSelect: () => confirmBatch('category'),
		},
		{
			label: t('全部标为已核对'),
			disabled: confirmBatchPending,
			testId: 'bible-confirm-batch-all',
			onSelect: () => confirmBatch('all'),
		},
		{
			label: t('刷新'),
			icon: RefreshCw,
			disabled: revalidating,
			// 只重验（SWR mutate）：不 bump 页面 key 重挂载——保留搜索词、
			// 滚动位置与 6 秒撤销窗内的待提交拒绝
			onSelect: () => reload(),
		},
		{
			label: t('在文件夹中打开'),
			icon: FolderOpen,
			disabled: !selected,
			onSelect: () => selected && openInFolder(selected.id),
		},
	]

	const layout = layoutOf[category]
	// 「显示到 第 N 章」选项：页头控件（原索引页脚移来），与卷选择器并排
	const cutoffOptions = Array.from({ length: totalChapters }, (_, index) => ({
		value: String(index + 1),
		label: t('显示到 第 {{chapter}} 章', { chapter: index + 1 }),
	}))
	const selectedLocation =
		category === 'locations' && selected
			? (selected as BibleLocation)
			: undefined

	// 索引高亮：关系分类的索引行 id 是 `char:<characterId>`——focused 若是
	// `char:<id>` 直接用；若是 relation id，回指到该关系的第一个端点角色。
	const indexActiveId = (() => {
		if (category !== 'relations') return selected?.id ?? focused
		if (focused.startsWith('char:')) return focused
		const relation = (entries as Bible['relations']).find(
			(item) => item.id === focused,
		)
		return relation ? `char:${relation.from}` : focused
	})()

	// 灯箱主图：styleRef/reference 走文件路径直读，其余走已解引素材缓存
	const previewIsFileRef =
		preview?.kind === 'styleRef' || preview?.kind === 'reference'
	const previewStep =
		preview?.kind === 'reference' && preview.onStep && (preview.count ?? 0) > 1
			? preview
			: undefined

	return (
		<div
			className={styles.page}
			data-agent-open={projection.agentOpen ? 'true' : undefined}
		>
			<header className={styles.header}>
				<div className={styles.headerLeft}>
					<h1 className={styles.headerTitle}>{t('设定集')}</h1>
				</div>
				<div className={styles.headerTabs}>
					<div className={styles.headerTabsScroll}>
						<CategoryTabs
							category={category}
							setCategory={(key) => {
								setCategory(key)
								setFocused('')
							}}
							categoryCounts={categoryCounts}
							conflictCountFor={conflictCountFor}
						/>
					</div>
				</div>
				<div className={styles.headerControls}>
					<CompactSelect
						aria-label={t('切换卷')}
						value={volumeId}
						onChange={changeVolume}
						options={volumeOptions}
					/>
					<Tooltip
						text={t(
							'只显示截至所选章节的设定；模型写第 N 章时也只会拿到这些设定',
						)}
					>
						<CompactSelect
							aria-label={t('显示到的章节')}
							value={String(chapterCutoff)}
							onChange={(value) => {
								manualCutoff.current = true
								setChapterCutoff(Number(value))
							}}
							options={cutoffOptions}
						/>
					</Tooltip>
					{manualCutoff.current && (
						<button
							type="button"
							className={styles.cutoffReset}
							aria-label={t('重置为最新章')}
							title={t('重置为最新章')}
							onClick={resetCutoff}
						>
							<RotateCcw aria-hidden="true" size={12} strokeWidth={1.8} />
						</button>
					)}
					{unreviewedCount > 0 && (
						<button
							type="button"
							className={styles.filterChip}
							data-active={unreviewedOnly ? 'true' : undefined}
							data-testid="bible-unreviewed-filter"
							aria-pressed={unreviewedOnly}
							onClick={() => setUnreviewedOnly((value) => !value)}
						>
							{t('{{count}} 条未核对', { count: unreviewedCount })}
						</button>
					)}
					{conflictCount > 0 && (
						<button
							type="button"
							className={styles.conflictCta}
							data-testid="bible-conflict-cta"
							onClick={() => focusFirstConflict()}
						>
							{t('{{count}} 处冲突待处理', { count: conflictCount })}
						</button>
					)}
					{revalidating && (
						<span className={styles.quietStatus}>{t('正在刷新…')}</span>
					)}
					<OverflowMenu items={overflowItems} testId="bible-overflow-menu" />
				</div>
			</header>
			<div className={styles.root}>
				{error && <ErrorNotice error={error} />}
				{bible?.preparation?.running && (
					<Banner kind="info">{t('正在整理设定，条目会陆续出现')}</Banner>
				)}
				{bible?.preparation &&
					!bible.preparation.running &&
					bible.preparation.detail && (
						<Banner
							kind="warning"
							action={
								projection.workId ? (
									<ButtonLink
										size="sm"
										icon={Hammer}
										to={`/work/${projection.workId}/production`}
									>
										{t('前往制作状态页')}
									</ButtonLink>
								) : undefined
							}
						>
							{t('设定整理没有完成：{{detail}}', {
								detail: bible.preparation.detail,
							})}
						</Banner>
					)}
				{loading && !bible && <CodexSkeleton />}
				{bible && (
					<div className={styles.workbench} data-layout={layout}>
						{layout !== 'full' && (
							<IndexPane
								groups={indexGroups}
								activeId={indexActiveId}
								searchQuery={searchQuery}
								onSearchChange={setSearchQuery}
								portraitUrlOf={portraitUrlOf}
								onSelect={onSelectRow}
							/>
						)}
						<div className={styles.dossierPane} data-testid="bible-dossier">
							<ScrollArea className={styles.dossierScroll}>
								<div className={styles.dossierBody}>
									{otherConflicts.length > 0 && (
										<div className={styles.conflictJumpBar}>
											<span className={styles.conflictJumpLabel}>
												{t('全部冲突')}
											</span>
											{otherConflicts.map((item) => (
												<button
													key={item.key}
													type="button"
													className={styles.conflictJumpItem}
													onClick={() => focusConflict(item.key)}
												>
													{item.entryTitle}
												</button>
											))}
										</div>
									)}
									<section aria-label={t('已登记内容')}>
										{entries.length === 0 &&
											category !== 'timeline' &&
											category !== 'foreshadowing' &&
											category !== 'styles' &&
											category !== 'glossary' && (
												<EmptyState
													card
													icon={icons[category]}
													text={t('暂无条目')}
												/>
											)}
										{category === 'characters' && selectedCharacter ? (
											<>
												<CharacterDetail
													key={selectedCharacter.id}
													character={selectedCharacter}
													characters={bible.characters}
													focused={focused === selectedCharacter.id}
													chapterCutoff={chapterCutoff}
													chapterOrder={chapterOrder}
													resolvedAssets={resolvedAssets}
													assetVersions={assetVersions}
													onPreview={setPreview}
													onAskAgent={handleAskAgent}
													onPatch={patchEntry}
													onReload={reload}
													onOpenFolder={openInFolder}
													conflict={conflictFor(selectedCharacter.id)}
													workId={projection.workId}
												/>
												<div className={styles.railStrip}>
													<CharacterRail
														character={selectedCharacter}
														characters={bible.characters}
														occurrences={railOccurrencesOf(selectedCharacter, [
															selectedCharacter.name,
															...selectedCharacter.aliases,
														])}
														resolvedAssets={resolvedAssets}
														assetVersions={assetVersions}
														onPreview={setPreview}
														onFocusCharacter={focusRelationCharacter}
														workId={projection.workId}
														chapterOrder={chapterOrder}
														variant="strip"
													/>
												</div>
											</>
										) : null}
										{category === 'relations' && (
											<RelationList
												relations={entries as Bible['relations']}
												characters={bible.characters}
												focused={focused}
												chapterCutoff={chapterCutoff}
												chapterOrder={chapterOrder}
												renderOccurrences={occurrencesOf}
												workId={projection.workId}
												onAskAgent={handleAskAgent}
												onPatch={patchEntry}
												onReload={reload}
												conflictFor={conflictFor}
											/>
										)}
										{category === 'locations' && selectedLocation && (
											<>
												<LocationCard
													key={selectedLocation.id}
													location={selectedLocation}
													focused={focused === selectedLocation.id}
													chapterCutoff={chapterCutoff}
													chapterOrder={chapterOrder}
													resolvedAssets={resolvedAssets}
													assetVersions={assetVersions}
													regenKeys={regenKeys}
													onPreview={setPreview}
													regenMenuItems={regenMenuItems}
													onAskAgent={handleAskAgent}
													onPatch={patchEntry}
													onReload={reload}
													conflict={conflictFor(selectedLocation.id)}
													workId={projection.workId}
												/>
												<div className={styles.railStrip}>
													<LocationRail
														location={selectedLocation}
														occurrences={railOccurrencesOf(selectedLocation, [
															selectedLocation.name,
														])}
														resolvedAssets={resolvedAssets}
														assetVersions={assetVersions}
														onPreview={setPreview}
														chapterOrder={chapterOrder}
														workId={projection.workId}
														variant="strip"
													/>
												</div>
											</>
										)}
										{category === 'timeline' && (
											<TimelineView
												entries={bible.timeline}
												focused={focused}
												chapterCutoff={chapterCutoff}
												chapterOrder={chapterOrder}
												renderOccurrences={occurrencesOf}
												workId={projection.workId}
												onAskAgent={handleAskAgent}
												onPatch={patchEntry}
												onReload={reload}
												conflictFor={conflictFor}
											/>
										)}
										{category === 'foreshadowing' && (
											<ForeshadowingView
												entries={bible.foreshadowing}
												focused={focused}
												chapterCutoff={chapterCutoff}
												chapterOrder={chapterOrder}
												renderOccurrences={occurrencesOf}
												workId={projection.workId}
												onAskAgent={handleAskAgent}
												onPatch={patchEntry}
												onReload={reload}
												conflictFor={conflictFor}
											/>
										)}
										{category === 'styles' && (
											<StylesView
												entries={bible.styles}
												focused={focused}
												chapterOrder={chapterOrder}
												renderOccurrences={occurrencesOf}
												workId={projection.workId}
												onPreview={setPreview}
												onAskAgent={handleAskAgent}
												onPatch={patchEntry}
												onReload={reload}
												conflictFor={conflictFor}
											/>
										)}
										{category === 'glossary' && (
											<GlossaryTable
												entries={bible.glossary}
												focused={focused}
												chapterOrder={chapterOrder}
												workId={projection.workId}
												unreviewedOnly={unreviewedOnly}
												onAskAgent={handleAskAgent}
												onPatch={patchEntry}
												onReload={reload}
												conflictFor={conflictFor}
											/>
										)}
									</section>
								</div>
							</ScrollArea>
						</div>
						{layout === 'three' && (
							<aside className={styles.railPane} aria-label={t('情境侧栏')}>
								<ScrollArea className={styles.railScroll}>
									{category === 'characters' && selectedCharacter && (
										<CharacterRail
											character={selectedCharacter}
											characters={bible.characters}
											occurrences={railOccurrencesOf(selectedCharacter, [
												selectedCharacter.name,
												...selectedCharacter.aliases,
											])}
											resolvedAssets={resolvedAssets}
											assetVersions={assetVersions}
											onPreview={setPreview}
											onFocusCharacter={focusRelationCharacter}
											workId={projection.workId}
											chapterOrder={chapterOrder}
											variant="column"
										/>
									)}
									{category === 'locations' && selectedLocation && (
										<LocationRail
											location={selectedLocation}
											occurrences={railOccurrencesOf(selectedLocation, [
												selectedLocation.name,
											])}
											resolvedAssets={resolvedAssets}
											assetVersions={assetVersions}
											onPreview={setPreview}
											chapterOrder={chapterOrder}
											workId={projection.workId}
											variant="column"
										/>
									)}
								</ScrollArea>
							</aside>
						)}
					</div>
				)}
			</div>

			<Modal
				open={preview !== null}
				title={preview?.title ?? ''}
				onClose={() => setPreview(null)}
				width={520}
				footer={
					<div className={styles.lightboxFooterRow}>
						<Button variant="ghost" onClick={() => setPreview(null)}>
							{t('关闭')}
						</Button>
						{preview?.kind === 'reference' && projection.workId && (
							<ButtonLink
								size="sm"
								variant="ghost"
								to={workRoute('visual', projection.workId)}
							>
								{t('在视觉设定中管理')}
							</ButtonLink>
						)}
						{preview &&
						preview.kind !== 'styleRef' &&
						preview.kind !== 'reference' &&
						previewUrl &&
						(preview.kind === 'expression' || preview.kind === 'location') ? (
							<Dropdown
								label={t('重新生成')}
								trigger={
									<>
										<RefreshCw size={14} strokeWidth={1.8} aria-hidden="true" />
										{projection.previewRegen ? t('正在生成…') : t('重新生成')}
									</>
								}
								items={regenMenuItems(preview.assetId, preview.title)}
							/>
						) : null}
					</div>
				}
			>
				{preview ? (
					<div className={styles.lightboxBody}>
						<div
							className={[
								styles.lightboxStage,
								preview.kind !== 'expression' && styles.lightboxStageWide,
								!previewUrl && !previewIsFileRef && styles.lightboxStageEmpty,
							]
								.filter(Boolean)
								.join(' ')}
							style={
								preview.kind === 'styleRef' || preview.kind === 'reference'
									? { background: `var(--cover-${preview.gradientIndex})` }
									: undefined
							}
						>
							{previewUrl && !previewLoadFailed ? (
								<img
									key={`${projection.previewVersion}/${previewUrl}`}
									className={styles.lightboxImg}
									src={previewUrl}
									alt={preview.title}
									decoding="async"
									onError={() => setPreviewLoadFailed(true)}
								/>
							) : previewLoadFailed ? (
								<div className={styles.lightboxPlaceholder}>
									<ImageIcon aria-hidden="true" size={40} strokeWidth={1.8} />
									<p className={styles.lightboxCaption}>{preview.title}</p>
									<Chip>{t('图片加载失败')}</Chip>
								</div>
							) : !previewIsFileRef ? (
								<div className={styles.lightboxPlaceholder}>
									<ImageIcon aria-hidden="true" size={40} strokeWidth={1.8} />
									<p className={styles.lightboxCaption}>{preview.title}</p>
									<Chip>{t('还没画')}</Chip>
								</div>
							) : null}
							{previewStep && (
								<>
									<IconButton
										icon={ChevronLeft}
										label={t('上一张')}
										className={styles.lightboxPrev}
										onClick={() => previewStep.onStep?.(-1)}
									/>
									<IconButton
										icon={ChevronRight}
										label={t('下一张')}
										className={styles.lightboxNext}
										onClick={() => previewStep.onStep?.(1)}
									/>
									<span className={`tabular-nums ${styles.lightboxCounter}`}>
										{(previewStep.index ?? 0) + 1} / {previewStep.count}
									</span>
								</>
							)}
							{projection.previewRegen ? (
								<div className={styles.shimmerOverlay}>
									<span className={styles.shimmerContent}>
										<Spinner size={14} />
										<span className={`ink-shimmer ${styles.shimmerText}`}>
											{t('正在生成…')}
										</span>
									</span>
								</div>
							) : null}
						</div>
						{'description' in preview && preview.description ? (
							<p className={styles.muted}>{preview.description}</p>
						) : null}
						{'subtitle' in preview && preview.subtitle ? (
							<p className={styles.muted}>{preview.subtitle}</p>
						) : null}
						{preview.kind === 'location' && preview.variants?.length ? (
							<div className={styles.lightboxChips}>
								{preview.variants.map((variant) => (
									<Chip key={variant.id}>{nameOrSlug(variant)}</Chip>
								))}
							</div>
						) : null}
					</div>
				) : null}
			</Modal>
			{regenModals}
			<UndoToastStack
				items={undoableRejects}
				onUndo={undoResolve}
				onAddReason={addReason}
			/>
		</div>
	)
}
