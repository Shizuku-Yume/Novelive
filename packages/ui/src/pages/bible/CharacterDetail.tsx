import { ArrowRight, FolderOpen, Lock, PenLine, Sparkles } from 'lucide-react'
import type { CSSProperties, ReactNode } from 'react'
import { Fragment, useState } from 'react'
import {
	Button,
	Chip,
	SectionLabel,
	SourceParagraphPopover,
} from '../../components'
import { bibleEnumLabel } from '../../format/bible-fields'
import { formatParagraphLabel } from '../../format/chapter'
import { scoped } from '../../i18n'
import {
	ChangeList,
	ClampedText,
	LayerChip,
	OtherFields,
	StatusChip,
} from './BibleFields'
import styles from './BiblePage.module.css'
import type { ConflictRenderProps } from './BibleProjectionView'
import {
	assetResourceUrl,
	type BibleCharacter,
	chapterText,
	coverGradientVar,
	coverInkVar,
	hashIndex,
	isWithinChapter,
	nameOrSlug,
	type PreviewTarget,
	type ResolvedAssetMap,
} from './bibleHelpers'
import ownStyles from './CharacterDetail.module.css'
import { ConflictCompare } from './ConflictCompare'
import { type EditableSaveResult, EditableText } from './EditableText'
import { type OverflowItem, OverflowMenu } from './OverflowMenu'

const t = scoped('bible')

const handledCharacterKeys = [
	'name',
	'originalName',
	'aliases',
	'major',
	'addresses',
	'identity',
	'personality',
	'speech',
	'appearance',
	'costumes',
	'expressions',
	'references',
	'reuse',
	'knows',
	'changes',
	'firstSeenChapter',
	'revealedChapter',
	'figure',
	'voice',
	'evidence',
] as const

type VoiceSample = { chapterId: string; paragraphId: string; quote: string }

function occurrenceCount(character: BibleCharacter): number {
	const refs = [
		...(Array.isArray(character.evidence) ? character.evidence : []),
		...(Array.isArray(
			(character as unknown as Record<string, unknown>).occurrences,
		)
			? ((character as unknown as Record<string, unknown>)
					.occurrences as unknown[])
			: []),
	]
	const keys = new Set<string>()
	for (const ref of refs) {
		if (!ref || typeof ref !== 'object') continue
		const record = ref as { chapterId?: unknown; paragraphId?: unknown }
		if (
			typeof record.chapterId !== 'string' ||
			typeof record.paragraphId !== 'string'
		)
			continue
		keys.add(`${record.chapterId}/${record.paragraphId}`)
	}
	return keys.size
}

/** 档案头部头像：有基准肖像用真图，否则散列渐变 + 首字符字母徽标——
 *  与索引行同一语言，永不渲染线框 User 图标 */
export function CharacterAvatar({
	character,
	size = 44,
	resolvedAssets,
	assetVersions,
}: {
	character: Pick<BibleCharacter, 'id' | 'name' | 'reuse'>
	size?: number
	resolvedAssets?: ResolvedAssetMap
	assetVersions?: Readonly<Record<string, number>>
}) {
	const assetId = `${character.id}/base/base`
	const portraitUrl = assetResourceUrl(
		resolvedAssets?.[assetId],
		assetVersions?.[assetId],
	)
	const avatarStyle = {
		'--avatar-size': `${size}px`,
		'--avatar-bg': coverGradientVar(character.id),
		'--avatar-ink': coverInkVar(character.id),
	} as CSSProperties
	const initial = (character.name.trim().charAt(0) || '·').toUpperCase()
	return (
		<span className={ownStyles.avatarBadge} style={avatarStyle}>
			{portraitUrl ? (
				<img src={portraitUrl} alt="" decoding="async" loading="lazy" />
			) : (
				<span
					className={ownStyles.avatarInitial}
					style={{ fontSize: Math.round(size * 0.42) }}
					aria-hidden="true"
				>
					{initial}
				</span>
			)}
		</span>
	)
}

/** 一条冲突的字段级内联块：fields 里命中 affectedKey 的字段对比整段拆出。
 *  一个冲突提案可覆盖多个字段；按行锚定时只渲染该字段的行。
 *  wrapperClassName 给调用方决定网格跨度（dl 里 1/-1，卡片里默认流）。 */
function FieldConflicts({
	conflict,
	affectedKeys,
	wrapperClassName,
}: {
	conflict: ConflictRenderProps | undefined
	affectedKeys: readonly string[]
	wrapperClassName?: string
}) {
	if (!conflict) return null
	const items = conflict.conflicts.filter((item) =>
		item.fields.some((field) => affectedKeys.includes(field.key)),
	)
	if (!items.length) return null
	const blocks = items.map((item) => (
		<ConflictCompare
			key={item.key}
			item={item}
			pending={conflict.pendingIds.has(item.proposalId)}
			focused={conflict.conflictFocusKey === item.key}
			onAdopt={conflict.onAdopt}
			onKeepOriginal={conflict.onKeepOriginal}
			onlyFields={affectedKeys}
		/>
	))
	return wrapperClassName ? (
		<div className={wrapperClassName}>{blocks}</div>
	) : (
		blocks
	)
}

/** 灯箱标题按 角色 · 造型 · 表情 组合，去掉重复段（造型与表情描述同源时） */
function expressionTitle(
	characterName: string,
	costumeName: string,
	exprName: string,
): string {
	return [characterName, costumeName, exprName]
		.filter(
			(segment, index, list) => segment && list.indexOf(segment) === index,
		)
		.join(' · ')
}

/** 侧栏 88×108 缩略块：造型×表情清单，点击打开灯箱（重绘入口在灯箱内） */
function AsideThumb({
	character,
	costumeId,
	costumeName,
	expr,
	resolvedAssets,
	assetVersions,
	onPreview,
}: {
	character: BibleCharacter
	costumeId: string
	costumeName: string
	expr: { id: string; description: string }
	resolvedAssets?: ResolvedAssetMap
	assetVersions?: Readonly<Record<string, number>>
	onPreview?: (target: PreviewTarget) => void
}) {
	const assetId = `${character.id}/${costumeId}/${expr.id}`
	const cachePath = resolvedAssets?.[assetId] ?? undefined
	const imgUrl = assetResourceUrl(cachePath, assetVersions?.[assetId])
	const exprName = nameOrSlug(expr)
	const title = expressionTitle(character.name, costumeName, exprName)
	const openPreview = () => {
		onPreview?.({
			kind: 'expression',
			charId: character.id,
			costumeId,
			exprId: expr.id,
			assetId,
			title,
		})
	}
	return (
		<button
			type="button"
			className={ownStyles.asideThumb}
			onClick={openPreview}
			title={title}
		>
			<div className={ownStyles.asideThumbFrame}>
				{imgUrl ? (
					<img src={imgUrl} alt={exprName} decoding="async" loading="lazy" />
				) : (
					<span className={ownStyles.asideThumbEmpty} aria-hidden="true">
						<PenLine size={16} strokeWidth={1.8} />
					</span>
				)}
			</div>
			<span className={ownStyles.asideThumbName}>{exprName}</span>
		</button>
	)
}

/** 造型与表情缩略清单：与 OutfitExpressions 画廊同源（含合成基础造型），
 *  只收章节截止内可见的造型 */
function galleryThumbs(
	character: BibleCharacter,
	chapterCutoff?: number,
	chapterOrder?: ReadonlyMap<string, number>,
): {
	key: string
	costumeId: string
	costumeName: string
	expr: { id: string; description: string }
}[] {
	const costumes = character.costumes ?? []
	const visibleCostumes = costumes.filter((costume) =>
		isWithinChapter(costume.fromChapter, chapterCutoff, chapterOrder),
	)
	const expressions = character.expressions ?? []
	const thumbs: {
		key: string
		costumeId: string
		costumeName: string
		expr: { id: string; description: string }
	}[] = []
	if (visibleCostumes.length === 0) {
		if (expressions.length === 0) return []
		return expressions.map((expr) => ({
			key: `base/${expr.id}`,
			costumeId: 'base',
			costumeName: t('基础造型'),
			expr,
		}))
	}
	for (const costume of visibleCostumes) {
		const syntheticBase = expressions.length === 0
		const exprList = syntheticBase
			? [{ id: 'base', description: costume.description }]
			: expressions
		const costumeName = nameOrSlug(costume)
		for (const expr of exprList) {
			thumbs.push({
				key: `${costume.id}/${expr.id}`,
				costumeId: costume.id,
				costumeName,
				expr,
			})
		}
	}
	return thumbs
}

/** 造型文字档案：造型名 + 章节 + 描述与未来造型提示。
 *  表情/造型缩略图统一归情境侧栏（88×108 清单，含灯箱与重绘入口），
 *  卡内不再铺重复缩略条——同一屏幕上同一张缩略图只出现一次。 */
function OutfitDescriptions({
	character,
	chapterCutoff,
	chapterOrder,
}: {
	character: BibleCharacter
	chapterCutoff?: number
	chapterOrder?: ReadonlyMap<string, number>
}) {
	const costumes = character.costumes ?? []
	const visibleCostumes = costumes.filter((costume) =>
		isWithinChapter(costume.fromChapter, chapterCutoff, chapterOrder),
	)
	const futureCostumes = costumes.filter(
		(costume) =>
			!isWithinChapter(costume.fromChapter, chapterCutoff, chapterOrder),
	)

	if (visibleCostumes.length === 0 && futureCostumes.length === 0) return null

	return (
		<section className={styles.detailSection}>
			<SectionLabel>{t('造型')}</SectionLabel>
			<div className={styles.outfitList}>
				{visibleCostumes.map((costume, index) => (
					<div key={costume.id} className={styles.outfitBlock}>
						<div className={styles.outfitHead}>
							<span className={styles.outfitName}>
								{t('造型 {{n}}', { n: index + 1 })}
							</span>
							{costume.fromChapter && (
								<Chip>{chapterText(costume.fromChapter, chapterOrder)}</Chip>
							)}
						</div>
						<p className={styles.outfitDesc}>{costume.description}</p>
					</div>
				))}
				{futureCostumes.map((costume) => (
					<div key={costume.id} className={styles.futureOutfit}>
						<Lock aria-hidden="true" size={13} strokeWidth={1.8} />
						<span>
							{t('{{chapter}} 起有新造型「{{name}}」（当前筛选不展示）', {
								chapter: chapterText(costume.fromChapter, chapterOrder),
								name: nameOrSlug(costume),
							})}
						</span>
					</div>
				))}
			</div>
		</section>
	)
}

/** 一条 voice sample 的章节引用：sample 有 chapterId 才可解析原文浮层；
 *  bible.get 的 voiceSample 只承诺 paragraphId/quote，开放 chapterId 存在时用。 */
function VoiceCitation({
	sample,
	chapterOrder,
	workId,
}: {
	sample: VoiceSample
	chapterOrder?: ReadonlyMap<string, number>
	workId?: string
}) {
	const [open, setOpen] = useState(false)
	const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null)
	const paragraph = formatParagraphLabel(sample.paragraphId)
	const chapter = sample.chapterId
		? chapterText(sample.chapterId, chapterOrder)
		: ''
	const label = [chapter, paragraph].filter(Boolean).join(' · ')
	if (!label) return null
	if (!workId || !sample.chapterId)
		return <span className={ownStyles.citationChip}>{label}</span>
	return (
		<>
			<button
				type="button"
				className={ownStyles.citationChip}
				onClick={(event) => {
					setAnchorEl(event.currentTarget)
					setOpen(true)
				}}
			>
				{label}
			</button>
			{open ? (
				<SourceParagraphPopover
					workId={workId}
					chapterId={sample.chapterId}
					paragraphId={sample.paragraphId}
					fallbackQuote={sample.quote}
					open
					onClose={() => setOpen(false)}
					anchorEl={anchorEl}
				/>
			) : null}
		</>
	)
}

function VoiceSection({
	character,
	chapterOrder,
	workId,
}: {
	character: BibleCharacter
	chapterOrder?: ReadonlyMap<string, number>
	workId?: string
}) {
	const voice = character.voice
	if (!voice?.notes && !voice?.samples?.length) return null
	return (
		<section className={styles.detailSection}>
			<SectionLabel>{t('声音')}</SectionLabel>
			{voice.notes ? <p className={styles.detailText}>{voice.notes}</p> : null}
			{(voice.samples ?? []).map((sample) => (
				<blockquote
					key={`${(sample as VoiceSample).chapterId ?? ''}/${sample.paragraphId}/${sample.quote}`}
					className={ownStyles.voiceQuote}
				>
					<p className={styles.detailText}>{sample.quote}</p>
					<VoiceCitation
						sample={sample as VoiceSample}
						chapterOrder={chapterOrder}
						workId={workId}
					/>
				</blockquote>
			))}
		</section>
	)
}

/** 档案主文（article）：吸顶 72px 档案头 + 策展字段/章节事实。
 *  情境侧栏由父视图单独渲染 CharacterRail；本组件不再内嵌 aside。 */
export function CharacterDetail({
	character,
	characters,
	focused,
	chapterCutoff,
	chapterOrder,
	resolvedAssets,
	assetVersions,
	onAskAgent,
	onPatch,
	onReload,
	onOpenFolder,
	conflict,
	workId,
}: {
	character: BibleCharacter
	characters: readonly BibleCharacter[]
	focused?: boolean
	chapterCutoff?: number
	chapterOrder?: ReadonlyMap<string, number>
	resolvedAssets?: ResolvedAssetMap
	assetVersions?: Readonly<Record<string, number>>
	onPreview?: (target: PreviewTarget) => void
	onAskAgent?: (entryId: string) => void
	onPatch?: (
		entryId: string,
		changes: Record<string, string>,
	) => Promise<EditableSaveResult>
	onReload?: () => unknown
	onOpenFolder?: (entryId: string) => void
	conflict?: ConflictRenderProps
	workId?: string
}) {
	const [showAllAliases, setShowAllAliases] = useState(false)

	const beforeFirst =
		Boolean(character.firstSeenChapter) &&
		!isWithinChapter(character.firstSeenChapter, chapterCutoff, chapterOrder)

	const figureParts = [
		character.figure?.gender
			? bibleEnumLabel('gender', character.figure.gender)
			: undefined,
		character.figure?.age
			? bibleEnumLabel('age', character.figure.age)
			: undefined,
	].filter(Boolean)
	const profileRows: { key: string; label: string; content: ReactNode }[] = []
	if (character.originalName)
		profileRows.push({
			key: 'originalName',
			label: t('原文名字'),
			content: character.originalName,
		})
	if (character.aliases.length > 0) {
		const visibleAliases = showAllAliases
			? character.aliases
			: character.aliases.slice(0, 6)
		const hiddenCount = character.aliases.length - visibleAliases.length
		profileRows.push({
			key: 'aliases',
			label: t('别名'),
			content: (
				<ul className={styles.chipList}>
					{visibleAliases.map((alias) => (
						<li key={alias}>
							<Chip>{alias}</Chip>
						</li>
					))}
					{hiddenCount > 0 && (
						<li>
							<button
								type="button"
								className={ownStyles.aliasToggle}
								onClick={() => setShowAllAliases(true)}
							>
								+{hiddenCount}
							</button>
						</li>
					)}
				</ul>
			),
		})
	}
	if (figureParts.length > 0)
		profileRows.push({
			key: 'figure',
			label: t('人物标签'),
			content: (
				<ul className={styles.chipList}>
					{figureParts.map((part) => (
						<li key={part}>
							<Chip>{part}</Chip>
						</li>
					))}
				</ul>
			),
		})
	if (character.identity || onPatch)
		profileRows.push({
			key: 'identity',
			label: t('身份'),
			content: (
				<span className={styles.prose}>
					<EditableText
						text={character.identity}
						entryId={character.id}
						field="identity"
						label={t('身份')}
						onSave={onPatch}
						onReload={onReload}
					/>
				</span>
			),
		})
	if (character.personality || onPatch)
		profileRows.push({
			key: 'personality',
			label: t('性格'),
			content: (
				<span className={styles.prose}>
					<EditableText
						text={character.personality}
						entryId={character.id}
						field="personality"
						label={t('性格')}
						onSave={onPatch}
						onReload={onReload}
					/>
				</span>
			),
		})
	if (character.speech || onPatch)
		profileRows.push({
			key: 'speech',
			label: t('说话方式'),
			content: (
				<span className={styles.prose}>
					<EditableText
						text={character.speech}
						entryId={character.id}
						field="speech"
						label={t('说话方式')}
						onSave={onPatch}
						onReload={onReload}
					/>
				</span>
			),
		})

	const knows = (character.knows ?? []).filter((item) =>
		isWithinChapter(item.chapterId, chapterCutoff, chapterOrder),
	)

	const hasAppearanceText = Boolean(character.appearance?.description?.trim())

	const metaParts = [
		character.firstSeenChapter
			? t('{{chapter}}首次出场', {
					chapter: chapterText(character.firstSeenChapter, chapterOrder),
				})
			: '',
		occurrenceCount(character) > 0
			? t('出现 {{count}} 处', { count: occurrenceCount(character) })
			: '',
		(character.costumes?.length ?? 0) > 0
			? t('{{count}} 套造型', { count: character.costumes?.length ?? 0 })
			: '',
		character.major ? t('主要角色') : '',
		character.revealedChapter
			? t('揭示章节 {{chapter}}', {
					chapter: chapterText(character.revealedChapter, chapterOrder),
				})
			: '',
		beforeFirst ? t('当前章节前尚未出场') : '',
	].filter(Boolean)

	const overflowItems: OverflowItem[] = []
	if (onOpenFolder)
		overflowItems.push({
			label: t('在文件夹中打开'),
			icon: FolderOpen,
			onSelect: () => onOpenFolder(character.id),
		})

	return (
		<article
			className={`${styles.card} ${beforeFirst ? styles.charDimmed : ''}`}
			id={`bible-entry-${character.id}`}
			data-focused={focused || undefined}
		>
			<header className={ownStyles.stickyHeader}>
				<CharacterAvatar
					character={character}
					size={56}
					resolvedAssets={resolvedAssets}
					assetVersions={assetVersions}
				/>
				<div className={ownStyles.stickyHeaderBody}>
					<div className={styles.charTitleRow}>
						<h3 className={ownStyles.characterName}>{character.name}</h3>
						<StatusChip
							status={character.status}
							conflict={character.conflict}
						/>
						<LayerChip entry={character} />
					</div>
					{metaParts.length > 0 && (
						<div className={ownStyles.headerMeta}>{metaParts.join(' · ')}</div>
					)}
				</div>
				<span className={styles.cardActions}>
					{onAskAgent && (
						<Button
							variant="secondary"
							size="sm"
							icon={Sparkles}
							onClick={() => onAskAgent(character.id)}
						>
							{t('问 Agent')}
						</Button>
					)}
					{overflowItems.length > 0 && <OverflowMenu items={overflowItems} />}
				</span>
			</header>

			{character.conflict && (
				<p className={styles.conflictBox}>{character.conflict}</p>
			)}

			{/* 名字/别名类字段冲突：锚定在头部之后、字段列表之前 */}
			<FieldConflicts
				conflict={conflict}
				affectedKeys={['name', 'originalName', 'aliases', 'figure']}
			/>

			{profileRows.length > 0 && (
				<dl className={`${styles.fields} ${ownStyles.profileFields}`}>
					{profileRows.map((row) => (
						<Fragment key={row.key}>
							<dt>{row.label}</dt>
							<dd>{row.content}</dd>
							<FieldConflicts
								conflict={conflict}
								affectedKeys={[row.key]}
								wrapperClassName={styles.fieldWide}
							/>
						</Fragment>
					))}
				</dl>
			)}

			{character.appearance && (
				<section className={styles.detailSection}>
					<SectionLabel>{t('外貌')}</SectionLabel>
					<FieldConflicts conflict={conflict} affectedKeys={['appearance']} />
					{/* 锚点特征/关键颜色与身份/性格同一 dl.fields 两列网格；
					    描述有值时在前，空描述的可编辑幽灵行挪到子字段之后，不压在上面 */}
					{hasAppearanceText && (
						<div className={styles.prose}>
							{onPatch ? (
								<EditableText
									text={character.appearance.description}
									entryId={character.id}
									field="appearance.description"
									label={t('外貌')}
									onSave={onPatch}
									onReload={onReload}
								/>
							) : (
								<ClampedText
									className={styles.detailText}
									text={character.appearance.description}
								/>
							)}
						</div>
					)}
					<dl className={`${styles.fields} ${ownStyles.profileFields}`}>
						{character.appearance.anchorFeatures &&
							character.appearance.anchorFeatures.length > 0 && (
								<Fragment key="anchorFeatures">
									<dt>{t('锚点特征')}</dt>
									<dd>
										<ul className={ownStyles.anchorList}>
											{character.appearance.anchorFeatures.map((feature) => (
												<li key={feature}>{feature}</li>
											))}
										</ul>
									</dd>
								</Fragment>
							)}
						{character.appearance.keyColors && (
							<Fragment key="keyColors">
								<dt>{t('关键颜色')}</dt>
								<dd>
									<dl className={ownStyles.keyColors}>
										<div>
											<dt>{t('发色')}</dt>
											<dd>{character.appearance.keyColors.hair}</dd>
										</div>
										<div>
											<dt>{t('瞳色')}</dt>
											<dd>{character.appearance.keyColors.eyes}</dd>
										</div>
										<div>
											<dt>{t('服装')}</dt>
											<dd>{character.appearance.keyColors.clothing}</dd>
										</div>
									</dl>
								</dd>
							</Fragment>
						)}
					</dl>
					{!hasAppearanceText && onPatch && (
						<div className={styles.prose}>
							<EditableText
								text={character.appearance.description}
								entryId={character.id}
								field="appearance.description"
								label={t('外貌')}
								placeholder={t('补充外貌描述…')}
								onSave={onPatch}
								onReload={onReload}
							/>
						</div>
					)}
				</section>
			)}

			<VoiceSection
				character={character}
				chapterOrder={chapterOrder}
				workId={workId}
			/>
			<FieldConflicts conflict={conflict} affectedKeys={['voice']} />

			{character.addresses && character.addresses.length > 0 && (
				<section className={styles.detailSection}>
					<SectionLabel>{t('称呼')}</SectionLabel>
					<ul className={styles.objectList}>
						{(() => {
							const seen = new Map<string, number>()
							return character.addresses.map((address) => {
								const speakerName =
									characters.find((item) => item.id === address.speakerId)
										?.name ?? t('未命名角色')
								const base = `${address.speakerId}-${address.name}`
								const count = (seen.get(base) ?? 0) + 1
								seen.set(base, count)
								return (
									<li key={`${base}-${count}`} className={styles.addressRow}>
										<span>{speakerName}</span>
										<ArrowRight
											aria-hidden="true"
											size={13}
											strokeWidth={1.8}
										/>
										<strong>{address.name}</strong>
									</li>
								)
							})
						})()}
					</ul>
				</section>
			)}

			<OutfitDescriptions
				character={character}
				chapterCutoff={chapterCutoff}
				chapterOrder={chapterOrder}
			/>

			{knows.length > 0 && (
				<section className={styles.detailSection}>
					<SectionLabel>{t('已知事实')}</SectionLabel>
					<ul className={styles.objectList}>
						{(() => {
							const seen = new Map<string, number>()
							return knows.map((item) => {
								const base = `${item.chapterId}-${item.fact}`
								const count = (seen.get(base) ?? 0) + 1
								seen.set(base, count)
								return (
									<li key={`${base}-${count}`} className={styles.changeRow}>
										<Chip>{chapterText(item.chapterId, chapterOrder)}</Chip>
										<span>{item.fact}</span>
									</li>
								)
							})
						})()}
					</ul>
				</section>
			)}

			{(character.changes?.length ?? 0) > 0 && (
				<section className={styles.detailSection}>
					<SectionLabel>{t('剧情变化')}</SectionLabel>
					<ChangeList
						changes={character.changes}
						chapterCutoff={chapterCutoff}
						chapterOrder={chapterOrder}
					/>
				</section>
			)}

			{/* 其余字段（外貌/造型/表情/称呼/章节等未逐行锚定的键）的冲突兜底：
			    收在卡片尾部，保证每条冲突总在条目卡内有一处可达 */}
			<FieldConflicts
				conflict={conflict}
				affectedKeys={
					conflict
						? [
								...new Set(
									conflict.conflicts.flatMap((item) =>
										item.fields.map((field) => field.key),
									),
								),
							].filter(
								(key) =>
									![
										'name',
										'originalName',
										'aliases',
										'appearance',
										'voice',
									].includes(key) &&
									!profileRows.some((row) => row.key === key),
							)
						: []
				}
			/>

			<OtherFields
				entry={character as unknown as Record<string, unknown>}
				omit={handledCharacterKeys}
				chapterOrder={chapterOrder}
				workId={workId}
			/>
		</article>
	)
}

/** 侧栏参考图 136×168 缩略块：真图直读；加载失败回渐变 + 铅笔占位。 */
function RailRefThumb({
	reference,
	index,
	count,
	onPreview,
}: {
	reference: { path: string; description: string }
	index: number
	count: number
	onPreview?: (target: PreviewTarget) => void
}) {
	const [failed, setFailed] = useState(false)
	const url = assetResourceUrl(reference.path)
	const previewTarget = (nextIndex: number): PreviewTarget => ({
		kind: 'reference',
		title: reference.description,
		description: reference.description,
		path: reference.path,
		gradientIndex: hashIndex(reference.path, 6),
		index: nextIndex,
		count,
		onStep:
			count > 1
				? (delta) => onPreview?.(previewTarget(nextIndex + delta))
				: undefined,
	})
	const open = () => onPreview?.(previewTarget(index))
	return (
		<button
			type="button"
			className={ownStyles.refThumb}
			style={{ background: coverGradientVar(reference.path) }}
			onClick={open}
		>
			{url && !failed ? (
				<img
					src={url}
					alt={reference.description}
					decoding="async"
					loading="lazy"
					onError={() => setFailed(true)}
				/>
			) : (
				<span className={ownStyles.refThumbEmpty} aria-hidden="true">
					<PenLine size={16} strokeWidth={1.8} />
				</span>
			)}
			<span className={ownStyles.refThumbCaption}>
				{reference.description.replace(
					/^illustration-(\d+)/i,
					`${t('插图')} $1`,
				)}
			</span>
		</button>
	)
}

/** 角色情境侧栏：参考图 / 造型表情缩略清单 / 相关角色 / 出现位置。 */
export function CharacterRail({
	character,
	characters,
	occurrences,
	resolvedAssets,
	assetVersions,
	onPreview,
	onFocusCharacter,
	chapterOrder,
	variant,
}: {
	character: BibleCharacter
	characters: readonly BibleCharacter[]
	occurrences?: ReactNode
	resolvedAssets?: ResolvedAssetMap
	assetVersions?: Readonly<Record<string, number>>
	onPreview?: (target: PreviewTarget) => void
	onFocusCharacter?: (characterId: string) => void
	workId?: string
	chapterOrder?: ReadonlyMap<string, number>
	variant: 'column' | 'strip'
}) {
	const thumbs = galleryThumbs(character, undefined, chapterOrder)
	// 一张都没画出来时收起整个网格：只留一行「N 套造型未出图」
	const drawnThumbs = resolvedAssets
		? thumbs.filter(
				(thumb) =>
					resolvedAssets[`${character.id}/${thumb.costumeId}/${thumb.expr.id}`],
			).length
		: 0
	const relatedCharacters: { other: BibleCharacter; addressName: string }[] = []
	if (character.addresses) {
		const seen = new Set<string>()
		for (const address of character.addresses) {
			if (seen.has(address.speakerId)) continue
			seen.add(address.speakerId)
			const other = characters.find((item) => item.id === address.speakerId)
			if (other) relatedCharacters.push({ other, addressName: address.name })
		}
	}
	const references = character.references ?? []
	const sections = [
		references.length > 0,
		thumbs.length > 0,
		relatedCharacters.length > 0,
		Boolean(occurrences),
	]
	if (!sections.some(Boolean)) return null
	return (
		<div
			className={`${ownStyles.rail} ${variant === 'strip' ? ownStyles.railStrip : ''}`}
			data-variant={variant}
		>
			{references.length > 0 && (
				<section className={ownStyles.railSection}>
					<SectionLabel>{t('参考图')}</SectionLabel>
					<div className={ownStyles.refThumbGrid}>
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
										index={index}
										count={references.length}
										onPreview={onPreview}
									/>
								)
							})
						})()}
					</div>
				</section>
			)}
			{thumbs.length > 0 && (
				<section className={ownStyles.railSection}>
					<SectionLabel>{t('造型与表情')}</SectionLabel>
					{drawnThumbs === 0 ? (
						<p className={ownStyles.railQuiet}>
							{t('{{count}} 套造型未出图', { count: thumbs.length })}
						</p>
					) : null}
					{drawnThumbs > 0 && (
						<div className={ownStyles.asideThumbs}>
							{thumbs.map((thumb) => (
								<AsideThumb
									key={thumb.key}
									character={character}
									costumeId={thumb.costumeId}
									costumeName={thumb.costumeName}
									expr={thumb.expr}
									resolvedAssets={resolvedAssets}
									assetVersions={assetVersions}
									onPreview={onPreview}
								/>
							))}
						</div>
					)}
				</section>
			)}
			{relatedCharacters.length > 0 && (
				<section className={ownStyles.railSection}>
					<SectionLabel>{t('相关角色')}</SectionLabel>
					<div className={ownStyles.relList}>
						{relatedCharacters.map(({ other, addressName }) => (
							<button
								key={other.id}
								type="button"
								className={ownStyles.relRow}
								onClick={() => onFocusCharacter?.(other.id)}
							>
								<span
									className={ownStyles.relAvatar}
									style={
										{
											'--avatar-bg': coverGradientVar(other.id),
											'--avatar-ink': coverInkVar(other.id),
										} as CSSProperties
									}
									aria-hidden="true"
								>
									{[...other.name][0] ?? ''}
								</span>
								<span className={ownStyles.relNames}>
									<span className={ownStyles.relLine}>{other.name}</span>
									<span className={ownStyles.relKind}>
										{t('称呼其为「{{name}}」', { name: addressName })}
									</span>
								</span>
							</button>
						))}
					</div>
				</section>
			)}
			{occurrences && (
				<section className={ownStyles.railSection}>{occurrences}</section>
			)}
		</div>
	)
}
