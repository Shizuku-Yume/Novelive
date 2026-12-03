import {
	ChevronRight,
	CircleCheck,
	CircleHelp,
	Hammer,
	Image as ImageIcon,
	RefreshCw,
} from 'lucide-react'
import { useState } from 'react'
import {
	Banner,
	Button,
	ButtonLink,
	Chip,
	CompactSelect,
	Drawer,
	EmptyState,
	ErrorNotice,
	IconButton,
	LoadingState,
	Modal,
	Page,
	ScrollArea,
	Slider,
	Spinner,
	Tooltip,
} from '../../components'
import { Dropdown } from '../../components/Dropdown'
import { scoped } from '../../i18n'
import styles from './BiblePage.module.css'
import {
	type Bible,
	type BibleEntry,
	chapterText,
	nameOrSlug,
} from './bibleHelpers'
import { Candidate } from './Candidate'
import { CharacterAvatar, CharacterDetail } from './CharacterDetail'
import { categories, icons } from './categories'
import { ForeshadowingView } from './ForeshadowingView'
import { GlossaryTable } from './GlossaryTable'
import { LocationCard } from './LocationCard'
import { Occurrences } from './occurrences'
import { RelationCard } from './RelationCard'
import { StylesView } from './StylesView'
import { TimelineView } from './TimelineView'
import type { BibleProjectionData } from './useBibleProjection'

const t = scoped('bible')

/** 设定集页的纯渲染：全部状态与副作用由 useBibleProjection 提供。 */
export function BibleProjectionView({
	projection,
	volumeId,
	changeVolume,
	refresh,
}: {
	projection: BibleProjectionData
	volumeId: string
	changeVolume(volume: string): void
	refresh(): void
}) {
	const {
		bible,
		proposals,
		category,
		setCategory,
		error,
		busy,
		candidatesOpen,
		setCandidatesOpen,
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
		eyebrow,
		entries,
		selected,
		selectedCharacter,
		resolvedAssets,
		assetVersions,
		regenKeys,
		handleAskAgent,
		regenMenuItems,
		regenModals,
		resolve,
		countFor,
		previewRegen,
		previewVersion,
		previewUrl,
		resetCutoff,
		patchEntry,
		openInFolder,
	} = projection

	// 灯箱图片加载失败：有缓存路径却加载不出是真实错误，上屏展示而非静默当成「还没画」。
	// url 变化（重绘出新版本）时在渲染期间复位失败标记，重新尝试加载。
	const [previewLoadFailed, setPreviewLoadFailed] = useState(false)
	const [previousPreviewUrl, setPreviousPreviewUrl] = useState(previewUrl)
	if (previewUrl !== previousPreviewUrl) {
		setPreviousPreviewUrl(previewUrl)
		setPreviewLoadFailed(false)
	}

	const label = t(categories.find(([key]) => key === category)?.[1] ?? '')
	const occurrencesOf = (entry: BibleEntry) => (
		<Occurrences entry={entry} chapterOrder={chapterOrder} />
	)

	return (
		<Page
			title={t('设定集')}
			width="workbench"
			eyebrow={eyebrow}
			actions={
				<div className={styles.headerControls}>
					<CompactSelect
						aria-label={t('切换卷')}
						value={volumeId}
						onChange={changeVolume}
						options={volumeOptions}
						disabled={busy}
					/>
					<IconButton
						icon={RefreshCw}
						label={t('刷新')}
						disabled={busy}
						onClick={refresh}
					/>
					<div className={styles.cutoffControl}>
						<Tooltip
							text={t(
								'只显示截至所选章节的设定；模型写第 N 章时也只会拿到这些设定',
							)}
						>
							<button
								type="button"
								className={styles.cutoffHelp}
								aria-label={t('章节筛选说明')}
							>
								<CircleHelp aria-hidden="true" size={16} strokeWidth={1.8} />
							</button>
						</Tooltip>
						<span className={styles.cutoffLabel}>
							{t('显示至第 {{chapter}} 章', { chapter: chapterCutoff })}
						</span>
						<Slider
							aria-label={t('截至章节')}
							value={chapterCutoff}
							onChange={(value) => {
								manualCutoff.current = true
								setChapterCutoff(value)
							}}
							min={1}
							max={totalChapters}
						/>
						{manualCutoff.current && (
							<Button variant="ghost" size="sm" onClick={resetCutoff}>
								{t('重置')}
							</Button>
						)}
					</div>
				</div>
			}
		>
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
				{!bible && !error && <LoadingState text={t('正在读取设定集…')} />}
				{bible && (
					<ScrollArea className={styles.scroll}>
						<div className={styles.layout}>
							<nav className={styles.nav} aria-label={t('设定分类')}>
								{categories.map(([key, name]) => {
									const Icon = icons[key]
									return (
										<button
											type="button"
											key={key}
											className={styles.navItem}
											aria-label={t(name)}
											aria-pressed={category === key}
											onClick={() => {
												setCategory(key)
												setFocused('')
											}}
										>
											<Icon aria-hidden="true" size={17} strokeWidth={1.8} />
											<span className={styles.navText}>{t(name)}</span>
											<span className={styles.navCount}>{countFor(key)}</span>
										</button>
									)
								})}
							</nav>
							<section
								className={styles.content}
								aria-label={t('设定集 · {{label}}', { label })}
							>
								<div className={styles.contentHead}>
									<Chip
										aria-expanded={candidatesOpen}
										onClick={() => setCandidatesOpen(!candidatesOpen)}
									>
										{proposals.length
											? t('候选与冲突 · {{length}} 项待处理', {
													length: proposals.length,
												})
											: t('候选与冲突 · 暂无待处理')}
										<ChevronRight
											aria-hidden="true"
											size={13}
											strokeWidth={1.8}
											className={styles.candidateChevron}
										/>
									</Chip>
								</div>
								<section
									className={styles.entries}
									aria-label={t('已登记内容')}
								>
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
									{category === 'characters' && entries.length > 0 ? (
										<div className={styles.characters}>
											<div className={styles.characterList}>
												{(entries as Bible['characters']).map((entry) => (
													<button
														type="button"
														key={entry.id}
														className={styles.characterItem}
														aria-current={selected === entry || undefined}
														onClick={() => setFocused(entry.id)}
													>
														<CharacterAvatar character={entry} size={32} />
														<span className={styles.characterItemText}>
															<span className={styles.characterName}>
																{entry.name}
															</span>
															{entry.firstSeenChapter !== undefined && (
																<span className={styles.characterSub}>
																	{t('首次出场')}{' '}
																	{chapterText(
																		entry.firstSeenChapter,
																		chapterOrder,
																	)}
																</span>
															)}
														</span>
													</button>
												))}
											</div>
											<div className={styles.cards}>
												{selectedCharacter && (
													<CharacterDetail
														key={selectedCharacter.id}
														character={selectedCharacter}
														characters={bible.characters}
														focused={focused === selectedCharacter.id}
														occurrences={occurrencesOf(selectedCharacter)}
														chapterCutoff={chapterCutoff}
														chapterOrder={chapterOrder}
														resolvedAssets={resolvedAssets}
														assetVersions={assetVersions}
														regenKeys={regenKeys}
														onPreview={setPreview}
														regenMenuItems={regenMenuItems}
														onAskAgent={handleAskAgent}
														onPatch={patchEntry}
														onOpenFolder={openInFolder}
													/>
												)}
											</div>
										</div>
									) : null}
									{category === 'relations' &&
										(entries as Bible['relations']).map((entry) => (
											<RelationCard
												key={entry.id}
												relation={entry}
												characters={bible.characters}
												focused={focused === entry.id}
												chapterCutoff={chapterCutoff}
												chapterOrder={chapterOrder}
												occurrences={occurrencesOf(entry)}
												onAskAgent={handleAskAgent}
												onPatch={patchEntry}
											/>
										))}
									{category === 'locations' &&
										(entries as Bible['locations']).map((entry) => (
											<LocationCard
												key={entry.id}
												location={entry}
												focused={focused === entry.id}
												chapterCutoff={chapterCutoff}
												chapterOrder={chapterOrder}
												resolvedAssets={resolvedAssets}
												assetVersions={assetVersions}
												regenKeys={regenKeys}
												occurrences={occurrencesOf(entry)}
												onPreview={setPreview}
												regenMenuItems={regenMenuItems}
												onAskAgent={handleAskAgent}
												onPatch={patchEntry}
											/>
										))}
									{category === 'timeline' && (
										<TimelineView
											entries={bible.timeline}
											focused={focused}
											chapterCutoff={chapterCutoff}
											chapterOrder={chapterOrder}
											renderOccurrences={occurrencesOf}
											onAskAgent={handleAskAgent}
											onPatch={patchEntry}
										/>
									)}
									{category === 'foreshadowing' && (
										<ForeshadowingView
											entries={bible.foreshadowing}
											focused={focused}
											chapterCutoff={chapterCutoff}
											chapterOrder={chapterOrder}
											renderOccurrences={occurrencesOf}
											onAskAgent={handleAskAgent}
											onPatch={patchEntry}
										/>
									)}
									{category === 'styles' && (
										<StylesView
											entries={bible.styles}
											focused={focused}
											chapterOrder={chapterOrder}
											renderOccurrences={occurrencesOf}
											onPreview={setPreview}
											onAskAgent={handleAskAgent}
											onPatch={patchEntry}
										/>
									)}
									{category === 'glossary' && (
										<GlossaryTable
											entries={bible.glossary}
											focused={focused}
											chapterOrder={chapterOrder}
											onAskAgent={handleAskAgent}
											onPatch={patchEntry}
										/>
									)}
								</section>
							</section>
						</div>
					</ScrollArea>
				)}
			</div>

			<Drawer
				open={candidatesOpen}
				title={t('候选与冲突')}
				onClose={() => setCandidatesOpen(false)}
				width={460}
			>
				<div className={styles.drawerBody}>
					{!proposals.length && (
						<p className={styles.drawerEmpty}>
							<CircleCheck aria-hidden="true" size={14} strokeWidth={1.8} />
							{t('暂无待确认候选')}
						</p>
					)}
					{bible &&
						proposals.map((proposal) => (
							<Candidate
								key={proposal.id}
								proposal={proposal}
								proposals={proposals}
								bible={bible}
								chapterOrder={chapterOrder}
								busy={busy}
								resolve={(id, reason) => void resolve(id, reason)}
							/>
						))}
				</div>
			</Drawer>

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
						{preview &&
						preview.kind !== 'styleRef' &&
						previewUrl &&
						(preview.kind === 'expression' || preview.kind === 'location') ? (
							<Dropdown
								label={t('重新生成')}
								className={styles.lightboxRegenBtn}
								trigger={
									<>
										<RefreshCw size={14} strokeWidth={1.8} aria-hidden="true" />
										{previewRegen ? t('正在生成…') : t('重新生成')}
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
								!previewUrl &&
									preview.kind !== 'styleRef' &&
									styles.lightboxStageEmpty,
							]
								.filter(Boolean)
								.join(' ')}
							style={
								preview.kind === 'styleRef'
									? { background: `var(--cover-${preview.gradientIndex})` }
									: undefined
							}
						>
							{previewUrl && !previewLoadFailed ? (
								<img
									key={`${previewVersion}/${previewUrl}`}
									className={styles.lightboxImg}
									src={previewUrl}
									alt={preview.title}
									onError={() => setPreviewLoadFailed(true)}
								/>
							) : previewLoadFailed ? (
								<div className={styles.lightboxPlaceholder}>
									<ImageIcon aria-hidden="true" size={40} strokeWidth={1.8} />
									<p className={styles.lightboxCaption}>{preview.title}</p>
									<Chip>{t('图片加载失败')}</Chip>
								</div>
							) : preview.kind !== 'styleRef' ? (
								<div className={styles.lightboxPlaceholder}>
									<ImageIcon aria-hidden="true" size={40} strokeWidth={1.8} />
									<p className={styles.lightboxCaption}>{preview.title}</p>
									<Chip>{t('还没画')}</Chip>
								</div>
							) : null}
							{previewRegen ? (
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
						{preview.kind !== 'styleRef' && preview.description ? (
							<p className={styles.muted}>{preview.description}</p>
						) : null}
						{preview.kind !== 'styleRef' && preview.subtitle ? (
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
		</Page>
	)
}
