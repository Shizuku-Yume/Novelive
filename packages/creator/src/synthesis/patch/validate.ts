import { isDeepStrictEqual } from 'node:util'
import type {
	BiblePatch,
	Character,
	GlossaryPatch,
	Location,
	Relation,
} from '@novelive/format/model'
import type { Entry } from './merge'
import type { Bible } from './read'

/**
 * Patch reference validation: every chapter, character and entry reference a
 * patch makes must resolve against the target bible and the volume/series
 * chapter sets. Throws with a stable, machine-filterable message — the
 * partial-synthesis filter downstream parses exactly these messages.
 */

export class PatchValidationError extends Error {}

export function validatePatch(
	bible: Bible,
	patch: BiblePatch,
	glossary: GlossaryPatch,
	chapters: ReadonlySet<string>,
	seriesChapters: ReadonlySet<string>,
	incremental: boolean,
) {
	const ids = Object.fromEntries(
		Object.entries(bible).map(([kind, entries]) => [
			kind,
			new Set((entries as Entry[]).map(({ id }) => id)),
		]),
	) as Record<keyof Bible, Set<string>>
	for (const item of patch)
		if (item.op === 'add') ids[item.kind].add(item.entry.id)
	const requireChapter = (id?: string, keep = false) => {
		if (id !== undefined && !(keep ? seriesChapters : chapters).has(id))
			throw new PatchValidationError(`Unknown chapter reference: ${id}`)
	}
	const requireCharacter = (id: string) => {
		if (!ids.character.has(id))
			throw new PatchValidationError(`Unknown character reference: ${id}`)
	}
	for (const item of patch) {
		const { kind, op, entry } = item
		if (!ids[kind].has(entry.id))
			throw new PatchValidationError(`Unknown ${kind} reference: ${entry.id}`)
		if (op === 'delete' && incremental)
			throw new PatchValidationError(
				'Incremental synthesis cannot delete entries',
			)
		const current =
			op === 'add' ? undefined : bible[kind].find(({ id }) => id === entry.id)
		requireChapter(
			entry.firstSeenChapter,
			entry.firstSeenChapter === current?.firstSeenChapter,
		)
		requireChapter(
			entry.revealedChapter,
			entry.revealedChapter === current?.revealedChapter,
		)
		if (op === 'delete' || op === 'none') continue
		switch (kind) {
			case 'character':
				{
					const character =
						op === 'add'
							? undefined
							: bible.character.find(({ id }) => id === entry.id)
					for (const address of item.entry.addresses ?? [])
						requireCharacter(address.speakerId)
					for (const fact of item.entry.knows ?? [])
						requireChapter(
							fact.chapterId,
							character?.knows?.some((prior) => isDeepStrictEqual(prior, fact)),
						)
					for (const costume of item.entry.costumes ?? [])
						requireChapter(
							costume.fromChapter,
							character?.costumes?.some(
								(prior) =>
									prior.id === costume.id &&
									prior.fromChapter === costume.fromChapter,
							),
						)
				}
				break
			case 'relation':
				requireCharacter(item.entry.from)
				requireCharacter(item.entry.to)
				break
			case 'timeline':
				requireChapter(
					item.entry.chapterId,
					op !== 'add' &&
						bible.timeline.some(
							(prior) =>
								prior.id === entry.id &&
								prior.chapterId === item.entry.chapterId &&
								prior.event === item.entry.event &&
								prior.storyTime === item.entry.storyTime,
						),
				)
				break
			case 'foreshadowing':
				{
					const hint =
						op === 'add'
							? undefined
							: bible.foreshadowing.find(({ id }) => id === entry.id)
					requireChapter(
						item.entry.plantedChapter,
						item.entry.plantedChapter === hint?.plantedChapter,
					)
					requireChapter(
						item.entry.resolvedChapter,
						item.entry.resolvedChapter === hint?.resolvedChapter,
					)
				}
				break
		}
		if (kind === 'character' || kind === 'relation' || kind === 'location')
			for (const change of item.entry.changes ?? [])
				requireChapter(
					change.chapterId,
					'changes' in (current ?? {}) &&
						(current as Character | Relation | Location).changes?.some(
							(prior) => isDeepStrictEqual(prior, change),
						),
				)
	}
	for (const term of glossary) {
		const current = bible.glossary.find(({ id }) => id === term.id)
		requireChapter(
			term.firstSeenChapter,
			term.firstSeenChapter === current?.firstSeenChapter,
		)
		requireChapter(
			term.revealedChapter,
			term.revealedChapter === current?.revealedChapter,
		)
	}
}
