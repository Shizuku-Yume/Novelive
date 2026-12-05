import { ArrowLeftRight, Handshake } from 'lucide-react'
import { type CSSProperties, memo, type ReactNode, useMemo } from 'react'
import { Card, EmptyState } from '../../components'
import { scoped } from '../../i18n'
import type { ConflictRenderProps } from './BibleProjectionView'
import {
	type BibleCharacter,
	type BibleRelation,
	chapterText,
	coverGradientVar,
} from './bibleHelpers'
import { ChangeList, ClampedText } from './ChangeList'
import { ConflictCompare } from './ConflictCompare'
import { type EditableSaveResult, EditableText } from './EditableText'
import { AskAgentButton, LayerChip, StatusChip } from './EntryChips'
import { OtherFields } from './OtherFields'
import styles from './RelationCard.module.css'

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

const handledRelationKeys = [
	'from',
	'to',
	'description',
	'changes',
	'revealedChapter',
] as const

/** 24px 字母章：角色名首字符落在按 id 散列的渐变上，永不渲染裸线框图标 */
function EndpointMonogram({
	characterId,
	name,
}: {
	characterId: string | undefined
	name: string
}) {
	const style = {
		'--avatar-bg': coverGradientVar(characterId ?? name),
	} as CSSProperties
	return (
		<span className={styles.monogram} style={style} aria-hidden="true">
			{name.trim().charAt(0) || '·'}
		</span>
	)
}

function RelationEndpoint({
	characterId,
	name,
}: {
	characterId: string | undefined
	name: string
}) {
	return (
		<span className={styles.endpoint}>
			<EndpointMonogram characterId={characterId} name={name} />
			<span className={styles.endpointName}>{name}</span>
		</span>
	)
}

export const RelationCard = memo(function RelationCard({
	relation,
	characters,
	focused,
	chapterCutoff,
	chapterOrder,
	occurrences,
	onAskAgent,
	onPatch,
	onReload,
	conflict,
}: {
	relation: BibleRelation
	characters: readonly BibleCharacter[]
	focused?: boolean
	chapterCutoff?: number
	chapterOrder?: ReadonlyMap<string, number>
	occurrences?: ReactNode
	onAskAgent?: (entryId: string) => void
	onPatch?: (
		entryId: string,
		changes: Record<string, string>,
	) => Promise<EditableSaveResult>
	onReload?: () => unknown
	conflict?: ConflictRenderProps
}) {
	const fromCharacter = characters.find((item) => item.id === relation.from)
	const toCharacter = characters.find((item) => item.id === relation.to)
	const fromName = fromCharacter?.name ?? t('未命名角色')
	const toName = toCharacter?.name ?? t('未命名角色')
	return (
		<article
			className={styles.card}
			id={`bible-entry-${relation.id}`}
			data-focused={focused || undefined}
		>
			<header className={styles.cardHead}>
				<span className={styles.relationPair}>
					<RelationEndpoint characterId={relation.from} name={fromName} />
					<ArrowLeftRight
						aria-hidden="true"
						size={16}
						strokeWidth={1.8}
						className={styles.pairArrow}
					/>
					<RelationEndpoint characterId={relation.to} name={toName} />
				</span>
				<StatusChip status={relation.status} />
				<LayerChip entry={relation} />
				{relation.revealedChapter && (
					<span className={styles.muted}>
						{t('揭示章节')}{' '}
						{chapterText(relation.revealedChapter, chapterOrder)}
					</span>
				)}
				<span className={styles.cardActions}>
					<AskAgentButton onAskAgent={onAskAgent} entryId={relation.id} />
				</span>
			</header>

			{relation.conflict && (
				<p className={styles.conflictBox}>{relation.conflict}</p>
			)}

			<div>
				<span className={`label-caps-zh ${styles.descriptionLabel}`}>
					{t('关系描述')}
				</span>
				{onPatch ? (
					<div className={styles.description}>
						<EditableText
							text={relation.description}
							entryId={relation.id}
							field="description"
							label={t('关系描述')}
							onSave={onPatch}
							onReload={onReload}
						/>
					</div>
				) : (
					<ClampedText
						className={styles.detailText}
						text={relation.description}
					/>
				)}
			</div>

			<ChangeList
				changes={relation.changes}
				chapterCutoff={chapterCutoff}
				chapterOrder={chapterOrder}
			/>

			<OtherFields
				entry={relation as unknown as Record<string, unknown>}
				omit={handledRelationKeys}
				chapterOrder={chapterOrder}
				characters={characters}
			/>

			<EntryConflicts conflict={conflict} />

			{occurrences}
		</article>
	)
})

/** 关系列表：按「从」角色分组，组头是安静的字母章 + 角色名 */
export const RelationList = memo(function RelationList({
	relations,
	characters,
	focused,
	chapterCutoff,
	chapterOrder,
	renderOccurrences,
	onAskAgent,
	onPatch,
	onReload,
	conflictFor,
}: {
	relations: readonly BibleRelation[]
	characters: readonly BibleCharacter[]
	focused?: string
	chapterCutoff?: number
	chapterOrder?: ReadonlyMap<string, number>
	renderOccurrences?: (entry: BibleRelation) => ReactNode
	onAskAgent?: (entryId: string) => void
	onPatch?: (
		entryId: string,
		changes: Record<string, string>,
	) => Promise<EditableSaveResult>
	onReload?: () => unknown
	conflictFor?: (entryId: string) => ConflictRenderProps | undefined
}) {
	const groups = useMemo(() => {
		const order: string[] = []
		const byFrom = new Map<string, BibleRelation[]>()
		for (const relation of relations) {
			const bucket = byFrom.get(relation.from)
			if (bucket) bucket.push(relation)
			else {
				byFrom.set(relation.from, [relation])
				order.push(relation.from)
			}
		}
		return order.map((from) => ({
			from,
			character: characters.find((item) => item.id === from),
			items: byFrom.get(from) ?? [],
		}))
	}, [relations, characters])

	if (!relations.length)
		return (
			<Card>
				<EmptyState
					icon={Handshake}
					title={t('还没有关系')}
					text={t('综合提取的人物关系会列在这里。')}
				/>
			</Card>
		)
	return (
		<div className={styles.groups}>
			{groups.map((group) => {
				const name = group.character?.name ?? t('未命名角色')
				return (
					<section key={group.from} className={styles.group}>
						<h4 className={styles.groupHead}>
							<EndpointMonogram characterId={group.from} name={name} />
							<span className={styles.groupName}>{name}</span>
							<span className={styles.groupCount}>{group.items.length}</span>
						</h4>
						<div className={styles.groupItems}>
							{group.items.map((relation) => (
								<RelationCard
									key={relation.id}
									relation={relation}
									characters={characters}
									focused={focused === relation.id}
									chapterCutoff={chapterCutoff}
									chapterOrder={chapterOrder}
									occurrences={renderOccurrences?.(relation)}
									onAskAgent={onAskAgent}
									onPatch={onPatch}
									onReload={onReload}
									conflict={conflictFor?.(relation.id)}
								/>
							))}
						</div>
					</section>
				)
			})}
		</div>
	)
})
