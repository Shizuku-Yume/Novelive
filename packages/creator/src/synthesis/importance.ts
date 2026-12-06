import { arr, bool, obj, type Static, str } from '@earendil-works/pi-schema'
import {
	type AgentContext,
	type AgentSpec,
	loadPrompt,
	runStructured,
} from '../agent/index.js'
import {
	isFatalRunError,
	runSynthesisBatch,
	type UnitOutcomeReporter,
} from './batch.js'

/**
 * Synthesis step 3 (spec §4.2): importance adjudication.
 *
 * Deterministic signals — distinct chapters, distinct evidence paragraphs and
 * dialogue volume — are measured in the orchestrator before entity-card
 * authoring; this module turns them into scores and runs model adjudication
 * only for the candidates whose score sits near the keep/drop threshold.
 * Everything outside the threshold band is decided deterministically and
 * never costs a model call or an entity-card run.
 * Scoring: appearing in more chapters of the volume is the dominant signal
 * (recurrence across the volume is what makes an entity bible-worthy), with
 * paragraph evidence volume and dialogue acting as tiebreakers. Scores are
 * normalized to [0, 1] by volume size so the threshold is model-independent;
 * the exact shape is a deterministic function pinned by unit tests, never
 * tuned per book.
 */

export type ImportanceKind = 'character' | 'location' | 'glossary'

export type ImportanceSignals = {
	/** Distinct volume chapters the candidate appears in. */
	chapters: number
	/** Distinct source paragraphs carrying evidence of the candidate. */
	paragraphs: number
	/** Dialogue lines attributed to the candidate (characters; 0 otherwise). */
	dialogueLines: number
}

export type ImportanceCandidate = {
	id: string
	kind: ImportanceKind
	name: string
	signals: ImportanceSignals
	/** Compact facts the adjudicator judges: description snippets, notes. */
	facts: string[]
}

/**
 * Deterministic importance score in [0, 1]. Chapter spread dominates; the
 * paragraph signal saturates quickly (an entity everywhere in one chapter is
 * still a one-chapter entity); dialogue is a supporting signal because a
 * speaking character is almost always on-stage cast.
 */
export function importanceScore(
	signals: ImportanceSignals,
	volumeChapters: number,
): number {
	const chapters = Math.max(1, volumeChapters)
	const spreadTarget = Math.min(chapters, Math.max(2, chapters * 0.4))
	const spread = Math.min(1, signals.chapters / spreadTarget)
	const density = Math.min(1, signals.paragraphs / 12)
	const voice = Math.min(1, signals.dialogueLines / 6)
	return 0.6 * spread + 0.25 * density + 0.15 * voice
}

/** Candidates scoring at or above this are kept without any model call. */
export const importanceKeepThreshold = 0.55
/** Candidates scoring below this are dropped without any model call. */
export const importanceDropThreshold = 0.25
/**
 * New characters scoring at or above this qualify for `major: true` (subject
 * to `maxMajorCharacters`), so portrait candidate generation focuses on leads
 * rather than every surviving supporting character.
 */
export const importanceMajorThreshold = 0.7

/**
 * Maximum number of new `major: true` characters promoted in one volume,
 * scaled to volume length so dense multi-chapter books do not explode visual
 * portrait generation during preparation's visual-workbench candidate
 * batches.
 */
export function maxMajorCharacters(volumeChapters: number): number {
	return Math.max(3, Math.min(8, Math.ceil(Math.max(1, volumeChapters) * 0.6)))
}

export type ImportanceDecision = {
	id: string
	keep: boolean
	/** 'deterministic' outside the threshold band, 'adjudicated' inside it. */
	by: 'deterministic' | 'adjudicated'
	reason?: string
}

const verdictSchema = obj(
	{
		verdicts: arr(
			obj(
				{
					id: str({ minLength: 1 }),
					keep: bool(),
					reason: str({ minLength: 1 }),
				},
				{ open: true },
			),
		),
	},
	{ open: true },
)
type VerdictOutput = Static<typeof verdictSchema>

type AdjudicationInput = {
	language: string
	volumeId: string
	/** Adaptation requirements (creator-controlled); shown as stable context. */
	requirements: string
	progress: readonly { chapterId: string; progress: string }[]
	candidates: {
		id: string
		kind: ImportanceKind
		name: string
		signals: ImportanceSignals
		facts: string[]
	}[]
}

const importancePrompt = loadPrompt('synthesis.importance')

function spec(): Omit<AgentSpec<AdjudicationInput, VerdictOutput>, 'scope'> {
	return {
		prompt: importancePrompt.ref,
		role: 'main',
		finishTool: {
			name: 'submit_importance_verdicts',
			description:
				'Submit keep/drop verdicts for every borderline bible candidate, each with a one-sentence reason.',
		},
		system: (input) => [
			{
				title: 'role',
				body: importancePrompt.render({ language: input.language }),
			},
			...(input.requirements.trim()
				? [
						{
							title: 'adaptation-requirements',
							body: `The creator's adaptation requirements for this work; weigh candidates against them:\n${input.requirements}`,
						},
					]
				: []),
		],
		context: (input) => [
			{
				type: 'text',
				text: [
					`Chapter progress of the volume:\n${input.progress
						.map(({ chapterId, progress }) => `${chapterId}: ${progress}`)
						.join('\n')}`,
					`Borderline candidates:\n${input.candidates
						.map(
							(candidate) =>
								`${candidate.id} (${candidate.kind}, ${JSON.stringify(candidate.name)})\n` +
								`  signals: ${candidate.signals.chapters} chapters, ${candidate.signals.paragraphs} paragraphs, ${candidate.signals.dialogueLines} dialogue lines\n` +
								(candidate.facts.length
									? `  facts: ${candidate.facts.join(' | ')}`
									: ''),
						)
						.join('\n')}`,
				].join('\n\n'),
			},
		],
		task: () =>
			'Judge every borderline candidate against the inclusion rule and submit all verdicts through the submit_importance_verdicts tool.',
		tools: [],
		output: verdictSchema,
		verifierVersion: '1',
		verify: (output, input) => {
			const expected = new Map(
				input.candidates.map((candidate) => [candidate.id, candidate]),
			)
			const seen = new Set<string>()
			const accepted: VerdictOutput['verdicts'] = []
			const rejected: { item: unknown; pointer: string; reason: string }[] = []
			for (const [index, verdict] of output.verdicts.entries()) {
				if (!expected.has(verdict.id)) {
					rejected.push({
						item: verdict,
						pointer: `/verdicts/${index}`,
						reason: `id ${verdict.id} is not one of the candidates; use the exact candidate ids`,
					})
					continue
				}
				if (seen.has(verdict.id)) {
					rejected.push({
						item: verdict,
						pointer: `/verdicts/${index}`,
						reason: `duplicate verdict for ${verdict.id}`,
					})
					continue
				}
				seen.add(verdict.id)
				accepted.push(verdict)
			}
			return { accepted: { verdicts: accepted }, rejected }
		},
		budget: { turns: 2, softAt: 1 },
		onExhausted: 'finalize',
		cacheScope: 'key',
	}
}

/** Largest candidate set judged in one run; larger volumes shard deterministically. */
const adjudicationShardSize = 20

/**
 * Adjudicate the borderline candidates concurrently (one run per shard of at
 * most `adjudicationShardSize` candidates). The result separates answered
 * verdicts from unresolved candidates: candidates whose verdict never passed
 * verification — or whose shard failed outright — land in `unresolved` with
 * the failure reason, never in a fabricated keep/drop verdict. The caller
 * excludes them from the patch and surfaces them in the volume failures.
 */
export async function adjudicateImportance(
	borderline: readonly ImportanceCandidate[],
	progress: readonly { chapterId: string; progress: string }[],
	input: {
		language: string
		volumeId: string
		requirements?: string
		workId?: string
	},
	ctx: AgentContext,
	options: {
		concurrency?: number
		onUnitOutcome?: UnitOutcomeReporter
	} = {},
): Promise<{
	verdicts: Map<string, { keep: boolean; reason?: string }>
	unresolved: { id: string; reason: string }[]
}> {
	const verdicts = new Map<string, { keep: boolean; reason?: string }>()
	const unresolved: { id: string; reason: string }[] = []
	if (!borderline.length) return { verdicts, unresolved }
	const shards: ImportanceCandidate[][] = []
	for (
		let offset = 0;
		offset < borderline.length;
		offset += adjudicationShardSize
	)
		shards.push(borderline.slice(offset, offset + adjudicationShardSize))
	await runSynthesisBatch(
		shards,
		options.concurrency,
		ctx.signal,
		async (shard, index) => {
			const answered = new Set<string>()
			let shardFailure: string | undefined
			try {
				const result = await runStructured(
					{
						...spec(),
						scope: {
							...(input.workId !== undefined ? { workId: input.workId } : {}),
							stage: 'synthesis',
							key: `synthesis-importance:${input.volumeId}:${index}`,
						},
					},
					{
						language: input.language,
						volumeId: input.volumeId,
						requirements: input.requirements ?? '',
						progress,
						candidates: shard.map((candidate) => ({
							id: candidate.id,
							kind: candidate.kind,
							name: candidate.name,
							signals: candidate.signals,
							facts: candidate.facts,
						})),
					},
					ctx,
				)
				if (result.status === 'ok' || result.status === 'partial') {
					options.onUnitOutcome?.('ok')
					for (const verdict of result.value.verdicts) {
						answered.add(verdict.id)
						verdicts.set(verdict.id, {
							keep: verdict.keep,
							reason: verdict.reason,
						})
					}
					if (result.status === 'partial')
						shardFailure =
							'adjudication ended partial; no verified verdict was submitted'
				} else {
					options.onUnitOutcome?.('degraded')
					shardFailure =
						result.status === 'escalated'
							? `adjudication escalated: ${result.reason}`
							: 'adjudication blocked by content policy'
				}
			} catch (error) {
				if (isFatalRunError(error, ctx.signal)) throw error
				options.onUnitOutcome?.('error', error)
				shardFailure = error instanceof Error ? error.message : String(error)
			}
			for (const candidate of shard)
				if (!answered.has(candidate.id))
					unresolved.push({
						id: candidate.id,
						reason: shardFailure ?? 'adjudication returned no verdict',
					})
		},
	)
	return { verdicts, unresolved }
}
