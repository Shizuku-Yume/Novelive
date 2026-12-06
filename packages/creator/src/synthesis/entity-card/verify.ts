import type { CardAgentInput } from './agent-input.js'
import type { EntityCardSubmission } from './card-schema.js'
import { quoteMatchesParagraph } from './quote-match.js'
import type { RosterEntry } from './types.js'

type VerifyContext = {
	chapterSet: ReadonlySet<string>
	rosterIds: ReadonlyMap<string, RosterEntry>
	paragraphText: (chapterId: string, paragraphId: string) => string | undefined
}

export function verifyEvidence(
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
export function verifyCard(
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

	// --- figure: characters only, derived from the source text ---
	// Empty shells (neither gender nor age) carry no information and are
	// dropped rather than rejected: the rest of the card is unaffected, and
	// the schema already constrains the enum values.
	let figure = output.figure
	if (figure !== undefined) {
		if (input.entity.kind !== 'character') figure = undefined
		else if (figure.gender === undefined && figure.age === undefined)
			figure = undefined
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
			...(figure !== undefined ? { figure } : {}),
			evidence,
			relations,
			...(voice !== undefined ? { voice } : {}),
			...(visual !== undefined ? { visual } : {}),
		},
		rejected,
	}
}
