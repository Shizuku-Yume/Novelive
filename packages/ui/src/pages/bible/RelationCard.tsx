import { ArrowLeftRight } from 'lucide-react'
import type { ReactNode } from 'react'
import { scoped } from '../../i18n'
import styles from './BiblePage.module.css'
import {
	type BibleCharacter,
	type BibleRelation,
	chapterText,
} from './bibleHelpers'
import { ChangeList, ClampedText } from './ChangeList'
import { EditableText } from './EditableText'
import { AskAgentButton, LayerChip, StatusChip } from './EntryChips'
import { OtherFields } from './OtherFields'

const t = scoped('bible')

const handledRelationKeys = [
	'from',
	'to',
	'description',
	'changes',
	'revealedChapter',
] as const

export function RelationCard({
	relation,
	characters,
	focused,
	chapterCutoff,
	chapterOrder,
	occurrences,
	onAskAgent,
	onPatch,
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
	) => Promise<boolean>
}) {
	const fromName =
		characters.find((item) => item.id === relation.from)?.name ??
		t('未命名角色')
	const toName =
		characters.find((item) => item.id === relation.to)?.name ?? t('未命名角色')
	return (
		<article
			className={styles.card}
			id={`bible-entry-${relation.id}`}
			data-focused={focused || undefined}
		>
			<header className={styles.cardHead}>
				<span className={styles.relationHead}>
					<span className={styles.relationName}>{fromName}</span>
					<ArrowLeftRight
						aria-hidden="true"
						size={16}
						strokeWidth={1.8}
						className={styles.relationIcon}
					/>
					<span className={styles.relationName}>{toName}</span>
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

			{onPatch ? (
				<EditableText
					text={relation.description}
					entryId={relation.id}
					field="description"
					onSave={onPatch}
				/>
			) : (
				<ClampedText
					className={styles.detailText}
					text={relation.description}
				/>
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
			/>

			{occurrences}
		</article>
	)
}
