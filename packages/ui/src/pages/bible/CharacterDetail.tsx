import { ArrowRight, FolderOpen, Lock, PenLine } from 'lucide-react'
import type { CSSProperties, ReactNode } from 'react'
import { Fragment } from 'react'
import { Chip, IconButton, SectionLabel } from '../../components'
import { scoped } from '../../i18n'
import {
	AskAgentButton,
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
	isWithinChapter,
	nameOrSlug,
	type PreviewTarget,
	type ResolvedAssetMap,
} from './bibleHelpers'
import ownStyles from './CharacterDetail.module.css'
import { ConflictCompare } from './ConflictCompare'
import { type EditableSaveResult, EditableText } from './EditableText'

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
] as const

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
			className={styles.asideThumb}
			onClick={openPreview}
			title={title}
		>
			<div className={styles.asideThumbFrame}>
				{imgUrl ? (
					<img src={imgUrl} alt={exprName} decoding="async" loading="lazy" />
				) : (
					<span className={ownStyles.asideThumbEmpty} aria-hidden="true">
						<PenLine size={16} strokeWidth={1.8} />
					</span>
				)}
			</div>
			<span className={styles.asideThumbName}>{exprName}</span>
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

export function CharacterDetail({
	character,
	characters,
	focused,
	occurrences,
	chapterCutoff,
	chapterOrder,
	resolvedAssets,
	assetVersions,
	onPreview,
	onAskAgent,
	onPatch,
	onReload,
	onOpenFolder,
	conflict,
}: {
	character: BibleCharacter
	characters: readonly BibleCharacter[]
	focused?: boolean
	occurrences?: ReactNode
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
}) {
	const beforeFirst =
		Boolean(character.firstSeenChapter) &&
		!isWithinChapter(character.firstSeenChapter, chapterCutoff, chapterOrder)

	const profileRows: { key: string; label: string; content: ReactNode }[] = []
	if (character.originalName)
		profileRows.push({
			key: 'originalName',
			label: t('原文名字'),
			content: character.originalName,
		})
	if (character.aliases.length > 0)
		profileRows.push({
			key: 'aliases',
			label: t('别名'),
			content: (
				<ul className={styles.chipList}>
					{character.aliases.map((alias) => (
						<li key={alias}>
							<Chip>{alias}</Chip>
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

	// 情境侧栏数据：与画廊同源的造型×表情缩略清单
	const thumbs = galleryThumbs(character, chapterCutoff, chapterOrder)

	// 相关角色：本角色如何称呼他们（speakerId 解析回角色表），去重保序
	const relatedCharacters: BibleCharacter[] = []
	if (character.addresses) {
		const seen = new Set<string>()
		for (const address of character.addresses) {
			if (seen.has(address.speakerId)) continue
			seen.add(address.speakerId)
			const other = characters.find((item) => item.id === address.speakerId)
			if (other) relatedCharacters.push(other)
		}
	}

	return (
		<div className={ownStyles.detailGrid}>
			<article
				className={`${styles.card} ${beforeFirst ? styles.charDimmed : ''}`}
				id={`bible-entry-${character.id}`}
				data-focused={focused || undefined}
			>
				<header className={styles.charHead}>
					<CharacterAvatar character={character} size={52} />
					<div className={styles.charHeadBody}>
						<div className={styles.charTitleRow}>
							<h3 className="headline">{character.name}</h3>
							<StatusChip
								status={character.status}
								conflict={character.conflict}
							/>
							<LayerChip entry={character} />
							{character.major && <Chip>{t('主要角色')}</Chip>}
							{character.reuse && (
								<Chip>
									{character.reuse === 'reusable' ? t('可复用') : t('一次性')}
								</Chip>
							)}
						</div>
						{(character.firstSeenChapter || character.revealedChapter) && (
							<div className={styles.charMeta}>
								{character.firstSeenChapter && (
									<span>
										{t('首次出场')}{' '}
										{chapterText(character.firstSeenChapter, chapterOrder)}
									</span>
								)}
								{character.revealedChapter && (
									<span>
										{t('揭示章节')}{' '}
										{chapterText(character.revealedChapter, chapterOrder)}
									</span>
								)}
								{beforeFirst && <span>{t('当前章节前尚未出场')}</span>}
							</div>
						)}
					</div>
					<span className={styles.cardActions}>
						{onOpenFolder && (
							<IconButton
								icon={FolderOpen}
								label={t('在文件夹中打开')}
								onClick={() => onOpenFolder(character.id)}
							/>
						)}
						<AskAgentButton onAskAgent={onAskAgent} entryId={character.id} />
					</span>
				</header>

				{character.conflict && (
					<p className={styles.conflictBox}>{character.conflict}</p>
				)}

				{/* 名字/别名类字段冲突：锚定在头部之后、字段列表之前 */}
				<FieldConflicts
					conflict={conflict}
					affectedKeys={['name', 'originalName', 'aliases']}
				/>

				{profileRows.length > 0 && (
					<dl className={styles.fields}>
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
						{onPatch ? (
							<div className={styles.prose}>
								<EditableText
									text={character.appearance.description}
									entryId={character.id}
									field="appearance.description"
									label={t('外貌')}
									onSave={onPatch}
									onReload={onReload}
								/>
							</div>
						) : (
							<ClampedText
								className={styles.detailText}
								text={character.appearance.description}
							/>
						)}
						{character.appearance.anchorFeatures &&
							character.appearance.anchorFeatures.length > 0 && (
								<div className={styles.subGroup}>
									<span className={styles.subLabel}>{t('锚点特征')}</span>
									<ul className={styles.chipList}>
										{character.appearance.anchorFeatures.map((feature) => (
											<li key={feature}>
												<Chip>{feature}</Chip>
											</li>
										))}
									</ul>
								</div>
							)}
						{character.appearance.keyColors && (
							<div className={styles.subGroup}>
								<span className={styles.subLabel}>{t('关键颜色')}</span>
								<dl className={styles.keyColors}>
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
							</div>
						)}
					</section>
				)}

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

				{character.references && character.references.length > 0 && (
					<section className={styles.detailSection}>
						<SectionLabel>{t('参考图')}</SectionLabel>
						<ul className={styles.objectList}>
							{(() => {
								const seen = new Map<string, number>()
								return character.references.map((ref) => {
									const base = `${ref.path}-${ref.description}`
									const count = (seen.get(base) ?? 0) + 1
									seen.set(base, count)
									return (
										<li key={`${base}-${count}`} className={styles.subCard}>
											<strong>{ref.description}</strong>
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
										!['name', 'originalName', 'aliases', 'appearance'].includes(
											key,
										) && !profileRows.some((row) => row.key === key),
								)
							: []
					}
				/>

				<OtherFields
					entry={character as unknown as Record<string, unknown>}
					omit={handledCharacterKeys}
					chapterOrder={chapterOrder}
				/>
			</article>

			<aside className={styles.aside} aria-label={t('情境侧栏')}>
				{thumbs.length > 0 && (
					<div className={styles.asideSection}>
						<span className={styles.asideLabel}>{t('造型与表情')}</span>
						<div className={styles.asideThumbs}>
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
					</div>
				)}

				{relatedCharacters.length > 0 && (
					<div className={styles.asideSection}>
						<span className={styles.asideLabel}>{t('相关角色')}</span>
						{relatedCharacters.map((other) => (
							<div key={other.id} className={styles.asideRelRow}>
								<span
									className={styles.miniAvatar}
									style={
										{
											'--avatar-bg': coverGradientVar(other.id),
										} as CSSProperties
									}
									aria-hidden="true"
								>
									{[...other.name][0] ?? ''}
								</span>
								<span className={styles.asideRelNames}>
									<span className={styles.asideRelLine}>{other.name}</span>
								</span>
							</div>
						))}
					</div>
				)}

				{occurrences && (
					<div className={styles.asideSection}>{occurrences}</div>
				)}
			</aside>
		</div>
	)
}
