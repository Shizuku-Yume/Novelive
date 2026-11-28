import type {
	ChapterPreview,
	Character,
	LedgerNarrative,
	Location,
	Relation,
	StageState,
	WorkSettings,
} from '@novelive/format/model'
import type { Project } from '../project'
import { SourceIndex } from '../source-index'

/**
 * Deterministic context assembly for one chapter — no model calls.
 *
 * A character is "in this chapter" when the preview lists them or any of
 * their names/aliases hits the SourceIndex inside the chapter text. Only
 * those characters' voice and visual cards are packed; everything else is
 * fetched on demand through `lookup_bible` tools.
 */
export interface VoiceCard {
	characterId: string
	name: string
	/** Source-language spelling when it differs from the target-language name. */
	originalName?: string
	speech?: string
	samples: { paragraphId: string; quote: string }[]
	notes?: string
}
export interface VisualCard {
	characterId: string
	name: string
	appearance?: NonNullable<Character['appearance']>
}

export interface ContextPack {
	chapterId: string
	characters: {
		voice: VoiceCard[]
		visual: VisualCard[]
	}
	relations: Relation[]
	terms: { original: string; written: string; note?: string }[]
	locations: Location[]
	previousLedger?: {
		chapterId: string
		stage: StageState
		narrative: LedgerNarrative
	}
	rules: {
		requirements: string
		work: string[]
		chapter: string[]
	}
}

export interface ContextPackInput {
	volumeId: string
	workId: string
	chapterId: string
	chapter: {
		paragraphIds: readonly string[]
		paragraphs: readonly string[]
	}
	preview?: ChapterPreview
	bible: {
		character: readonly Character[]
		relation: readonly Relation[]
		location: readonly Location[]
		glossary: readonly {
			id: string
			original: string
			written: string
			note?: string
		}[]
	}
	settings: WorkSettings
	ledger?: {
		chapterId: string
		stage: StageState
		narrative: LedgerNarrative
	}
}

function characterNames(character: Character): string[] {
	return [
		character.name,
		...(character.originalName ? [character.originalName] : []),
		...character.aliases,
	].filter(Boolean)
}

function appearsInChapter(
	index: SourceIndex,
	workId: string,
	chapterId: string,
	names: readonly string[],
): boolean {
	for (const name of names) {
		if (!name) continue
		if (
			index.search(workId, name, { chapterIds: [chapterId], limit: 1 }).hits
				.length
		)
			return true
	}
	return false
}

/**
 * Names the preview associates with this chapter, normalized the same way
 * both sides are written: preview entries are free text like `白白（三白）`,
 * so compare on the head token before any parenthetical.
 */
function previewNames(preview: ChapterPreview | undefined): Set<string> {
	const names = new Set<string>()
	for (const entry of preview?.characters ?? []) {
		const head = entry.name.split(/[（(]/)[0].trim()
		if (entry.name.trim()) names.add(entry.name.trim())
		if (head) names.add(head)
	}
	return names
}

export function buildContextPack(
	project: Project,
	input: ContextPackInput,
): ContextPack {
	const index = new SourceIndex(project.database)
	const listed = previewNames(input.preview)
	const cast = input.bible.character.filter((character) => {
		const names = characterNames(character)
		return (
			names.some((name) => listed.has(name)) ||
			appearsInChapter(index, input.workId, input.chapterId, names)
		)
	})
	const castIds = new Set(cast.map((character) => character.id))
	const terms = input.bible.glossary.filter((entry) =>
		input.chapter.paragraphs.some(
			(paragraph) =>
				paragraph.includes(entry.original) || paragraph.includes(entry.written),
		),
	)
	const locations = input.bible.location.filter((location) => {
		const names = [
			location.name,
			...(location.originalName ? [location.originalName] : []),
		].filter(Boolean)
		if (
			(input.preview?.locations ?? []).some((entry) =>
				names.includes(entry.name),
			)
		)
			return true
		return input.chapter.paragraphs.some((paragraph) =>
			names.some((name) => paragraph.includes(name)),
		)
	})
	return {
		chapterId: input.chapterId,
		characters: {
			voice: cast.map((character) => ({
				characterId: character.id,
				name: character.name,
				...(character.originalName && character.originalName !== character.name
					? { originalName: character.originalName }
					: {}),
				...(character.speech ? { speech: character.speech } : {}),
				samples: character.voice?.samples ?? [],
				...(character.voice?.notes ? { notes: character.voice.notes } : {}),
			})),
			visual: cast
				.filter((character) => character.appearance)
				.map((character) => ({
					characterId: character.id,
					name: character.name,
					appearance: character.appearance as NonNullable<
						Character['appearance']
					>,
				})),
		},
		relations: input.bible.relation.filter(
			(relation) => castIds.has(relation.from) && castIds.has(relation.to),
		),
		terms: terms.map(({ original, written, note }) => ({
			original,
			written,
			...(note ? { note } : {}),
		})),
		locations,
		...(input.ledger
			? {
					previousLedger: {
						chapterId: input.ledger.chapterId,
						stage: input.ledger.stage,
						narrative: input.ledger.narrative,
					},
				}
			: {}),
		rules: {
			requirements: input.settings.requirements,
			work: [...input.settings.rules],
			chapter: [...(input.settings.chapterRules[input.chapterId] ?? [])],
		},
	}
}
