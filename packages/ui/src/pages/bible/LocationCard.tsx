import { Maximize2, Mountain, RefreshCw } from 'lucide-react'
import { memo, type ReactNode } from 'react'
import { Button, Chip, Spinner, Tooltip } from '../../components'
import { Dropdown, type DropdownItem } from '../../components/Dropdown'
import { scoped } from '../../i18n'
import type { ConflictRenderProps } from './BibleProjectionView'
import {
	assetResourceUrl,
	type BibleLocation,
	chapterText,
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
] as const

export const LocationCard = memo(function LocationCard({
	location,
	focused,
	chapterCutoff,
	chapterOrder,
	resolvedAssets,
	assetVersions,
	regenKeys,
	occurrences,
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

			{/* 16:9 基准图图块：宽高比容器先占位，图片解码完成也不推挤布局。
			    外壳网格（一行最多 3 张）由分类视图层提供。 */}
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
				<div className={styles.variantChips}>
					{variants.map((variant) => {
						const text = nameOrSlug(variant)
						const tip = variant.description?.trim()
						// 描述全文已在 chip 上时不重复浮层；chip 为人性化缩写时浮层给描述
						if (!tip || tip === text)
							return <Chip key={variant.id}>{text}</Chip>
						return (
							<Tooltip key={variant.id} text={tip}>
								<Chip>{text}</Chip>
							</Tooltip>
						)
					})}
				</div>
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
			/>

			{occurrences}

			<EntryConflicts conflict={conflict} />
		</article>
	)
})
