import { arr, obj, opt, type Static, str } from '@earendil-works/pi-schema'
import { entityId } from '@novelive/format/model'
import {
	type AgentContext,
	AgentRunError,
	type AgentSpec,
	loadPrompt,
	runStructured,
} from '../agent/index.js'
import { SpendBudgetError } from '../usage/spend'

/**
 * Synthesis step 5 (spec §4.2): plot-arc summaries plus the volume-level
 * timeline and foreshadowing record, produced in one `runStructured` pass.
 *
 * Input is the deterministic extraction of the volume: per-chapter progress
 * (assembled from per-segment notes), the candidate timeline observations and
 * foreshadowing hints the previews carried, and the volume digest summary.
 * The model consolidates — it never sees the source text, so ids and chapter
 * references are verified strictly: anything pointing outside this volume or
 * duplicating a chapter's decisive event is rejected item by item.
 */

export type ArcsInput = {
	language: string
	volumeId: string
	/** Adaptation requirements (creator-controlled); shown as stable context. */
	requirements: string
	/** Volume digest summary; empty when the volume has no digest yet. */
	digest: string
	/** Digests of earlier volumes in the series, oldest first (context only). */
	previousDigests: readonly string[]
	/** Per-chapter progress notes in reading order. */
	chapters: readonly { chapterId: string; progress: string }[]
	/** Candidate timeline observations collected from chapter previews. */
	timelineNotes: readonly { chapterId: string; text: string }[]
	/** Candidate foreshadowing hints collected from chapter previews. */
	foreshadowingHints: readonly { chapterId: string; text: string }[]
	/** Planted foreshadowing entries already in the bible (for resolution tracking). */
	openForeshadowing: readonly {
		id: string
		description: string
		plantedChapter: string
	}[]
	/** Glossary terms already in the bible; the pass must not re-propose them. */
	existingGlossary: readonly { id: string; original: string; written: string }[]
}

const arcSchema = obj(
	{
		id: entityId,
		title: str({ minLength: 1 }),
		summary: str({ minLength: 1 }),
		firstChapterId: entityId,
		lastChapterId: entityId,
	},
	{ open: true },
)
const timelineSchema = obj(
	{
		id: entityId,
		chapterId: entityId,
		event: str({ minLength: 1 }),
		storyTime: opt(str()),
	},
	{ open: true },
)
const foreshadowingSchema = obj(
	{
		id: entityId,
		description: str({ minLength: 1 }),
		plantedChapter: entityId,
		resolvedChapter: opt(entityId),
	},
	{ open: true },
)
const glossaryTermSchema = obj(
	{
		id: entityId,
		original: str({ minLength: 1 }),
		written: str({ minLength: 1 }),
		pronunciation: opt(str()),
		category: str({ minLength: 1 }),
		note: opt(str()),
		firstSeenChapter: entityId,
	},
	{ open: true },
)
const arcsOutputSchema = obj(
	{
		arcs: arr(arcSchema),
		timeline: arr(timelineSchema),
		foreshadowing: arr(foreshadowingSchema),
		glossary: arr(glossaryTermSchema),
	},
	{ open: true },
)
export type ArcsOutput = Static<typeof arcsOutputSchema>
export { arcsOutputSchema }

const arcsPrompt = loadPrompt('synthesis.arcs')

function spec(): Omit<AgentSpec<ArcsInput, ArcsOutput>, 'scope'> {
	return {
		prompt: arcsPrompt.ref,
		role: 'main',
		finishTool: {
			name: 'submit_volume_arcs',
			description:
				'Submit the volume plot arcs, the consolidated volume-level timeline, and the unified foreshadowing record.',
		},
		system: (input) => [
			{ title: 'role', body: arcsPrompt.render({ language: input.language }) },
			...(input.requirements.trim()
				? [
						{
							title: 'adaptation-requirements',
							body: `The creator's adaptation requirements for this work; the consolidation must respect them:\n${input.requirements}`,
						},
					]
				: []),
		],
		context: (input) => [
			{
				type: 'text',
				text: [
					input.previousDigests.length
						? `Earlier volume digests (context only, oldest first):\n${input.previousDigests.join('\n\n')}`
						: '',
					input.digest ? `Volume digest (context only):\n${input.digest}` : '',
					`Chapter progress in reading order:\n${input.chapters
						.map(({ chapterId, progress }) => `${chapterId}: ${progress}`)
						.join('\n')}`,
					input.timelineNotes.length
						? `Candidate timeline observations:\n${input.timelineNotes
								.map(({ chapterId, text }) => `${chapterId}: ${text}`)
								.join('\n')}`
						: '',
					input.foreshadowingHints.length
						? `Candidate foreshadowing hints:\n${input.foreshadowingHints
								.map(({ chapterId, text }) => `${chapterId}: ${text}`)
								.join('\n')}`
						: '',
					input.openForeshadowing.length
						? `Unresolved foreshadowing entries already in the bible:\n${input.openForeshadowing
								.map(
									({ id, description, plantedChapter }) =>
										`${id} (planted ${plantedChapter}): ${description}`,
								)
								.join('\n')}`
						: '',
					input.existingGlossary.length
						? `Glossary terms already in the bible (do not propose them again):\n${input.existingGlossary
								.map((term) => `${term.original} → ${term.written}`)
								.join('\n')}`
						: '',
				]
					.filter(Boolean)
					.join('\n\n'),
			},
		],
		task: () =>
			'Consolidate this volume into plot arcs, the volume-level timeline and the foreshadowing record, and submit them through the submit_volume_arcs tool.',
		tools: [],
		output: arcsOutputSchema,
		verify: (output, input) => {
			const chapterSet = new Set(
				input.chapters.map(({ chapterId }) => chapterId),
			)
			const openById = new Map(
				input.openForeshadowing.map((entry) => [
					entry.id,
					entry.plantedChapter,
				]),
			)
			const chapterSetPlusPlanted = new Set([
				...chapterSet,
				...input.openForeshadowing.map((entry) => entry.plantedChapter),
			])
			const order = new Map(
				input.chapters.map(({ chapterId }, index) => [chapterId, index]),
			)
			const rejected: { item: unknown; pointer: string; reason: string }[] = []
			const arcs: ArcsOutput['arcs'] = []
			const seenArcIds = new Set<string>()
			for (const [index, arc] of output.arcs.entries()) {
				const problems: string[] = []
				if (seenArcIds.has(arc.id)) problems.push(`duplicate arc id ${arc.id}`)
				if (!chapterSet.has(arc.firstChapterId))
					problems.push(
						`firstChapterId ${arc.firstChapterId} is not a chapter of this volume`,
					)
				if (!chapterSet.has(arc.lastChapterId))
					problems.push(
						`lastChapterId ${arc.lastChapterId} is not a chapter of this volume`,
					)
				if (
					chapterSet.has(arc.firstChapterId) &&
					chapterSet.has(arc.lastChapterId) &&
					(order.get(arc.firstChapterId) ?? 0) >
						(order.get(arc.lastChapterId) ?? 0)
				)
					problems.push(
						'firstChapterId comes after lastChapterId in reading order',
					)
				if (problems.length)
					rejected.push({
						item: arc,
						pointer: `/arcs/${index}`,
						reason: problems.join('; '),
					})
				else {
					seenArcIds.add(arc.id)
					arcs.push(arc)
				}
			}
			const timeline: ArcsOutput['timeline'] = []
			const seenTimelineIds = new Set<string>()
			const decisive = new Set<string>()
			for (const [index, entry] of output.timeline.entries()) {
				const problems: string[] = []
				if (seenTimelineIds.has(entry.id))
					problems.push(`duplicate timeline id ${entry.id}`)
				if (!chapterSet.has(entry.chapterId))
					problems.push(
						`chapterId ${entry.chapterId} is not a chapter of this volume`,
					)
				if (decisive.has(entry.chapterId))
					problems.push(
						`chapter ${entry.chapterId} already has its decisive event; merge overlapping observations into one entry`,
					)
				if (problems.length)
					rejected.push({
						item: entry,
						pointer: `/timeline/${index}`,
						reason: problems.join('; '),
					})
				else {
					seenTimelineIds.add(entry.id)
					decisive.add(entry.chapterId)
					timeline.push(entry)
				}
			}
			const foreshadowing: ArcsOutput['foreshadowing'] = []
			const seenForeshadowingIds = new Set<string>()
			for (const [index, entry] of output.foreshadowing.entries()) {
				const problems: string[] = []
				if (seenForeshadowingIds.has(entry.id))
					problems.push(`duplicate foreshadowing id ${entry.id}`)
				if (!chapterSetPlusPlanted.has(entry.plantedChapter))
					problems.push(
						`plantedChapter ${entry.plantedChapter} is neither a chapter of this volume nor the planting chapter of an existing bible entry`,
					)
				if (
					entry.resolvedChapter !== undefined &&
					!chapterSet.has(entry.resolvedChapter)
				)
					problems.push(
						`resolvedChapter ${entry.resolvedChapter} is not a chapter of this volume; leave it out when the payoff is not in this volume`,
					)
				if (
					entry.resolvedChapter !== undefined &&
					chapterSet.has(entry.plantedChapter) &&
					(order.get(entry.resolvedChapter) ?? 0) <
						(order.get(entry.plantedChapter) ?? 0)
				)
					problems.push(
						'resolvedChapter comes before plantedChapter in reading order',
					)
				if (
					entry.resolvedChapter !== undefined &&
					!chapterSet.has(entry.plantedChapter) &&
					openById.get(entry.id) !== entry.plantedChapter
				)
					problems.push(
						`resolution of an earlier-planted clue must reuse the existing entry id`,
					)
				if (problems.length)
					rejected.push({
						item: entry,
						pointer: `/foreshadowing/${index}`,
						reason: problems.join('; '),
					})
				else {
					seenForeshadowingIds.add(entry.id)
					foreshadowing.push(entry)
				}
			}
			const glossary: ArcsOutput['glossary'] = []
			const seenGlossaryIds = new Set<string>()
			const existingKeys = new Set(
				input.existingGlossary.map((term) =>
					JSON.stringify([
						term.original.normalize('NFKC').trim(),
						term.written.normalize('NFKC').trim(),
					]),
				),
			)
			const seenKeys = new Set<string>()
			for (const [index, term] of output.glossary.entries()) {
				const problems: string[] = []
				if (seenGlossaryIds.has(term.id))
					problems.push(`duplicate glossary id ${term.id}`)
				const key = JSON.stringify([
					term.original.normalize('NFKC').trim(),
					term.written.normalize('NFKC').trim(),
				])
				if (existingKeys.has(key))
					problems.push(
						`the term ${term.original} is already in the bible; do not propose it again`,
					)
				if (seenKeys.has(key)) problems.push(`duplicate term ${term.original}`)
				if (!chapterSet.has(term.firstSeenChapter))
					problems.push(
						`firstSeenChapter ${term.firstSeenChapter} is not a chapter of this volume`,
					)
				if (problems.length)
					rejected.push({
						item: term,
						pointer: `/glossary/${index}`,
						reason: problems.join('; '),
					})
				else {
					seenGlossaryIds.add(term.id)
					seenKeys.add(key)
					glossary.push(term)
				}
			}
			return {
				accepted: { ...output, arcs, timeline, foreshadowing, glossary },
				rejected,
			}
		},
		budget: { turns: 2, softAt: 1 },
		onExhausted: 'escalate',
		cacheScope: 'key',
	}
}

export type ArcsResult =
	| {
			status: 'ok' | 'partial'
			value: ArcsOutput
			unresolved?: { pointer: string; reason: string }[]
	  }
	| { status: 'failed'; reason: string; error?: unknown }

/**
 * Run the volume-level arcs/timeline/foreshadowing pass. Failures do not
 * throw: the volume can still publish entity cards and progress, with the
 * arcs gap recorded for the result document.
 */
export async function summarizeVolumeArcs(
	input: ArcsInput,
	ctx: AgentContext,
	options: {
		workId?: string
		onUnitOutcome?: (
			outcome: 'ok' | 'degraded' | 'error',
			error?: unknown,
		) => void
	} = {},
): Promise<ArcsResult> {
	let result: Awaited<ReturnType<typeof runStructured<ArcsInput, ArcsOutput>>>
	try {
		result = await runStructured(
			{
				...spec(),
				scope: {
					...(options.workId !== undefined ? { workId: options.workId } : {}),
					stage: 'synthesis',
					key: `synthesis-arcs:${input.volumeId}`,
				},
			},
			input,
			ctx,
		)
	} catch (error) {
		if (ctx.signal?.aborted) throw error
		if (error instanceof AgentRunError && error.kind === 'cancelled')
			throw error
		let current: unknown = error
		while (current instanceof Error) {
			if (current.name === 'AbortError' || current instanceof SpendBudgetError)
				throw error
			current = current.cause
		}
		options.onUnitOutcome?.('error', error)
		return {
			status: 'failed',
			reason: error instanceof Error ? error.message : String(error),
			error,
		}
	}
	if (result.status === 'escalated') {
		options.onUnitOutcome?.('degraded')
		return { status: 'failed', reason: `arcs pass escalated: ${result.reason}` }
	}
	if (result.status === 'policy_blocked') {
		options.onUnitOutcome?.('degraded')
		return { status: 'failed', reason: 'arcs pass blocked by content policy' }
	}
	options.onUnitOutcome?.('ok')
	return {
		status: result.status,
		value: result.value,
		...(result.status === 'partial' ? { unresolved: result.unresolved } : {}),
	}
}
