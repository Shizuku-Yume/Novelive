import { Maximize2, Mountain, RefreshCw } from 'lucide-react'
import type { ReactNode } from 'react'
import { Button, Chip, Spinner, Tooltip } from '../../components'
import { scoped } from '../../i18n'
import styles from './BiblePage.module.css'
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
import { AskAgentButton, LayerChip, StatusChip } from './EntryChips'
import { OtherFields } from './OtherFields'

const t = scoped('bible')

const handledLocationKeys = [
	'name',
	'description',
	'variants',
	'references',
	'changes',
	'firstSeenChapter',
	'revealedChapter',
] as const

export function LocationCard({
	location,
	focused,
	chapterCutoff,
	chapterOrder,
	resolvedAssets,
	assetVersions,
	regenKeys,
	occurrences,
	onPreview,
	onRegen,
	onAskAgent,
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
	onRegen?: (assetId: string, label: string) => void
	onAskAgent?: (entryId: string) => void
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
			className={`${styles.card} ${beforeFirst ? styles.charDimmed : ''}`}
			id={`bible-entry-${location.id}`}
			data-focused={focused || undefined}
		>
			<header className={styles.cardHead}>
				<Mountain
					aria-hidden="true"
					size={17}
					strokeWidth={1.8}
					className={styles.relationIcon}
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

			{/* biome-ignore lint/a11y/useSemanticElements: 复合媒体块内含预览/重绘子按钮，不能用原生 button 嵌套 */}
			<div
				className={`${styles.mediaCard} ${styles.locationPreview} ${imgUrl ? styles.locationPreviewHasImg : ''}`}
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
				{imgUrl && (
					<>
						<img
							className={styles.locationPreviewImg}
							src={imgUrl}
							alt={location.name}
						/>
						<span className={styles.locationPreviewScrim} aria-hidden="true" />
					</>
				)}
				<div className={styles.locationPreviewInfo}>
					<div
						className={`label-caps label-caps-zh ${styles.locationPreviewMeta}`}
					>
						{variants.length
							? t('场景基准图 · {{count}} 个时段变体', {
									count: variants.length,
								})
							: t('场景基准图')}
					</div>
					<div className={styles.locationPreviewRef}>{referencePreview}</div>
				</div>
				{/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: 仅阻止冒泡到外层预览触发层，本身非交互控件 */}
				<div
					className={styles.locationMediaActions}
					onClick={(event) => event.stopPropagation()}
				>
					<div className={styles.mediaActions}>
						<Button size="sm" icon={Maximize2} onClick={openPreview}>
							{t('预览')}
						</Button>
						{drawn && onRegen && (
							<Button
								size="sm"
								icon={RefreshCw}
								loading={isRegen}
								onClick={() => onRegen(primaryAssetId, location.name)}
							>
								{t('重新生成')}
							</Button>
						)}
					</div>
				</div>
				{isRegen && (
					<div className={styles.shimmerOverlay}>
						<div className={styles.shimmerContent}>
							<Spinner size={14} />
							<span className={`ink-shimmer ${styles.shimmerText}`}>
								{t('正在生成…')}
							</span>
						</div>
					</div>
				)}
			</div>

			<ClampedText className={styles.detailText} text={location.description} />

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
		</article>
	)
}
