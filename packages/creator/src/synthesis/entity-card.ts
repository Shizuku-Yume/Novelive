import { createHash } from 'node:crypto'
import { arr, obj, opt, type Static, str } from '@earendil-works/pi-schema'
import {
	type BiblePatch,
	entityId,
	type ParagraphRef,
	paragraphId,
} from '@novelive/format/model'
import {
	type AgentContext,
	AgentRunError,
	type AgentSpec,
	loadPrompt,
	pool,
	type RunResult,
	runAgent,
} from '../agent/index.js'
import type { SourceIndex } from '../source-index/index.js'
import { SpendBudgetError } from '../usage/spend'
import { type EntityKind, type EntitySeed, entitySlug } from './cluster.js'
import {
	type EntityCardToolInput,
	entityCardTools,
	excerpt,
	type PreviewSnapshot,
} from './entity-card-tools.js'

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

export type { PreviewSnapshot } from './entity-card-tools.js'

/** One entity referenceable as a relation target. */
export type RosterEntry = {
	id: string
	kind: EntityKind
	name: string
	/** Volume chapters where this entity appears (used to scope per-card rosters). */
	chapters?: readonly string[]
}

/** An entity already in the bible: update-op cards and fact preservation. */
export type ExistingEntity = {
	id: string
	kind: EntityKind
	name: string
	aliases?: string[]
	description?: string
	major?: boolean
	status?: 'candidate' | 'confirmed'
	firstSeenChapter?: string
}

/** Paragraph ids per volume chapter, in document order. */
export type ChapterParagraphIds = {
	chapterId: string
	paragraphIds: readonly string[]
}

export interface EntityCardInput {
	language: string
	workId: string
	volumeId: string
	/** The volume's chapters in reading order. */
	chapterIds: readonly string[]
	/** Paragraph ids per chapter (from chapter.json), in document order. */
	paragraphIds: readonly ChapterParagraphIds[]
	/** Entity seeds from steps 1–2 (`clusterSeed` output). */
	entities: readonly EntitySeed[]
	/** Stored chapter previews of the volume. */
	previews: readonly PreviewSnapshot[]
	/**
	 * Every referenceable entity id: this volume's seeds plus existing bible
	 * entries. Relation targets are verified against this roster.
	 */
	roster: readonly RosterEntry[]
	/**
	 * Entities already in the bible: their cards are written as `update` ops
	 * and their current descriptions are shown to the model so confirmed
	 * facts are preserved.
	 */
	existingEntities?: readonly ExistingEntity[]
}

export type EntityCardFailure = {
	entityId: string
	kind: EntityKind
	status: 'escalated' | 'policy_blocked' | 'error'
	reason: string
	runId?: string
}

export type EntityCardEntry = {
	entityId: string
	kind: EntityKind
	/**
	 * One patch item for the entity entry itself (`add` for new ids,
	 * `update` for existing bible ids) plus one item per authored relation
	 * whose target resolves to a roster id. Relation ids are deterministic
	 * (`rel-<entityId>-<n>`); volume synthesis assembly deduplicates
	 * duplicate and reciprocal ties across cards.
	 */
	patch: BiblePatch
	runId: string
	partial: boolean
	unresolved: { pointer: string; reason: string }[]
}

export type EntityCardResult = {
	entries: EntityCardEntry[]
	failures: EntityCardFailure[]
}

// ---------------------------------------------------------------------------
// Quote verification
// ---------------------------------------------------------------------------

/**
 * Normalize text for quote verification: NFKC, collapse whitespace, unify
 * quote marks — the contract of spec §4.2 step 3. Typography stops
 * mattering; wording does not.
 */
export function normalizeVerbatim(text: string): string {
	return text
		.normalize('NFKC')
		.replace(/[「」『』“”‘’„‚«»‹›`´]/gu, '"')
		.replace(/\s+/g, ' ')
		.trim()
}

/**
 * Bounded edit distance over code points: the exact Levenshtein distance
 * when it does not exceed `cap`, any value above `cap` otherwise. Rows are
 * abandoned as soon as every cell crosses the cap.
 */
export function cappedEditDistance(
	a: readonly string[],
	b: readonly string[],
	cap: number,
): number {
	if (Math.abs(a.length - b.length) > cap) return cap + 1
	let previous: number[] = Array.from({ length: b.length + 1 }, (_, i) => i)
	let current: number[] = new Array<number>(b.length + 1).fill(0)
	for (const [i, ca] of a.entries()) {
		current[0] = i + 1
		let rowMinimum = current[0]
		for (const [j, cb] of b.entries()) {
			current[j + 1] = Math.min(
				previous[j + 1] + 1,
				current[j] + 1,
				previous[j] + (ca === cb ? 0 : 1),
			)
			if (current[j + 1] < rowMinimum) rowMinimum = current[j + 1]
		}
		if (rowMinimum > cap) return cap + 1
		const swap = previous
		previous = current
		current = swap
	}
	return previous[b.length]
}

/**
 * Verification window count per voice sample: sliding a long paragraph
 * against a short quote costs len(text) × len(quote) per window otherwise.
 * Beyond this many windows the quote is simply reported as not found —
 * real quotes occupy one contiguous region and paragraphs in fiction are
 * short enough that the cap is never hit in practice.
 */
const quoteWindowCap = 512

/**
 * Decide whether `quote` is a verbatim substring of `paragraph` after
 * normalization. Exact normalized substring first; otherwise a fuzzy pass:
 * every paragraph window of the quote's length (±tolerance) is compared
 * with bounded edit distance, and a match is accepted when at most ~15%
 * of the quote (never fewer than 2 characters) differs. Genuine fabrication
 * differs far more; typography variants that survive normalization differ
 * less. Quotes shorter than 8 normalized characters must match exactly.
 */
export function quoteMatchesParagraph(
	quote: string,
	paragraph: string,
): boolean {
	const normalizedQuote = normalizeVerbatim(quote)
	const normalizedParagraph = normalizeVerbatim(paragraph)
	if (!normalizedQuote) return false
	if (normalizedParagraph.includes(normalizedQuote)) return true
	const q = [...normalizedQuote]
	const p = [...normalizedParagraph]
	if (q.length < 8 || q.length > p.length) return false
	const tolerance = Math.max(2, Math.floor(q.length * 0.15))
	let windows = 0
	for (
		let width = q.length - tolerance;
		width <= q.length + tolerance;
		width++
	) {
		if (width < 1 || width > p.length) continue
		for (let start = 0; start + width <= p.length; start++) {
			if (++windows > quoteWindowCap) return false
			const candidate = p.slice(start, start + width)
			if (cappedEditDistance(q, candidate, tolerance) <= tolerance) return true
		}
	}
	return false
}

// ---------------------------------------------------------------------------
// Output schema: one card submission (finish tool parameters)
// ---------------------------------------------------------------------------

/** Ids are asset names: lowercase latin, hyphenated (bible schema). */
const costumeId = entityId

const costumeSubmission = obj(
	{
		id: costumeId,
		description: str({ minLength: 1 }),
		fromChapter: opt(entityId),
	},
	{ open: true },
)
const evidenceRef = obj({ chapterId: entityId, paragraphId }, { open: true })
const relationSubmission = obj(
	{
		targetId: opt(entityId),
		targetName: str({ minLength: 1 }),
		description: str({ minLength: 1 }),
		evidence: arr(evidenceRef),
	},
	{ open: true },
)
const voiceSampleSubmission = obj(
	{ chapterId: entityId, paragraphId, quote: str({ minLength: 1 }) },
	{ open: true },
)
const cardOutputSchema = obj(
	{
		aliases: arr(str()),
		description: str({ minLength: 1 }),
		personality: opt(str()),
		evidence: arr(evidenceRef),
		relations: arr(relationSubmission),
		voice: opt(
			obj(
				{
					samples: arr(voiceSampleSubmission),
					notes: opt(str()),
				},
				{ open: true },
			),
		),
		visual: opt(
			obj(
				{
					anchors: arr(str(), { maxItems: 3 }),
					colors: opt(
						obj(
							{ hair: opt(str()), eyes: opt(str()), outfit: opt(str()) },
							{ open: true },
						),
					),
					costumes: opt(arr(costumeSubmission)),
				},
				{ open: true },
			),
		),
	},
	{ open: true },
)
export type EntityCardSubmission = Static<typeof cardOutputSchema>

// ---------------------------------------------------------------------------
// Agent input (JSON-serializable; hashed into the journal)
// ---------------------------------------------------------------------------

type CardAgentInput = {
	language: string
	volumeId: string
	entity: {
		id: string
		kind: EntityKind
		name: string
		aliases: readonly string[]
		descriptions: readonly { chapterId: string; text: string }[]
		evidence: readonly { chapterId: string; paragraphId: string }[]
		chapters: readonly string[]
	}
	existing?: {
		name: string
		aliases: readonly string[]
		description?: string
	}
	roster: readonly { id: string; kind: EntityKind; name: string }[]
	/** Volume chapters in reading order. */
	chapterIds: readonly string[]
	/** First evidence excerpts, to start the investigation. */
	seedExcerpts: readonly {
		chapterId: string
		paragraphId: string
		text: string
	}[]
	/**
	 * Every indexed paragraph of the volume, in document order. Embedding
	 * the corpus keeps verify pure (no runtime lookups) and makes the input
	 * hash honest about everything the run can observe through the tools.
	 */
	chapterParagraphs: readonly {
		chapterId: string
		paragraphs: readonly { id: string; text: string }[]
	}[]
}

const cardPrompt = loadPrompt('synthesis.entity-card')

function renderCardContext(input: CardAgentInput, includeExcerpts: boolean) {
	const seed = input.entity
	const lines = [
		`Entity: ${seed.name} (${seed.kind}, id ${seed.id})`,
		`Known surface forms: ${[seed.name, ...seed.aliases].join(' / ')}`,
		`Appears in chapters: ${seed.chapters.join(', ') || '(unknown)'}`,
	]
	if (input.existing)
		lines.push(
			`This entity already has a bible entry. Preserve its confirmed facts; your card refines and extends them. Current description: ${input.existing.description ?? '(none)'}`,
		)
	if (seed.descriptions.length)
		lines.push(
			`Chapter readers described it as:\n${seed.descriptions.map((entry) => `- (${entry.chapterId}) ${entry.text}`).join('\n')}`,
		)
	if (input.seedExcerpts.length)
		lines.push(
			includeExcerpts
				? `Key source passages (verbatim excerpts — cite their [chapterId paragraphId] and quote verbatim directly when they suffice):\n${input.seedExcerpts.map((entry) => `[${entry.chapterId} ${entry.paragraphId}] ${entry.text}`).join('\n')}`
				: `Key source passage locations (use read_source for the text):\n${input.seedExcerpts.map((entry) => `[${entry.chapterId} ${entry.paragraphId}]`).join('\n')}`,
		)
	lines.push(
		`Roster of entities you may reference in relations (use the exact id):`,
		input.roster.length
			? input.roster
					.map((entry) => `- ${entry.id} (${entry.kind}): ${entry.name}`)
					.join('\n')
			: '(no other entities)',
	)
	return [{ type: 'text' as const, text: lines.join('\n\n') }]
}

function cardSpec(): Omit<
	AgentSpec<CardAgentInput, EntityCardSubmission>,
	'scope' | 'tools'
> {
	return {
		prompt: cardPrompt.ref,
		role: 'main',
		cache: 'long',
		finishTool: {
			name: 'submit_entity_card',
			description:
				'Submit the entity reference card (or part of it). Accepted items accumulate across submissions; rejected items come back with reasons and may be resubmitted corrected.',
		},
		system: (input) => [
			{ title: 'role', body: cardPrompt.render({ language: input.language }) },
		],
		context: (input) => renderCardContext(input, true),
		fallbackContext: (input) => renderCardContext(input, false),
		task: (input) =>
			`Investigate the source text for ${input.entity.name} with the tools, then submit the reference card through the submit_entity_card tool.`,
		output: cardOutputSchema,
		verify: (output, input) => verifyCard(output, input),
		budget: { turns: 8, softAt: 5 },
		onExhausted: 'finalize',
	}
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

type VerifyContext = {
	chapterSet: ReadonlySet<string>
	rosterIds: ReadonlyMap<string, RosterEntry>
	paragraphText: (chapterId: string, paragraphId: string) => string | undefined
}

function verifyEvidence(
	evidence: readonly { chapterId: string; paragraphId: string }[],
	pointer: string,
	rejected: { item: unknown; pointer: string; reason: string }[],
	context: VerifyContext,
): { chapterId: string; paragraphId: string }[] {
	const accepted: { chapterId: string; paragraphId: string }[] = []
	const seen = new Set<string>()
	for (const [index, ref] of evidence.entries()) {
		const key = `${ref.chapterId} ${ref.paragraphId}`
		const problem = !context.chapterSet.has(ref.chapterId)
			? `chapter "${ref.chapterId}" is not part of this volume`
			: context.paragraphText(ref.chapterId, ref.paragraphId) === undefined
				? `paragraph ${ref.paragraphId} does not exist in chapter ${ref.chapterId}`
				: undefined
		if (problem) {
			rejected.push({
				item: ref,
				pointer: `${pointer}/${index}`,
				reason: `${problem}; copy paragraph ids exactly from tool results`,
			})
			continue
		}
		if (seen.has(key)) continue
		seen.add(key)
		accepted.push({ chapterId: ref.chapterId, paragraphId: ref.paragraphId })
	}
	return accepted
}

/**
 * Per-item verification (docs/agent-runtime.md §6): accepted items
 * accumulate, rejected items go back with actionable reasons. Pure function
 * of the output and the input — the corpus is embedded in the input.
 */
function verifyCard(
	output: EntityCardSubmission,
	input: CardAgentInput,
): {
	accepted: EntityCardSubmission
	rejected: { item: unknown; pointer: string; reason: string }[]
} {
	const corpus = new Map<string, string>()
	for (const chapter of input.chapterParagraphs)
		for (const paragraph of chapter.paragraphs)
			corpus.set(`${chapter.chapterId} ${paragraph.id}`, paragraph.text)
	const context: VerifyContext = {
		chapterSet: new Set(input.chapterIds),
		rosterIds: new Map(input.roster.map((entry) => [entry.id, entry])),
		paragraphText: (chapterId, pid) => corpus.get(`${chapterId} ${pid}`),
	}
	const rejected: { item: unknown; pointer: string; reason: string }[] = []

	// --- evidence ---
	const evidence = verifyEvidence(
		output.evidence,
		'/evidence',
		rejected,
		context,
	)

	// --- relations ---
	const relations: EntityCardSubmission['relations'] = []
	const seenRelations = new Set<string>()
	for (const [index, relation] of output.relations.entries()) {
		const pointer = `/relations/${index}`
		if (
			relation.targetId !== undefined &&
			!context.rosterIds.has(relation.targetId)
		) {
			const near = input.roster
				.filter((entry) => entry.name === relation.targetName)
				.map((entry) => `${entry.id} (${entry.name})`)
			rejected.push({
				item: relation,
				pointer: `${pointer}/targetId`,
				reason: `relation target id "${relation.targetId}" is not in the entity roster${near.length ? `; did you mean ${near.join(' or ')}` : ''}; use the exact roster id, or omit targetId when the other party has no roster entry`,
			})
			continue
		}
		if (relation.targetId === input.entity.id) {
			rejected.push({
				item: relation,
				pointer,
				reason:
					'a relation from the entity to itself carries no information; drop it',
			})
			continue
		}
		const nested: { item: unknown; pointer: string; reason: string }[] = []
		const relationEvidence = verifyEvidence(
			relation.evidence,
			`${pointer}/evidence`,
			nested,
			context,
		)
		if (nested.length) {
			// Evidence failures belong to the relation, not the card: reject the
			// relation wholesale so the model can resubmit it with corrected
			// citations instead of silently losing half its grounding.
			rejected.push({
				item: relation,
				pointer,
				reason: `relation evidence failed verification (${nested.map((entry) => entry.reason).join('; ')}); resubmit the relation with paragraph ids copied exactly from tool results`,
			})
			continue
		}
		const key = `${relation.targetId ?? relation.targetName} ${relation.description}`
		if (seenRelations.has(key)) continue
		seenRelations.add(key)
		relations.push({ ...relation, evidence: relationEvidence })
	}

	// --- voice samples ---
	let voice: EntityCardSubmission['voice']
	if (output.voice !== undefined) {
		if (input.entity.kind !== 'character') {
			rejected.push({
				item: output.voice,
				pointer: '/voice',
				reason: 'voice cards exist only for characters; drop this section',
			})
		} else {
			const acceptedSamples: {
				chapterId: string
				paragraphId: string
				quote: string
			}[] = []
			for (const [index, sample] of output.voice.samples.entries()) {
				const pointer = `/voice/samples/${index}`
				if (!sample.quote.trim()) {
					rejected.push({
						item: sample,
						pointer: `${pointer}/quote`,
						reason:
							'empty quote; copy the dialogue verbatim from the paragraph',
					})
					continue
				}
				const text = context.paragraphText(sample.chapterId, sample.paragraphId)
				if (text === undefined) {
					rejected.push({
						item: sample,
						pointer: `${pointer}/paragraphId`,
						reason: `paragraph ${sample.paragraphId} does not exist in chapter ${sample.chapterId}; read it with read_source before quoting`,
					})
					continue
				}
				if (!quoteMatchesParagraph(sample.quote, text)) {
					rejected.push({
						item: sample,
						pointer: `${pointer}/quote`,
						reason: `quote is not a verbatim substring of ${sample.chapterId} ${sample.paragraphId} after whitespace/quote-mark normalization; read the paragraph with read_source and copy the dialogue character for character, without translating or splicing`,
					})
					continue
				}
				acceptedSamples.push({
					chapterId: sample.chapterId,
					paragraphId: sample.paragraphId,
					quote: sample.quote,
				})
			}
			if (acceptedSamples.length) {
				// The bible schema carries voice only as a 2–3 sample card: a
				// single verified line cannot be published, so the whole section
				// is rejected for resubmission rather than accepted into a patch
				// the document schema would refuse.
				if (acceptedSamples.length < 2)
					rejected.push({
						item: output.voice,
						pointer: '/voice/samples',
						reason: `voice needs 2–3 dialogue samples; only ${acceptedSamples.length} passed verification — read more of the character's dialogue with search_source and read_source and resubmit additional samples`,
					})
				else
					voice = {
						samples: acceptedSamples.slice(0, 3),
						...(output.voice.notes !== undefined
							? { notes: output.voice.notes }
							: {}),
					}
			} else if (output.voice.notes !== undefined) {
				// Notes without samples mislead writers more than they help.
				rejected.push({
					item: output.voice,
					pointer: '/voice/samples',
					reason:
						'voice notes without any verbatim sample are unverifiable; quote the dialogue itself',
				})
			}
		}
	}

	// --- visual ---
	let visual: EntityCardSubmission['visual']
	if (output.visual !== undefined) {
		if (input.entity.kind !== 'character') {
			rejected.push({
				item: output.visual,
				pointer: '/visual',
				reason: 'visual cards exist only for characters; drop this section',
			})
		} else if (
			output.visual.anchors.length === 0 &&
			output.visual.colors === undefined &&
			!output.visual.costumes?.length
		) {
			rejected.push({
				item: output.visual,
				pointer: '/visual',
				reason:
					'visual card carries neither anchors, colors nor costumes; include it only when the source gives visual evidence',
			})
		} else {
			// The bible schema mirrors the card minimums: anchorFeatures needs
			// 2–3 entries and keyColors is all three of hair/eyes/clothing or
			// absent. A partial visual cannot be published, so it goes back for
			// completion instead of crashing the patch write downstream.
			const colors = output.visual.colors
			const partialColors =
				colors !== undefined && !(colors.hair && colors.eyes && colors.outfit)
			if (output.visual.anchors.length === 1 || partialColors)
				rejected.push({
					item: output.visual,
					pointer: '/visual',
					reason:
						output.visual.anchors.length === 1
							? 'visual anchors are published as 2–3 entries; only one was given — add another immutable visual fact from the source or drop the section'
							: 'colors are published only as a complete hair/eyes/outfit set; fill every color the source states or drop the partial colors',
				})
			else {
				// Costumes verify per item: ids must be unique within the card
				// (asset naming depends on them) and a chapter reference, when
				// given, must belong to this volume. Faulty costumes go back
				// individually; the rest of the visual still publishes.
				const costumes: NonNullable<
					NonNullable<EntityCardSubmission['visual']>['costumes']
				> = []
				const costumeIds = new Set<string>()
				for (const [index, costume] of (
					output.visual.costumes ?? []
				).entries()) {
					const pointer = `/visual/costumes/${index}`
					if (!costumeIds.add(costume.id)) {
						rejected.push({
							item: costume,
							pointer: `${pointer}/id`,
							reason: `costume id "${costume.id}" is used twice in the same card; rename or merge the duplicate`,
						})
						continue
					}
					if (
						costume.fromChapter !== undefined &&
						!context.chapterSet.has(costume.fromChapter)
					) {
						rejected.push({
							item: costume,
							pointer: `${pointer}/fromChapter`,
							reason: `costume fromChapter "${costume.fromChapter}" is not part of this volume; cite the chapter where this attire first appears or omit the field`,
						})
						continue
					}
					costumes.push(costume)
				}
				visual = {
					anchors: output.visual.anchors,
					...(output.visual.colors !== undefined
						? { colors: output.visual.colors }
						: {}),
					...(costumes.length ? { costumes } : {}),
				}
			}
		}
	}

	// --- personality: characters only ---
	let personality = output.personality
	if (personality !== undefined && input.entity.kind !== 'character') {
		rejected.push({
			item: personality,
			pointer: '/personality',
			reason:
				'personality exists only on character cards; drop it for locations',
		})
		personality = undefined
	}

	// --- aliases: drop empties, duplicates and the canonical name itself ---
	const aliases = [
		...new Set(
			output.aliases
				.map((alias) => alias.trim())
				.filter((alias) => alias && alias !== input.entity.name),
		),
	]

	return {
		accepted: {
			aliases,
			description: output.description,
			...(personality !== undefined ? { personality } : {}),
			evidence,
			relations,
			...(voice !== undefined ? { voice } : {}),
			...(visual !== undefined ? { visual } : {}),
		},
		rejected,
	}
}

// ---------------------------------------------------------------------------
// Patch assembly
// ---------------------------------------------------------------------------

function dropEmpty<T extends Record<string, unknown>>(record: T): T {
	for (const key of Object.keys(record))
		if (record[key] === undefined) delete record[key]
	return record
}
/**
 * The kernel merges repeated finish submissions by concatenating arrays, so
 * corrected resubmissions duplicate items the first attempt already got
 * accepted. Patch assembly dedupes deterministically — first occurrence
 * wins, matching the per-submission dedupe in verify.
 */
function uniqueBy<T>(items: readonly T[], key: (item: T) => string): T[] {
	const seen = new Set<string>()
	return items.filter((item) => {
		const token = key(item)
		if (seen.has(token)) return false
		seen.add(token)
		return true
	})
}

function uniqueVariantId(alias: string, used: Set<string>): string {
	const base =
		entitySlug(alias) ||
		`x${createHash('sha256').update(alias).digest('hex').slice(0, 10)}`
	let id = base
	let suffix = 2
	while (used.has(id)) id = `${base}-${suffix++}`
	used.add(id)
	return id
}

/**
 * Assemble the deterministic bible patch for one verified card. The entity
 * entry op is `add` for fresh ids, `update` when the entity anchors an
 * existing bible entry; relations are `add` proposals with deterministic
 * ids, emitted only when the target resolves to a roster id (unresolved
 * named relations stay in the prose description instead).
 *
 * The visual card folds into the bible's existing `appearance` shape —
 * `anchorFeatures` (2–3 anchors) and `keyColors` — rather than inventing a
 * parallel structure (spec §3: reuse fields that already express the same
 * information). The appearance `description` summarizes the anchors rather
 * than duplicating the card's prose description.
 */
export function cardPatch(
	seed: EntitySeed,
	card: EntityCardSubmission,
	existing: ExistingEntity | undefined,
): BiblePatch {
	const evidence: ParagraphRef[] = uniqueBy(
		card.evidence.map((ref) => ({
			chapterId: ref.chapterId,
			paragraphId: ref.paragraphId,
		})),
		(ref) => `${ref.chapterId} ${ref.paragraphId}`,
	)
	const status = existing?.status ?? 'candidate'
	const firstSeenChapter = existing?.firstSeenChapter ?? seed.chapters[0]
	const patch: BiblePatch = []

	if (seed.kind === 'character') {
		const character: Record<string, unknown> = {
			id: seed.id,
			status,
			name: seed.name,
			aliases: uniqueBy(card.aliases, (alias) => alias),
			identity: card.description,
			...(card.personality !== undefined
				? { personality: card.personality }
				: {}),
			...(existing?.major !== undefined ? { major: existing.major } : {}),
			...(firstSeenChapter ? { firstSeenChapter } : {}),
			...(evidence.length ? { evidence } : {}),
		}
		if (card.voice?.samples.length)
			character.voice = dropEmpty({
				samples: uniqueBy(
					card.voice.samples.map((sample) => ({
						paragraphId: sample.paragraphId,
						quote: sample.quote,
					})),
					(sample) => `${sample.paragraphId} ${sample.quote}`,
				),
				notes: card.voice.notes,
			})
		if (card.visual) {
			const anchors = uniqueBy(card.visual.anchors, (anchor) => anchor)
			character.appearance = dropEmpty({
				description: anchors.join('; ') || card.description,
				anchorFeatures: anchors.length ? anchors.slice(0, 3) : undefined,
				keyColors: card.visual.colors
					? dropEmpty({
							hair: card.visual.colors.hair,
							eyes: card.visual.colors.eyes,
							clothing: card.visual.colors.outfit,
						})
					: undefined,
			})
			// Costumes are additive attire facts, not fixed identity: the bible
			// merge protects confirmed entries wholesale (the owner picks the
			// costume art at the visual gate) while candidate entries accumulate
			// attire across submissions and volumes.
			const costumes = uniqueBy(
				(card.visual.costumes ?? []).map((costume) =>
					dropEmpty({
						id: costume.id,
						description: costume.description,
						fromChapter:
							costume.fromChapter ?? (existing ? undefined : firstSeenChapter),
					}),
				),
				(costume) => costume.id,
			)
			if (costumes.length) character.costumes = costumes
		}
		patch.push({
			kind: 'character',
			op: existing ? 'update' : 'add',
			entry: character,
		} as unknown as BiblePatch[number])
	} else {
		const usedVariantIds = new Set<string>()
		const variants = uniqueBy(
			card.aliases
				.map((alias) => alias.trim())
				.filter((alias) => alias && alias !== seed.name),
			(alias) => alias,
		).map((alias) => ({
			id: uniqueVariantId(alias, usedVariantIds),
			description: alias,
		}))
		patch.push({
			kind: 'location',
			op: existing ? 'update' : 'add',
			entry: dropEmpty({
				id: seed.id,
				status,
				name: seed.name,
				description: card.description,
				variants: variants.length ? variants : undefined,
				firstSeenChapter,
				evidence: evidence.length ? evidence : undefined,
			}),
		} as unknown as BiblePatch[number])
	}

	const relations = uniqueBy(
		card.relations.filter((relation) => relation.targetId !== undefined),
		(relation) => `${relation.targetId} ${relation.description}`,
	)
	for (const [index, relation] of relations.entries()) {
		patch.push({
			kind: 'relation',
			op: 'add',
			entry: dropEmpty({
				id: `rel-${seed.id}-${index + 1}`,
				status: 'candidate',
				from: seed.id,
				to: relation.targetId,
				description: relation.description,
				firstSeenChapter: relation.evidence[0]?.chapterId ?? seed.chapters[0],
			}),
		} as unknown as BiblePatch[number])
	}
	return patch
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

/** Dependencies the cards need beyond the pure input. */
export interface EntityCardDeps {
	sourceIndex: SourceIndex
}

const maxKeyPassages = 6
const maxDialoguePassages = 3
const passageExcerptLimit = 1200

function selectKeyPassages(
	seed: EntitySeed,
	chapterParagraphs: readonly {
		chapterId: string
		paragraphs: readonly { id: string; text: string }[]
	}[],
): { chapterId: string; paragraphId: string; text: string }[] {
	const paragraphLookup = new Map<
		string,
		{ chapterOrder: number; paragraphOrder: number; text: string }
	>()
	for (const [chapterOrder, chapter] of chapterParagraphs.entries())
		for (const [paragraphOrder, paragraph] of chapter.paragraphs.entries())
			paragraphLookup.set(`${chapter.chapterId}\0${paragraph.id}`, {
				chapterOrder,
				paragraphOrder,
				text: paragraph.text,
			})

	const candidates: {
		chapterId: string
		paragraphId: string
		text: string
		chapterOrder: number
		paragraphOrder: number
	}[] = []
	const seen = new Set<string>()
	const pushCandidate = (chapterId: string, paragraphId: string) => {
		const key = `${chapterId}\0${paragraphId}`
		if (seen.has(key)) return
		const found = paragraphLookup.get(key)
		if (!found) return
		seen.add(key)
		candidates.push({
			chapterId,
			paragraphId,
			text: found.text,
			chapterOrder: found.chapterOrder,
			paragraphOrder: found.paragraphOrder,
		})
	}
	for (const ref of seed.evidence) pushCandidate(ref.chapterId, ref.paragraphId)

	const labels = [seed.name, ...seed.aliases]
		.map((label) => label.trim())
		.filter(Boolean)
	if (candidates.length < maxKeyPassages && labels.length) {
		for (const chapter of chapterParagraphs) {
			for (const paragraph of chapter.paragraphs) {
				if (labels.some((label) => paragraph.text.includes(label)))
					pushCandidate(chapter.chapterId, paragraph.id)
				if (candidates.length >= maxKeyPassages * 3) break
			}
			if (candidates.length >= maxKeyPassages * 3) break
		}
	}
	if (!candidates.length) return []

	const chosen: typeof candidates = []
	const picked = new Set<string>()
	const pick = (candidate: (typeof candidates)[number]) => {
		const key = `${candidate.chapterId}\0${candidate.paragraphId}`
		if (picked.has(key) || chosen.length >= maxKeyPassages) return false
		picked.add(key)
		chosen.push(candidate)
		return true
	}

	pick(candidates[0])

	if (seed.kind === 'character') {
		const isDialogue = (text: string) =>
			/[「『“"]/u.test(text) ||
			labels.some((label) => {
				const opener = text.replace(/^[\s\u3000]+/u, '').slice(0, 48)
				return opener.startsWith(`${label}：`) || opener.startsWith(`${label}:`)
			})
		let dialogueCount = chosen.filter((entry) => isDialogue(entry.text)).length
		const dialogueChapters = new Set(
			chosen.filter((entry) => isDialogue(entry.text)).map((e) => e.chapterId),
		)
		for (const pass of [0, 1]) {
			for (const candidate of candidates) {
				if (
					dialogueCount >= maxDialoguePassages ||
					chosen.length >= maxKeyPassages
				)
					break
				if (!isDialogue(candidate.text)) continue
				if (pass === 0 && dialogueChapters.has(candidate.chapterId)) continue
				if (pick(candidate)) {
					dialogueCount++
					dialogueChapters.add(candidate.chapterId)
				}
			}
		}
	}

	const coveredChapters = new Set(chosen.map((entry) => entry.chapterId))
	for (const candidate of candidates) {
		if (chosen.length >= maxKeyPassages) break
		if (coveredChapters.has(candidate.chapterId)) continue
		if (pick(candidate)) coveredChapters.add(candidate.chapterId)
	}
	for (const candidate of candidates) {
		if (chosen.length >= maxKeyPassages) break
		pick(candidate)
	}

	chosen.sort(
		(a, b) =>
			a.chapterOrder - b.chapterOrder || a.paragraphOrder - b.paragraphOrder,
	)
	return chosen.map((entry) => ({
		chapterId: entry.chapterId,
		paragraphId: entry.paragraphId,
		text: excerpt(entry.text, passageExcerptLimit),
	}))
}

/**
 * Author one reference card per entity, concurrently through the shared
 * lane pool (default 6 lanes — pass `production.textConcurrency`). The
 * caller owns the `AgentContext` (model, stream, journal database) exactly
 * like the preview and disambiguation stages, so journal reuse applies per
 * entity: a volume rerun re-authors only entities whose input changed.
 */
export async function buildEntityCards(
	input: EntityCardInput,
	deps: EntityCardDeps,
	ctx: AgentContext,
	options: {
		concurrency?: number
		onUnitOutcome?: (
			outcome: 'ok' | 'degraded' | 'error',
			error?: unknown,
		) => void
	} = {},
): Promise<EntityCardResult> {
	const lanes = pool(Math.max(1, Math.floor(options.concurrency ?? 6)))
	const toolInput: EntityCardToolInput = {
		workId: input.workId,
		chapterIds: input.chapterIds,
		previews: input.previews,
	}
	const tools = entityCardTools(deps.sourceIndex, toolInput)
	const existingByKey = new Map(
		(input.existingEntities ?? []).map((entry) => [
			`${entry.kind}:${entry.id}`,
			entry,
		]),
	)
	const entries: (EntityCardEntry | undefined)[] = new Array(
		input.entities.length,
	)
	const failures: EntityCardFailure[] = []

	if (!input.entities.length) return { entries: [], failures: [] }

	// The verification corpus: every indexed paragraph of the volume, read
	// once per chapter and shared by all entities. Chapter paragraph ids
	// come from the caller (chapter.json), so the reads are exact ranges.
	const chapterParagraphs = input.chapterIds.map((chapterId) => {
		const ids = input.paragraphIds.find(
			(entry) => entry.chapterId === chapterId,
		)?.paragraphIds
		if (!ids?.length)
			throw new Error(
				`Chapter ${chapterId} carries no paragraph ids; pass chapter.json paragraphIds in EntityCardInput.paragraphIds`,
			)
		const rows = deps.sourceIndex.read(
			input.workId,
			chapterId,
			ids[0],
			ids[ids.length - 1],
		)
		return {
			chapterId,
			paragraphs: rows.map((row) => ({ id: row.paragraphId, text: row.text })),
		}
	})

	await Promise.all(
		input.entities.map((seed, position) =>
			lanes.run(async () => {
				ctx.signal?.throwIfAborted()
				const existing = existingByKey.get(`${seed.kind}:${seed.id}`)
				const seedExcerpts = selectKeyPassages(seed, chapterParagraphs)
				const agentInput: CardAgentInput = {
					language: input.language,
					volumeId: input.volumeId,
					entity: {
						id: seed.id,
						kind: seed.kind,
						name: seed.name,
						aliases: seed.aliases,
						descriptions: seed.descriptions,
						evidence: seed.evidence,
						chapters: seed.chapters,
					},
					...(existing
						? {
								existing: {
									name: existing.name,
									aliases: existing.aliases ?? [],
									...(existing.description
										? { description: existing.description }
										: {}),
								},
							}
						: {}),
					roster: scopeCardRoster(seed, input.roster),
					chapterIds: [...input.chapterIds],
					seedExcerpts,
					chapterParagraphs,
				}
				let result: RunResult<EntityCardSubmission>
				try {
					result = await runAgent(
						{
							...cardSpec(),
							tools,
							scope: {
								workId: input.workId,
								stage: 'synthesis',
								key: `synthesis-entity-card:${input.volumeId}:${seed.id}`,
							},
						},
						agentInput,
						ctx,
					)
				} catch (error) {
					if (ctx.signal?.aborted) throw error
					if (error instanceof AgentRunError && error.kind === 'cancelled')
						throw error
					let current: unknown = error
					while (current instanceof Error) {
						if (
							current.name === 'AbortError' ||
							current instanceof SpendBudgetError
						)
							throw error
						current = current.cause
					}
					options.onUnitOutcome?.('error', error)
					failures.push({
						entityId: seed.id,
						kind: seed.kind,
						status: 'error',
						reason: error instanceof Error ? error.message : String(error),
					})
					return
				}
				if (result.status === 'policy_blocked') {
					options.onUnitOutcome?.('degraded')
					failures.push({
						entityId: seed.id,
						kind: seed.kind,
						status: 'policy_blocked',
						reason: `content policy blocked the card run (stage ${result.at.stage})`,
						runId: result.runId,
					})
					return
				}
				if (result.status === 'escalated') {
					options.onUnitOutcome?.('degraded')
					failures.push({
						entityId: seed.id,
						kind: seed.kind,
						status: 'escalated',
						reason: result.reason,
						runId: result.runId,
					})
					return
				}
				options.onUnitOutcome?.('ok')
				entries[position] = {
					entityId: seed.id,
					kind: seed.kind,
					patch: cardPatch(seed, result.value, existing),
					runId: result.runId,
					partial: result.status === 'partial',
					unresolved:
						result.status === 'partial'
							? result.unresolved.map((issue) => ({
									pointer: issue.pointer,
									reason: issue.reason,
								}))
							: [],
				}
			}),
		),
	)

	return {
		entries: entries.filter(
			(entry): entry is EntityCardEntry => entry !== undefined,
		),
		failures,
	}
}

const maxCardRoster = 32

/**
 * Scope the relation-target roster per card to the entity itself plus entities
 * co-occurring in its chapters (capped at `maxCardRoster`), keeping prompts
 * small and journal hashes insensitive to unrelated entities in other chapters.
 */
function scopeCardRoster(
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
