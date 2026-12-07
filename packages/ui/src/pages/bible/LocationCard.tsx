import { ImageIcon, Maximize2, Mountain, RefreshCw } from 'lucide-react'
import { memo, type ReactNode, useState } from 'react'
import { Button, SectionLabel, Spinner } from '../../components'
import { Dropdown, type DropdownItem } from '../../components/Dropdown'
import { scoped } from '../../i18n'
import type { ConflictRenderProps } from './BibleProjectionView'
import {
	assetResourceUrl,
	type BibleLocation,
	chapterText,
	hashIndex,
	isWithinChapter,
	locationCandidateAssetIds,
	nameOrSlug,
	type PreviewTarget,
	type ResolvedAssetMap,
} from './bibleHelpers'
import { ChangeList, ClampedText } from './ChangeList'
import { ConflictCompare } from './ConflictCompare'
import { type EditableSaveResult, EditableText } from './EditableText'
import { AskAgentButton, LayerChip, StatusChip } from './EntryChips'
import styles from './LocationCard.module.css'
import { OtherFields } from './OtherFields'

const t = scoped('bible')
/** 条目内联冲突块：挂在卡片/行内部，渲染该条目的全部冲突对比 */
function EntryConflicts({
	conflict,
	compact,
}: {
	conflict: ConflictRenderProps | undefined
	compact?: boolean
}) {
	if (!conflict) return null
	return (
		<>
			{conflict.conflicts.map((item) => (
				<ConflictCompare
					key={item.key}
					item={item}
					pending={conflict.pendingIds.has(item.proposalId)}
					focused={conflict.conflictFocusKey === item.key}
					onAdopt={conflict.onAdopt}
					onKeepOriginal={conflict.onKeepOriginal}
					compact={compact}
				/>
			))}
		</>
	)
}

const handledLocationKeys = [
	'name',
	'description',
	'variants',
	'references',
	'changes',
	'firstSeenChapter',
	'revealedChapter',
	'evidence',
] as const

/** 变体 16:9 缩略图块：有素材渲染真图，未出图给渐变占位 + 名称说明条 */
const VariantThumb = memo(function VariantThumb({
	location,
	variant,
	resolvedAssets,
	assetVersions,
	onPreview,
}: {
	location: BibleLocation
	variant: { id: string; description: string }
	resolvedAssets?: ResolvedAssetMap
	assetVersions?: Readonly<Record<string, number>>
	onPreview?: (target: PreviewTarget) => void
}) {
	const assetId = `${location.id}/${variant.id}`
	const cachePath = resolvedAssets?.[assetId] ?? undefined
	const url = cachePath
		? assetResourceUrl(cachePath, assetVersions?.[assetId])
		: undefined
	const label = nameOrSlug(variant)
	const open = () =>
		onPreview?.({
			kind: 'location',
			locId: location.id,
			assetId,
			title: `${location.name} · ${label}`,
			variants: location.variants,
			description: variant.description,
		})
	return (
		<button
			type="button"
			className={`${styles.variantTile} ${url ? styles.tileHasImg : ''}`}
			onClick={open}
		>
			{url ? (
				<>
					<img
						className={styles.tileImg}
						src={url}
						alt={label}
						loading="lazy"
						decoding="async"
					/>
					<span className={styles.tileScrim} aria-hidden="true" />
				</>
			) : (
				<span className={styles.variantEmpty} aria-hidden="true">
					<Mountain size={18} strokeWidth={1.8} />
				</span>
			)}
			<span className={styles.variantCaption}>{label}</span>
		</button>
	)
})

export const LocationCard = memo(function LocationCard({
	location,
	focused,
	chapterCutoff,
	chapterOrder,
	resolvedAssets,
	assetVersions,
	regenKeys,
	occurrences,
	workId,
	onPreview,
	regenMenuItems,
	onAskAgent,
	onPatch,
	onReload,
	conflict,
}: {
	location: BibleLocation
	focused?: boolean
	chapterCutoff?: number
	chapterOrder?: ReadonlyMap<string, number>
	resolvedAssets?: ResolvedAssetMap
	assetVersions?: Readonly<Record<string, number>>
	regenKeys?: Readonly<Record<string, boolean>>
	occurrences?: ReactNode
	workId?: string
	onPreview?: (target: PreviewTarget) => void
	regenMenuItems?: (assetId: string, label: string) => DropdownItem[]
	onAskAgent?: (entryId: string) => void
	onPatch?: (
		entryId: string,
		changes: Record<string, string>,
	) => Promise<EditableSaveResult>
	onReload?: () => unknown
	conflict?: ConflictRenderProps
}) {
	const candidates = locationCandidateAssetIds(location)
	const drawnId = candidates.find((id) => resolvedAssets?.[id])
	const primaryAssetId = drawnId ?? candidates[0] ?? location.id
	const drawn = drawnId !== undefined
	const version = assetVersions?.[primaryAssetId]
	const cachePath = resolvedAssets?.[primaryAssetId] ?? undefined
	const imgUrl = drawn ? assetResourceUrl(cachePath, version) : undefined
	const isRegen = Boolean(regenKeys?.[primaryAssetId])
	const variants = location.variants ?? []
	const referencePreview =
		location.references?.[0]?.description ?? location.description
	const beforeFirst =
		Boolean(location.firstSeenChapter) &&
		!isWithinChapter(location.firstSeenChapter, chapterCutoff, chapterOrder)
	const openPreview = () => {
		onPreview?.({
			kind: 'location',
			locId: location.id,
			assetId: primaryAssetId,
			title: location.name,
			description: location.description,
			variants,
		})
	}

	return (
		<article
			className={`${styles.card} ${beforeFirst ? styles.dimmed : ''}`}
			id={`bible-entry-${location.id}`}
			data-focused={focused || undefined}
		>
			<header className={styles.cardHead}>
				<Mountain
					aria-hidden="true"
					size={17}
					strokeWidth={1.8}
					className={styles.headIcon}
				/>
				<h3>{location.name}</h3>
				<StatusChip status={location.status} />
				<LayerChip entry={location} />
				{location.firstSeenChapter && (
					<span className={styles.muted}>
						{t('首次出现：{{chapter}}', {
							chapter: chapterText(location.firstSeenChapter, chapterOrder),
						})}
					</span>
				)}
				{location.revealedChapter && (
					<span className={styles.muted}>
						{t('揭示章节')}{' '}
						{chapterText(location.revealedChapter, chapterOrder)}
					</span>
				)}
				<span className={styles.cardActions}>
					<AskAgentButton onAskAgent={onAskAgent} entryId={location.id} />
				</span>
			</header>

			{location.conflict && (
				<p className={styles.conflictBox}>{location.conflict}</p>
			)}

			{/* 16:9 基准图图块：宽高比容器先占位，图片解码完成也不推挤布局 */}
			{/* biome-ignore lint/a11y/useSemanticElements: 媒体块内嵌预览/重绘子操作，不能用原生 button 嵌套 */}
			<div
				className={`${styles.tile} ${imgUrl ? styles.tileHasImg : ''}`}
				role="button"
				tabIndex={0}
				onClick={openPreview}
				onKeyDown={(event) => {
					if (
						event.target === event.currentTarget &&
						(event.key === 'Enter' || event.key === ' ')
					) {
						event.preventDefault()
						openPreview()
					}
				}}
			>
				{imgUrl ? (
					<>
						<img
							className={styles.tileImg}
							src={imgUrl}
							alt={location.name}
							decoding="async"
						/>
						<span className={styles.tileScrim} aria-hidden="true" />
					</>
				) : (
					<span className={styles.tileEmpty} aria-hidden="true">
						<Mountain size={22} strokeWidth={1.8} />
					</span>
				)}
				<span className={styles.tileInfo}>
					<span className={`label-caps label-caps-zh ${styles.tileMeta}`}>
						{variants.length
							? t('场景基准图 · {{count}} 个时段变体', {
									count: variants.length,
								})
							: t('场景基准图')}
					</span>
					{referencePreview && (
						<span className={styles.tileRef}>{referencePreview}</span>
					)}
				</span>
				{/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: 仅阻止冒泡到外层预览触发层，本身非交互控件 */}
				<div
					className={styles.tileActions}
					onClick={(event) => event.stopPropagation()}
				>
					<Button size="sm" icon={Maximize2} onClick={openPreview}>
						{t('预览')}
					</Button>
					{drawn && regenMenuItems && (
						<Dropdown
							label={t('重新生成')}
							trigger={
								<>
									<RefreshCw size={13} strokeWidth={1.8} aria-hidden="true" />
									{isRegen ? t('正在生成…') : t('重新生成')}
								</>
							}
							items={regenMenuItems(primaryAssetId, location.name)}
						/>
					)}
				</div>
				{isRegen && (
					<span className={styles.shimmerOverlay}>
						<span className={styles.shimmerContent}>
							<Spinner size={14} />
							<span className={`ink-shimmer ${styles.shimmerText}`}>
								{t('正在生成…')}
							</span>
						</span>
					</span>
				)}
			</div>

			{onPatch ? (
				<div className={styles.description}>
					<EditableText
						text={location.description}
						entryId={location.id}
						field="description"
						label={t('描述')}
						onSave={onPatch}
						onReload={onReload}
					/>
				</div>
			) : (
				<ClampedText
					className={styles.detailText}
					text={location.description}
				/>
			)}

			{variants.length > 0 && (
				<section className={styles.variantSection}>
					<SectionLabel>{t('时段变体')}</SectionLabel>
					<div className={styles.variantGrid}>
						{variants.map((variant) => (
							<VariantThumb
								key={variant.id}
								location={location}
								variant={variant}
								resolvedAssets={resolvedAssets}
								assetVersions={assetVersions}
								onPreview={onPreview}
							/>
						))}
					</div>
				</section>
			)}

			<ChangeList
				changes={location.changes}
				chapterCutoff={chapterCutoff}
				chapterOrder={chapterOrder}
			/>

			<OtherFields
				entry={location as unknown as Record<string, unknown>}
				omit={handledLocationKeys}
				chapterOrder={chapterOrder}
				workId={workId}
			/>

			{occurrences}

			<EntryConflicts conflict={conflict} />
		</article>
	)
})

/** 侧栏参考图缩略块：真图直读，加载失败退渐变 + 图标占位 */
const RailRefThumb = memo(function RailRefThumb({
	reference,
	references,
	index,
	onPreview,
}: {
	reference: { path: string; description: string }
	references: readonly { path: string; description: string }[]
	index: number
	onPreview?: (target: PreviewTarget) => void
}) {
	const [failed, setFailed] = useState(false)
	const url = assetResourceUrl(reference.path)
	const previewAt = (i: number): PreviewTarget => {
		const ref = references[i]
		return {
			kind: 'reference',
			title: ref.description,
			description: ref.description,
			path: ref.path,
			gradientIndex: hashIndex(ref.path, 6),
			index: i,
			count: references.length,
			onStep: (delta) => onPreview?.(previewAt(i + delta)),
		}
	}
	const open = () => onPreview?.(previewAt(index))
	return (
		<button
			type="button"
			className={styles.railThumb}
			style={{ background: `var(--cover-${hashIndex(reference.path, 6)})` }}
			onClick={open}
		>
			{url && !failed ? (
				<img
					className={styles.railImg}
					src={url}
					alt={reference.description}
					loading="lazy"
					decoding="async"
					onError={() => setFailed(true)}
				/>
			) : (
				<span className={styles.railThumbEmpty} aria-hidden="true">
					<ImageIcon size={16} strokeWidth={1.8} />
				</span>
			)}
			<span className={styles.railThumbCaption}>{reference.description}</span>
		</button>
	)
})

/** 地点情境侧栏：参考图缩略网格 + 出现位置；column 竖排 / strip 横条 */
export const LocationRail = memo(function LocationRail({
	location,
	occurrences,
	onPreview,
	variant,
}: {
	location: BibleLocation
	occurrences?: ReactNode
	resolvedAssets?: ResolvedAssetMap
	assetVersions?: Readonly<Record<string, number>>
	onPreview?: (target: PreviewTarget) => void
	chapterOrder?: ReadonlyMap<string, number>
	workId?: string
	variant: 'column' | 'strip'
}) {
	const references = location.references ?? []
	if (!references.length && !occurrences) return null
	return (
		<aside
			className={`${styles.rail} ${variant === 'strip' ? styles.railStrip : ''}`}
			data-variant={variant}
			aria-label={t('情境侧栏')}
		>
			{references.length > 0 && (
				<section className={styles.railSection}>
					<SectionLabel>{t('参考图')}</SectionLabel>
					<div className={styles.railThumbGrid}>
						{(() => {
							const seen = new Map<string, number>()
							return references.map((ref, index) => {
								const base = `${ref.path}-${ref.description}`
								const dup = (seen.get(base) ?? 0) + 1
								seen.set(base, dup)
								return (
									<RailRefThumb
										key={`${base}-${dup}`}
										reference={ref}
										references={references}
										index={index}
										onPreview={onPreview}
									/>
								)
							})
						})()}
					</div>
				</section>
			)}
			{occurrences && (
				<section className={styles.railSection}>
					<SectionLabel>{t('出现位置')}</SectionLabel>
					{occurrences}
				</section>
			)}
		</aside>
	)
})
