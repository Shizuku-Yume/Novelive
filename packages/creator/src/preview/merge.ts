import type { Static } from '@earendil-works/pi-schema'
import { arr, obj, opt, str } from '@earendil-works/pi-schema'
import { paragraphId } from '@novelive/format/model'

/**
 * Model-facing output of one segment preview run. `aliases` and `evidence`
 * extend the stored chapter preview shape (see `@novelive/format`):
 * deterministic merging uses aliases to unify entities across segments,
 * folds evidence back into the stored `paragraphIds` field, and keeps the
 * union of alternate surface forms in the optional `aliases` field so
 * volume-level synthesis can cluster entities across chapters.
 */
const entity = obj(
	{
		name: str(),
		aliases: arr(str()),
		description: opt(str()),
		evidence: arr(paragraphId),
	},
	{ open: true },
)
export const segmentOutputFields = {
	summary: str(),
	characters: arr(entity),
	locations: arr(entity),
	timelineNotes: arr(str()),
	foreshadowingHints: arr(str()),
}
export const segmentOutputSchema = obj(segmentOutputFields)
export type SegmentOutput = Static<typeof segmentOutputSchema>

export type PreviewDetails = {
	summary: string
	characters: {
		name: string
		description?: string
		paragraphIds?: string[]
		aliases?: string[]
	}[]
	locations: {
		name: string
		description?: string
		paragraphIds?: string[]
		aliases?: string[]
	}[]
	timelineNotes: string[]
	foreshadowingHints: string[]
}

function normalized(name: string): string {
	return name.trim().toLowerCase().replace(/\s+/g, ' ')
}

function mergeEntities(
	parts: readonly SegmentOutput[],
	key: 'characters' | 'locations',
): PreviewDetails['characters'] {
	type Merged = {
		name: string
		description?: string
		paragraphIds: string[]
		/** Every surface form seen for this entity except the canonical name. */
		aliases: string[]
	}
	const byName = new Map<string, Merged>()
	const aliasIndex = new Map<string, string>()
	for (const part of parts) {
		for (const entry of part[key]) {
			const forms = [entry.name, ...entry.aliases]
			const names = forms.map(normalized)
			const canonical =
				names
					.map((name) => aliasIndex.get(name))
					.find((found) => found !== undefined) ?? normalized(entry.name)
			let target = byName.get(canonical)
			if (!target) {
				target = {
					name: entry.name,
					...(entry.description ? { description: entry.description } : {}),
					paragraphIds: [],
					aliases: [],
				}
				byName.set(canonical, target)
			} else if (!target.description && entry.description) {
				target.description = entry.description
			}
			for (const name of names) aliasIndex.set(name, canonical)
			// First-seen surface form per normalized spelling, deduped; the
			// canonical name itself is dropped from aliases at emit time.
			for (const [index, form] of forms.entries()) {
				if (!form.trim()) continue
				const taken = target.aliases.some(
					(alias) => normalized(alias) === names[index],
				)
				if (!taken) target.aliases.push(form)
			}
			for (const evidence of entry.evidence)
				if (!target.paragraphIds.includes(evidence))
					target.paragraphIds.push(evidence)
		}
	}
	return [...byName.values()].map(
		({ name, description, paragraphIds, aliases }) => {
			const kept = aliases.filter(
				(alias) => normalized(alias) !== normalized(name),
			)
			return {
				name,
				...(description ? { description } : {}),
				...(paragraphIds.length ? { paragraphIds } : {}),
				...(kept.length ? { aliases: kept } : {}),
			}
		},
	)
}

function uniqueStrings(
	parts: readonly SegmentOutput[],
	key: 'timelineNotes' | 'foreshadowingHints',
): string[] {
	const seen = new Set<string>()
	const out: string[] = []
	for (const part of parts)
		for (const note of part[key]) {
			const id = normalized(note)
			if (seen.has(id)) continue
			seen.add(id)
			out.push(note)
		}
	return out
}

/**
 * Deterministically merge per-segment outputs into one chapter's details:
 * entities unify by normalized name and aliases across segments, notes dedupe
 * by normalized text, summaries concatenate in segment order.
 */
export function mergeSegments(parts: readonly SegmentOutput[]): PreviewDetails {
	return {
		summary: parts.map((part) => part.summary).join('\n\n'),
		characters: mergeEntities(parts, 'characters'),
		locations: mergeEntities(parts, 'locations'),
		timelineNotes: uniqueStrings(parts, 'timelineNotes'),
		foreshadowingHints: uniqueStrings(parts, 'foreshadowingHints'),
	}
}
