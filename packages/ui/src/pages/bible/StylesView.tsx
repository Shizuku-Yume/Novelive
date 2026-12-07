import { Palette } from 'lucide-react'
import { type CSSProperties, memo, type ReactNode, useState } from 'react'
import { Card, EmptyState } from '../../components'
import { scoped } from '../../i18n'
import type { ConflictRenderProps } from './BibleProjectionView'
import {
	assetResourceUrl,
	type BibleStyle,
	coverGradientVar,
	hashIndex,
	type PreviewTarget,
} from './bibleHelpers'
import { ClampedText } from './ChangeList'
import { ConflictCompare } from './ConflictCompare'
import { type EditableSaveResult, EditableText } from './EditableText'
import { AskAgentButton, LayerChip, StatusChip } from './EntryChips'
import { OtherFields } from './OtherFields'
import styles from './StylesView.module.css'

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

const handledStyleKeys = [
	'description',
	'narration',
	'references',
	'evidence',
	'name',
] as const

const StyleRefThumb = memo(function StyleRefThumb({
	path,
	alt,
}: {
	path: string
	alt: string
}) {
	const [failed, setFailed] = useState(false)
	const url = assetResourceUrl(path)
	const thumbStyle = {
		'--styleref-bg': coverGradientVar(path),
	} as CSSProperties
	return (
		<div className={styles.refThumb} style={thumbStyle}>
			{url && !failed && (
				<img
					className={styles.refImg}
					src={url}
					alt={alt}
					loading="lazy"
					decoding="async"
					onError={() => setFailed(true)}
				/>
			)}
		</div>
	)
})

const StyleCard = memo(function StyleCard({
	style,
	focused,
	chapterOrder,
	renderOccurrences,
	workId,
	onPreview,
	onAskAgent,
	onPatch,
	onReload,
	conflict,
}: {
	style: BibleStyle
	focused?: boolean
	chapterOrder?: ReadonlyMap<string, number>
	renderOccurrences?: (entry: BibleStyle) => ReactNode
	workId?: string
	onPreview?: (target: PreviewTarget) => void
	onAskAgent?: (entryId: string) => void
	onPatch?: (
		entryId: string,
		changes: Record<string, string>,
	) => Promise<EditableSaveResult>
	onReload?: () => unknown
	conflict?: ConflictRenderProps
}) {
	const customName = (style as Record<string, unknown>).name
	const title =
		typeof customName === 'string' && customName.trim()
			? customName
			: t('风格设定')
	return (
		<article
			className={styles.card}
			id={`bible-entry-${style.id}`}
			data-focused={focused || undefined}
		>
			<header className={styles.cardHead}>
				<Palette
					aria-hidden="true"
					size={17}
					strokeWidth={1.8}
					className={styles.headIcon}
				/>
				<h3>{title}</h3>
				<StatusChip status={style.status} />
				<LayerChip entry={style} />
				<span className={styles.cardActions}>
					<AskAgentButton onAskAgent={onAskAgent} entryId={style.id} />
				</span>
			</header>

			{style.conflict && <p className={styles.conflictBox}>{style.conflict}</p>}

			<div className={styles.blocks}>
				<div className={styles.block}>
					<div className={`label-caps-zh ${styles.blockLabel}`}>
						{t('画风 / 主视觉参考')}
					</div>
					{onPatch ? (
						<div className={styles.body}>
							<EditableText
								text={style.description}
								entryId={style.id}
								field="description"
								label={t('画风描述')}
								onSave={onPatch}
								onReload={onReload}
							/>
						</div>
					) : (
						<ClampedText className={styles.body} text={style.description} />
					)}
				</div>
				{style.narration && (
					<div className={styles.block}>
						<div className={`label-caps-zh ${styles.blockLabel}`}>
							{t('旁白语气')}
						</div>
						{onPatch ? (
							<div className={styles.body}>
								<EditableText
									text={style.narration}
									entryId={style.id}
									field="narration"
									label={t('旁白语气')}
									onSave={onPatch}
									onReload={onReload}
								/>
							</div>
						) : (
							<ClampedText className={styles.body} text={style.narration} />
						)}
					</div>
				)}
				{style.references && style.references.length > 0 && (
					<div className={styles.block}>
						<div className={`label-caps-zh ${styles.blockLabel}`}>
							{t('画风参考')}
						</div>
						<div className={styles.refs}>
							{(() => {
								const seen = new Map<string, number>()
								return style.references?.map((ref, index) => {
									const base = `${ref.path}-${ref.description}`
									const count = (seen.get(base) ?? 0) + 1
									seen.set(base, count)
									return (
										<button
											key={`${base}-${count}`}
											type="button"
											className={styles.refCard}
											onClick={() =>
												onPreview?.({
													kind: 'styleRef',
													styleId: style.id,
													index,
													title: ref.description,
													path: ref.path,
													gradientIndex: hashIndex(ref.path, 6),
												})
											}
										>
											<StyleRefThumb path={ref.path} alt={ref.description} />
											<div className={styles.refTitle}>{ref.description}</div>
										</button>
									)
								})
							})()}
						</div>
					</div>
				)}
			</div>

			<OtherFields
				entry={style as unknown as Record<string, unknown>}
				omit={handledStyleKeys}
				chapterOrder={chapterOrder}
				workId={workId}
			/>

			<EntryConflicts conflict={conflict} />

			{renderOccurrences?.(style)}
		</article>
	)
})

export const StylesView = memo(function StylesView({
	entries,
	focused,
	chapterOrder,
	renderOccurrences,
	workId,
	onPreview,
	onAskAgent,
	onPatch,
	onReload,
	conflictFor,
}: {
	entries: readonly BibleStyle[]
	focused?: string
	chapterOrder?: ReadonlyMap<string, number>
	renderOccurrences?: (entry: BibleStyle) => ReactNode
	workId?: string
	onPreview?: (target: PreviewTarget) => void
	onAskAgent?: (entryId: string) => void
	onPatch?: (
		entryId: string,
		changes: Record<string, string>,
	) => Promise<EditableSaveResult>
	onReload?: () => unknown
	conflictFor?: (entryId: string) => ConflictRenderProps | undefined
}) {
	if (!entries.length)
		return (
			<Card>
				<EmptyState
					icon={Palette}
					title={t('暂无风格设定')}
					text={t('综合提取的画风与旁白设定会列在这里。')}
				/>
			</Card>
		)
	return (
		<div className={styles.cards}>
			{entries.map((style) => (
				<StyleCard
					key={style.id}
					style={style}
					focused={focused === style.id}
					chapterOrder={chapterOrder}
					renderOccurrences={renderOccurrences}
					workId={workId}
					onPreview={onPreview}
					onAskAgent={onAskAgent}
					onPatch={onPatch}
					onReload={onReload}
					conflict={conflictFor?.(style.id)}
				/>
			))}
		</div>
	)
})
