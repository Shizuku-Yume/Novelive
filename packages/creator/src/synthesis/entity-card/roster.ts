import type { EntityKind, EntitySeed } from '../cluster.js'
import type { RosterEntry } from './types.js'

const maxCardRoster = 32

/**
 * Scope the relation-target roster per card to the entity itself plus entities
 * co-occurring in its chapters (capped at `maxCardRoster`), keeping prompts
 * small and journal hashes insensitive to unrelated entities in other chapters.
 */
export function scopeCardRoster(
	seed: EntitySeed,
	roster: readonly RosterEntry[],
): { id: string; kind: EntityKind; name: string }[] {
	const seedChapters = new Set(seed.chapters)
	const selfEntry = roster.find(
		(entry) => entry.id === seed.id && entry.kind === seed.kind,
	) ??
		roster.find((entry) => entry.id === seed.id) ?? {
			id: seed.id,
			kind: seed.kind,
			name: seed.name,
		}
	const candidates: {
		entry: RosterEntry
		overlap: number
		index: number
	}[] = []
	for (const [index, entry] of roster.entries()) {
		if (entry.id === selfEntry.id && entry.kind === selfEntry.kind) continue
		if (entry.chapters === undefined) {
			candidates.push({ entry, overlap: 0, index })
			continue
		}
		let overlap = 0
		for (const chapterId of entry.chapters)
			if (seedChapters.has(chapterId)) overlap++
		if (overlap > 0) candidates.push({ entry, overlap, index })
	}
	candidates.sort(
		(a, b) =>
			b.overlap - a.overlap ||
			(a.entry.kind === b.entry.kind
				? 0
				: a.entry.kind === 'character'
					? -1
					: 1) ||
			a.index - b.index,
	)
	return [
		{ id: selfEntry.id, kind: selfEntry.kind, name: selfEntry.name },
		...candidates.slice(0, maxCardRoster - 1).map(({ entry }) => ({
			id: entry.id,
			kind: entry.kind,
			name: entry.name,
		})),
	]
}
