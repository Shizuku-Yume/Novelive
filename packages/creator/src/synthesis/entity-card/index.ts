/**
 * Synthesis step 3 (spec §4.2): per-entity card authoring.
 *
 * Every entity cluster (steps 1–2 produce `EntitySeed`s) gets one concurrent
 * `runAgent` loop with read-only investigation tools — `search_source`,
 * `read_source` (both backed by the project SourceIndex) and `read_preview`
 * over the volume's stored chapter previews. The model investigates the
 * source text and submits the card through the finish tool: description,
 * aliases, evidence, relations, and for characters the `voice` and `visual`
 * cards the writers and artists are locked to.
 *
 * Verification is deterministic and per-item: evidence paragraphs must
 * exist in the volume's chapters, voice quotes must be verbatim substrings
 * of the cited paragraph after normalization (NFKC, whitespace and quote
 * folding, with a bounded edit-distance fuzzy fallback), relation targets
 * must resolve against the entity roster. Rejected items go back to the
 * model with reasons; accepted items accumulate across submissions.
 *
 * The agent input embeds everything a run can observe — the entity seed,
 * the roster, and the volume's indexed paragraphs. Tool answers are pure
 * functions of that corpus and verify never touches runtime state, so the
 * journal input hash stays honest and rerun invalidation is per-entity:
 * when the bible or the source changes, only the entities whose input
 * changed re-author (spec §4.2 step 6).
 *
 * Failures are surfaced, never hidden: escalated, policy-blocked and errored
 * entities are reported in `failures` with their reason; partial cards are
 * returned with their `unresolved` list so the caller decides whether to
 * accept or mark them for attention.
 */

export type { PreviewSnapshot } from '../entity-card-tools.js'
export { cardPatch } from './card-patch.js'
export type { EntityCardSubmission } from './card-schema.js'
export {
	cappedEditDistance,
	normalizeVerbatim,
	quoteMatchesParagraph,
} from './quote-match.js'
export { type EntityCardDeps, buildEntityCards } from './build.js'
export type {
	ChapterParagraphIds,
	EntityCardEntry,
	EntityCardFailure,
	EntityCardInput,
	EntityCardResult,
	ExistingEntity,
	RosterEntry,
} from './types.js'
