/**
 * Bible recall comparison for `pnpm eval compare`.
 *
 * Reuses the matching logic of tests/acceptance/bible-patch-score.ts
 * (scoreBiblePatches) rather than copying it. The recall question for eval
 * is restricted to entries that appear in the sampled chapters: how much of
 * the reference bible (baseline run or consensus) that belongs to the
 * produced chapters does the other side's bible recover?
 *
 * Chapter attribution follows the bible schema: timeline entries belong to
 * `entry.chapterId`, foreshadowing entries to `plantedChapter`, everything
 * else (characters, locations, relations, glossary) to `firstSeenChapter`,
 * falling back to the patch-level `observedChapter` when the entry carries
 * none. Entries with no chapter attribution at all are always kept: they
 * cannot be excluded on chapter grounds.
 */

import type {
	BiblePatch,
	Character,
	ForeshadowingEntry,
	GlossaryPatch,
	Location,
	Relation,
	Style,
	TimelineEntry,
} from '@novelive/format/model'
import { scoreBiblePatches } from '../../../tests/acceptance/bible-patch-score'

export type Patch = { biblePatch: BiblePatch; glossaryPatch: GlossaryPatch }

type CharacterNames = readonly Pick<
	Character,
	'id' | 'name' | 'originalName' | 'aliases'
>[]

/** Chapter a bible patch entry is attributed to, or null when unattributed. */
export function entryChapter(item: BiblePatch[number]): string | null {
	switch (item.kind) {
		case 'timeline':
			return item.entry.chapterId ?? null
		case 'foreshadowing':
			return item.entry.plantedChapter ?? null
		default:
			return item.entry.firstSeenChapter ?? item.observedChapter ?? null
	}
}

/**
 * Restricts a patch to entries attributed to one of `chapterIds`, keeping
 * unattributed entries (they cannot be ruled out). Character entries with
 * `update`/`delete`/`none` ops are always kept: they refer to pre-existing
 * characters and carry no first-appearance meaning.
 */
export function filterPatchToChapters(
	patch: Patch,
	chapterIds: ReadonlySet<string>,
): Patch {
	const keep = (chapter: string | null) =>
		chapter === null || chapterIds.has(chapter)
	return {
		biblePatch: patch.biblePatch.filter((item) => {
			if (item.kind === 'character' && item.op !== 'add') return true
			return keep(entryChapter(item))
		}),
		glossaryPatch: patch.glossaryPatch.filter((entry) =>
			keep(entry.firstSeenChapter ?? null),
		),
	}
}

export type BibleRecallScore = {
	/** Reference entries (restricted to sampled chapters). */
	reference: number
	/** Candidate entries (restricted to sampled chapters). */
	candidate: number
	/** Entries matched one-to-one between the two. */
	shared: number
	referenceOnly: number
	candidateOnly: number
	/** F1 over the restricted sets. */
	f1: number
	/** shared / reference — the recall numerator of the comparison. */
	recall: number | null
}

/**
 * Scores a candidate patch against a reference patch, both restricted to
 * entries appearing in `chapterIds`. `reference` is the older/authority
 * patch (baseline bible or consensus), `candidate` the one under evaluation.
 */
export function scoreBibleRecall(
	reference: Patch,
	candidate: Patch,
	chapterIds: ReadonlySet<string>,
	existing: CharacterNames = [],
): BibleRecallScore {
	const left = filterPatchToChapters(reference, chapterIds)
	const right = filterPatchToChapters(candidate, chapterIds)
	const score = scoreBiblePatches(left, right, existing)
	return {
		reference: score.whole,
		candidate: score.chunked,
		shared: score.shared,
		referenceOnly: score.wholeOnly,
		candidateOnly: score.chunkedOnly,
		f1: score.f1,
		recall: score.whole ? score.shared / score.whole : null,
	}
}

/**
 * Publication-bible content of one scope or one run, as parsed from the
 * artifact copies (the `{formatVersion, entries}` file shapes of
 * `@novelive/format/model`). All fields optional: compare tolerates
 * artifacts missing a kind entirely.
 */
export type BibleContent = {
	characters?: readonly Character[]
	locations?: readonly Location[]
	relations?: readonly Relation[]
	timeline?: readonly TimelineEntry[]
	foreshadowing?: readonly ForeshadowingEntry[]
	styles?: readonly Style[]
	glossary?: GlossaryPatch
}

/**
 * Converts publication-bible content into the patch shape the scoring logic
 * consumes: every present entry is an `add` of its kind. This is the bridge
 * between the run artifacts (per-kind bible files) and the patch-based
 * scoring machinery.
 */
export function bibleContentToPatch(content: BibleContent): Patch {
	const biblePatch: BiblePatch = []
	for (const entry of content.characters ?? [])
		biblePatch.push({ kind: 'character', op: 'add', entry })
	for (const entry of content.locations ?? [])
		biblePatch.push({ kind: 'location', op: 'add', entry })
	for (const entry of content.relations ?? [])
		biblePatch.push({ kind: 'relation', op: 'add', entry })
	for (const entry of content.timeline ?? [])
		biblePatch.push({ kind: 'timeline', op: 'add', entry })
	for (const entry of content.foreshadowing ?? [])
		biblePatch.push({ kind: 'foreshadowing', op: 'add', entry })
	for (const entry of content.styles ?? [])
		biblePatch.push({ kind: 'style', op: 'add', entry })
	return { biblePatch, glossaryPatch: content.glossary ?? [] }
}
