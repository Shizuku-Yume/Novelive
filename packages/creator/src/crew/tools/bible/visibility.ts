import type {
	Character,
	ForeshadowingEntry,
	Location,
	Relation,
	TimelineEntry,
} from '@novelive/format/model'
import type {
	BibleCollectionName,
	BibleEntryByCollection,
} from '../../../domain/bible'

export function isChapterRevealed(
	chapterId: string | undefined,
	seqMap: ReadonlyMap<string, number>,
	maxSeq: number,
): boolean {
	if (!chapterId) return true
	const seq = seqMap.get(chapterId)
	if (seq === undefined) return true
	return seq <= maxSeq
}

export function filterEntryForSpoiler<C extends BibleCollectionName>(
	collection: C,
	entry: BibleEntryByCollection[C],
	seqMap: ReadonlyMap<string, number>,
	maxSeq: number,
): BibleEntryByCollection[C] | undefined {
	const gateChapter =
		collection === 'timeline'
			? (entry as TimelineEntry).chapterId
			: collection === 'foreshadowing'
				? (entry as ForeshadowingEntry).plantedChapter
				: (entry.revealedChapter ?? entry.firstSeenChapter)

	if (!isChapterRevealed(gateChapter, seqMap, maxSeq)) {
		return undefined
	}

	if (collection === 'character') {
		const charEntry = entry as Character
		return {
			...charEntry,
			...(charEntry.knows
				? {
						knows: charEntry.knows.filter((k) =>
							isChapterRevealed(k.chapterId, seqMap, maxSeq),
						),
					}
				: {}),
			...(charEntry.evidence
				? {
						evidence: charEntry.evidence.filter((e) =>
							isChapterRevealed(e.chapterId, seqMap, maxSeq),
						),
					}
				: {}),
			...(charEntry.changes
				? {
						changes: charEntry.changes.filter((c) =>
							isChapterRevealed(c.chapterId, seqMap, maxSeq),
						),
					}
				: {}),
		} as BibleEntryByCollection[C]
	}

	if (collection === 'location' || collection === 'relation') {
		const withChanges = entry as Location | Relation
		if (withChanges.changes) {
			return {
				...withChanges,
				changes: withChanges.changes.filter((c) =>
					isChapterRevealed(c.chapterId, seqMap, maxSeq),
				),
			} as BibleEntryByCollection[C]
		}
	}

	if (collection === 'foreshadowing') {
		const fEntry = entry as ForeshadowingEntry
		if (
			fEntry.resolvedChapter &&
			!isChapterRevealed(fEntry.resolvedChapter, seqMap, maxSeq)
		) {
			const { resolvedChapter: _hidden, ...rest } = fEntry
			return rest as BibleEntryByCollection[C]
		}
	}

	return entry
}
