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
	coverInkVar,
	entryLayer,
} from './bibleHelpers'
import { ChangeList } from './ChangeList'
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
	'firstSeenChapter',
	'revealedChapter',
	'evidence',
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
		'--avatar-ink': coverInkVar(characterId ?? name),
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

/** Cabeçalho da linha de relação: chips + capítulos; só renderiza quando há algo a mostrar */
function RelationRowHead({
	relation,
	chapterOrder,
	occurrences,
}: {
	relation: BibleRelation
	chapterOrder?: ReadonlyMap<string, number>
	occurrences?: ReactNode
}) {
	const showStatus =
		Boolean(relation.conflict) || relation.status === 'confirmed'
	const showLayer = entryLayer(relation) !== undefined
	const revealed = relation.revealedChapter
		? chapterText(relation.revealedChapter, chapterOrder)
		: ''
	if (!showStatus && !showLayer && !revealed && !occurrences) return null
	return (
		<div className={styles.rowHead}>
			{showStatus && (
				<StatusChip status={relation.status} conflict={relation.conflict} />
			)}
			<LayerChip entry={relation} />
			{revealed && (
				<span className={styles.muted}>
					{t('揭示章节')} {revealed}
				</span>
			)}
			{occurrences}
		</div>
	)
}

/** Uma relação dentro do cartão do par: tag do tipo + chips + descrição/editável */
const RelationRow = memo(function RelationRow({
	relation,
	characters,
	focused,
	chapterCutoff,
	chapterOrder,
	occurrences,
	workId,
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
	workId?: string
	onAskAgent?: (entryId: string) => void
	onPatch?: (
		entryId: string,
		changes: Record<string, string>,
	) => Promise<EditableSaveResult>
	onReload?: () => unknown
	conflict?: ConflictRenderProps
}) {
	const firstSeen = relation.firstSeenChapter
		? chapterText(relation.firstSeenChapter, chapterOrder)
		: ''
	return (
		<div
			className={`hover-row ${styles.relationRow}`}
			id={`bible-entry-${relation.id}`}
			data-focused={focused || undefined}
		>
			<div className={styles.rowTag}>
				{firstSeen ? <span className={styles.muted}>{firstSeen}</span> : null}
			</div>
			<div className={styles.rowBody}>
				<RelationRowHead
					relation={relation}
					chapterOrder={chapterOrder}
					occurrences={occurrences}
				/>
				{relation.conflict && (
					<p className={styles.conflictBox}>{relation.conflict}</p>
				)}
				{onPatch ? (
					<EditableText
						text={relation.description}
						entryId={relation.id}
						field="description"
						label={t('关系描述')}
						onSave={onPatch}
						onReload={onReload}
					/>
				) : (
					<p className={styles.description}>{relation.description}</p>
				)}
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
					workId={workId}
				/>
				<EntryConflicts conflict={conflict} />
			</div>
			{onAskAgent && (
				<span className={`row-actions ${styles.rowActions}`}>
					<AskAgentButton onAskAgent={onAskAgent} entryId={relation.id} />
				</span>
			)}
		</div>
	)
})

type RelationGroup = {
	pairKey: string
	/** 两个端点的角色 id（未排序原序，渲染顺序以第一对为准） */
	charIds: readonly [string, string]
	items: BibleRelation[]
}

/** 关系列表：按 counterpart 对分组——A ⇄ B 无向配对，组头双方字母章 + 计数 */
export const RelationList = memo(function RelationList({
	relations,
	characters,
	focused,
	chapterCutoff,
	chapterOrder,
	renderOccurrences,
	workId,
	onAskAgent,
	onPatch,
	onReload,
	conflictFor,
}: {
	relations: readonly BibleRelation[]
	characters: readonly BibleCharacter[]
	/** 条目 id，或 `char:<characterId>` 定位参与该角色的配对组 */
	focused?: string
	chapterCutoff?: number
	chapterOrder?: ReadonlyMap<string, number>
	renderOccurrences?: (entry: BibleRelation) => ReactNode
	workId?: string
	onAskAgent?: (entryId: string) => void
	onPatch?: (
		entryId: string,
		changes: Record<string, string>,
	) => Promise<EditableSaveResult>
	onReload?: () => unknown
	conflictFor?: (entryId: string) => ConflictRenderProps | undefined
}) {
	const groups = useMemo<RelationGroup[]>(() => {
		const order: string[] = []
		const byPair = new Map<string, BibleRelation[]>()
		for (const relation of relations) {
			const pairKey = [relation.from, relation.to].sort().join('⇄')
			const bucket = byPair.get(pairKey)
			if (bucket) bucket.push(relation)
			else {
				byPair.set(pairKey, [relation])
				order.push(pairKey)
			}
		}
		return order.map((pairKey) => {
			const [a, b] = pairKey.split('⇄') as [string, string]
			return { pairKey, charIds: [a, b], items: byPair.get(pairKey) ?? [] }
		})
	}, [relations])

	// `char:<id>` 聚焦：落在第一个包含该角色的配对组上
	const focusedCharId = focused?.startsWith('char:')
		? focused.slice('char:'.length)
		: undefined
	const focusedGroupKey = focusedCharId
		? groups.find((group) => group.charIds.includes(focusedCharId))?.pairKey
		: undefined

	const nameById = useMemo(
		() => new Map(characters.map((item) => [item.id, item.name])),
		[characters],
	)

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
				const [fromId, toId] = group.charIds
				const groupFocused = group.pairKey === focusedGroupKey
				return (
					<section
						key={group.pairKey}
						className={styles.group}
						id={
							groupFocused && focusedCharId
								? `bible-entry-char-${focusedCharId}`
								: undefined
						}
						data-focused={groupFocused || undefined}
					>
						<h4 className={styles.groupHead}>
							<RelationEndpoint
								characterId={fromId}
								name={nameById.get(fromId) ?? t('未命名角色')}
							/>
							<ArrowLeftRight
								aria-hidden="true"
								size={16}
								strokeWidth={1.8}
								className={styles.pairArrow}
							/>
							<RelationEndpoint
								characterId={toId}
								name={nameById.get(toId) ?? t('未命名角色')}
							/>
							<span className={styles.groupCount}>
								{t('{{count}} 条', { count: group.items.length })}
							</span>
						</h4>
						<div className={styles.groupItems}>
							{group.items.map((relation) => (
								<RelationRow
									key={relation.id}
									relation={relation}
									characters={characters}
									focused={focused === relation.id}
									chapterCutoff={chapterCutoff}
									chapterOrder={chapterOrder}
									occurrences={renderOccurrences?.(relation)}
									workId={workId}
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
