import { Palette } from 'lucide-react'
import { type CSSProperties, type ReactNode, useState } from 'react'
import { Card, EmptyState } from '../../components'
import { scoped } from '../../i18n'
import styles from './BiblePage.module.css'
import {
	assetResourceUrl,
	type BibleStyle,
	coverGradientVar,
	hashIndex,
	type PreviewTarget,
} from './bibleHelpers'
import { ClampedText } from './ChangeList'
import { EditableText } from './EditableText'
import { AskAgentButton, LayerChip, StatusChip } from './EntryChips'
import { OtherFields } from './OtherFields'

const t = scoped('bible')

const handledStyleKeys = ['description', 'narration', 'references'] as const

function StyleRefThumb({ path, alt }: { path: string; alt: string }) {
	const [failed, setFailed] = useState(false)
	const url = assetResourceUrl(path)
	const thumbStyle = {
		'--styleref-bg': coverGradientVar(path),
	} as CSSProperties
	return (
		<div className={styles.styleRefThumb} style={thumbStyle}>
			{url && !failed && (
				<img
					className={styles.styleRefImg}
					src={url}
					alt={alt}
					loading="lazy"
					onError={() => setFailed(true)}
				/>
			)}
		</div>
	)
}

export function StylesView({
	entries,
	focused,
	chapterOrder,
	renderOccurrences,
	onPreview,
	onAskAgent,
	onPatch,
}: {
	entries: readonly BibleStyle[]
	focused?: string
	chapterOrder?: ReadonlyMap<string, number>
	renderOccurrences?: (entry: BibleStyle) => ReactNode
	onPreview?: (target: PreviewTarget) => void
	onAskAgent?: (entryId: string) => void
	onPatch?: (
		entryId: string,
		changes: Record<string, string>,
	) => Promise<boolean>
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
		<>
			{entries.map((style) => (
				<article
					key={style.id}
					className={styles.card}
					id={`bible-entry-${style.id}`}
					data-focused={focused === style.id || undefined}
				>
					<header className={styles.cardHead}>
						<StatusChip status={style.status} />
						<LayerChip entry={style} />
						<span className={styles.cardActions}>
							<AskAgentButton onAskAgent={onAskAgent} entryId={style.id} />
						</span>
					</header>

					{style.conflict && (
						<p className={styles.conflictBox}>{style.conflict}</p>
					)}

					<div className={styles.styleBlocks}>
						<div className={styles.styleBlock}>
							<div className={`label-caps label-caps-zh ${styles.styleLabel}`}>
								{t('画风 / 主视觉参考')}
							</div>
							{onPatch ? (
								<EditableText
									text={style.description}
									entryId={style.id}
									field="description"
									onSave={onPatch}
								/>
							) : (
								<ClampedText
									className={styles.styleBody}
									text={style.description}
								/>
							)}
						</div>
						{style.narration && (
							<div className={styles.styleBlock}>
								<div
									className={`label-caps label-caps-zh ${styles.styleLabel}`}
								>
									{t('旁白语气')}
								</div>
								{onPatch ? (
									<EditableText
										text={style.narration}
										entryId={style.id}
										field="narration"
										onSave={onPatch}
									/>
								) : (
									<ClampedText
										className={styles.styleBody}
										text={style.narration}
									/>
								)}
							</div>
						)}
						{style.references && style.references.length > 0 && (
							<div className={styles.styleBlock}>
								<div
									className={`label-caps label-caps-zh ${styles.styleLabel}`}
								>
									{t('画风参考')}
								</div>
								<div className={styles.styleRefs}>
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
													className={`${styles.mediaCard} ${styles.styleRefCard} nl-card-interactive`}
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
													<StyleRefThumb
														path={ref.path}
														alt={ref.description}
													/>
													<div className={styles.styleRefTitle}>
														{ref.description}
													</div>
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
					/>

					{renderOccurrences?.(style)}
				</article>
			))}
		</>
	)
}
