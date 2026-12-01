/**
 * Pairwise screenplay judging for `pnpm eval compare`.
 *
 * For each chapter present on both sides, the old and new screenplays plus
 * the source text go to BOTH judge models — primary devin-swe-2-1 and
 * secondary gemini-3.8-flash (the eval whitelist in lib/models.ts is the
 * single source of truth) — over three dimensions: faithfulness (忠实度),
 * readability (可读性), staging (演出). Each judge evaluates every pair
 * twice with the A/B order swapped, and the initial order is randomized
 * with a seeded RNG (injectable for tests). Disagreement between the two
 * orders flags position bias; agreement between the two judges is reported
 * per dimension.
 */

import { arr, compile, int, obj, oneOf, str } from '@earendil-works/pi-schema'

/** Judge roles; model ids come from EVAL_SLOT_MODELS in lib/models.ts. */
export const JUDGE_ROLES = ['primary', 'secondary'] as const
export type JudgeRole = (typeof JUDGE_ROLES)[number]
export const JUDGE_DIMENSIONS = [
	'faithfulness',
	'readability',
	'staging',
] as const
export type JudgeDimension = (typeof JUDGE_DIMENSIONS)[number]

const dimensionSchema = obj({
	winner: oneOf(['A', 'B', 'tie']),
	scoreA: int({ minimum: 0, maximum: 10 }),
	scoreB: int({ minimum: 0, maximum: 10 }),
})
export const judgeSubmissionSchema = obj({
	faithfulness: dimensionSchema,
	readability: dimensionSchema,
	staging: dimensionSchema,
	reasons: arr(str()),
})
export type JudgeSubmission = {
	faithfulness: DimensionVerdict
	readability: DimensionVerdict
	staging: DimensionVerdict
	reasons: string[]
}
export type DimensionVerdict = {
	winner: 'A' | 'B' | 'tie'
	scoreA: number
	scoreB: number
}

export const judgeSubmission = compile(judgeSubmissionSchema)

/** One judge request: which text sits in position A/B plus the source. */
export type JudgePrompt = {
	sampleId: string
	chapterId: string
	/** Screenplay shown to the judge as "Adaptation A". */
	positionA: string
	/** Screenplay shown to the judge as "Adaptation B". */
	positionB: string
	/** Source text of the chapter. */
	source: string
}

/**
 * The judging function itself. In production this is the relay-backed judge
 * of compare.ts; in tests an injected fake. Receives the exact prompt
 * payload and returns the parsed submission; it may throw, in which case
 * the trial is recorded as an error rather than silently dropped.
 */
export type JudgeFn = (prompt: JudgePrompt) => Promise<JudgeSubmission>

/** Deterministic RNG (mulberry32). Injectable seed for reproducible runs. */
export function createSeededRng(seed: number): () => number {
	let state = seed >>> 0
	return () => {
		state = (state + 0x6d2b79f5) >>> 0
		let z = state
		z = Math.imul(z ^ (z >>> 15), z | 1)
		z ^= z + Math.imul(z ^ (z >>> 7), z | 61)
		return ((z ^ (z >>> 14)) >>> 0) / 4294967296
	}
}

export type JudgeTrial = {
	/** 0 = original random order, 1 = swapped order. */
	order: 0 | 1
	/** True when the baseline screenplay sat in position A. */
	baselineInPositionA: boolean
	submission: JudgeSubmission | null
	error: string | null
}

export type ChapterDimensionResult = {
	/**
	 * Net outcome for the candidate (dir B) from the dimension's point of
	 * view across both orders: 'b-wins' when the candidate wins in both
	 * orders or wins net on score deltas, see aggregation in compare.
	 */
	baselineWins: number
	candidateWins: number
	ties: number
	/** Mean candidate score minus mean baseline score over valid trials. */
	scoreDeltaMean: number | null
	/** Baseline mean score over valid trials. */
	baselineMean: number | null
	/** Candidate mean score over valid trials. */
	candidateMean: number | null
	/**
	 * Position-bias flag: the two orders produced opposite winners (each
	 * time preferring whichever adaptation sat in a fixed position), so the
	 * judge's verdict is not trustworthy for this dimension on this chapter.
	 */
	positionBias: boolean
}

export type ChapterJudgment = {
	sampleId: string
	chapterId: string
	trials: JudgeTrial[]
	byDimension: Record<JudgeDimension, ChapterDimensionResult>
	/** Both trials errored (or were skipped): no verdict at all. */
	undecided: boolean
}

/**
 * Runs the two-order judging of one chapter pair. `promptFor(position)` must
 * place baseline/candidate into positions according to the flag.
 */
export async function judgeChapterPair(
	judge: JudgeFn,
	base: Omit<JudgePrompt, 'positionA' | 'positionB'>,
	baselineScript: string,
	candidateScript: string,
	rng: () => number,
): Promise<ChapterJudgment> {
	// First order: true = baseline in position A; second order is the swap.
	const firstBaselineA = rng() < 0.5
	const trials: JudgeTrial[] = []
	for (const order of [0, 1] as const) {
		const baselineInPositionA = order === 0 ? firstBaselineA : !firstBaselineA
		const prompt: JudgePrompt = {
			...base,
			positionA: baselineInPositionA ? baselineScript : candidateScript,
			positionB: baselineInPositionA ? candidateScript : baselineScript,
		}
		try {
			const submission = await judge(prompt)
			trials.push({
				order,
				baselineInPositionA,
				submission,
				error: null,
			})
		} catch (error) {
			trials.push({
				order,
				baselineInPositionA,
				submission: null,
				error: error instanceof Error ? error.message : String(error),
			})
		}
	}
	const byDimension = Object.fromEntries(
		JUDGE_DIMENSIONS.map((dimension) => [
			dimension,
			analyzeDimension(trials, dimension),
		]),
	) as Record<JudgeDimension, ChapterDimensionResult>
	return {
		sampleId: base.sampleId,
		chapterId: base.chapterId,
		trials,
		byDimension,
		undecided: trials.every((trial) => trial.submission === null),
	}
}

/**
 * Translates one trial's A/B verdict into a baseline-vs-candidate outcome.
 * Returns 'baseline' | 'candidate' | 'tie'.
 */
export function trialOutcome(
	trial: Pick<JudgeTrial, 'baselineInPositionA' | 'submission'>,
	dimension: JudgeDimension,
): 'baseline' | 'candidate' | 'tie' | null {
	if (!trial.submission) return null
	const winner = trial.submission[dimension].winner
	if (winner === 'tie') return 'tie'
	const aIsBaseline = trial.baselineInPositionA
	if (winner === 'A') return aIsBaseline ? 'baseline' : 'candidate'
	return aIsBaseline ? 'candidate' : 'baseline'
}

/** Scores of one trial normalized to baseline/candidate regardless of position. */
export function trialScores(
	trial: Pick<JudgeTrial, 'baselineInPositionA' | 'submission'>,
	dimension: JudgeDimension,
): { baseline: number; candidate: number } | null {
	if (!trial.submission) return null
	const verdict = trial.submission[dimension]
	return trial.baselineInPositionA
		? { baseline: verdict.scoreA, candidate: verdict.scoreB }
		: { baseline: verdict.scoreB, candidate: verdict.scoreA }
}

export function analyzeDimension(
	trials: readonly JudgeTrial[],
	dimension: JudgeDimension,
): ChapterDimensionResult {
	const valid = trials.filter((trial) => trial.submission !== null)
	const outcomes = valid.map((trial) => trialOutcome(trial, dimension))
	const baselineWins = outcomes.filter((o) => o === 'baseline').length
	const candidateWins = outcomes.filter((o) => o === 'candidate').length
	const ties = outcomes.filter((o) => o === 'tie').length
	// Position bias: the winner flips with the swap so that the same position
	// wins both times, or a position-dependent win/tie split (win in one order,
	// tie in the other — the position-favored side never loses outright).
	let positionBias = false
	if (valid.length === 2) {
		const [first, second] = outcomes
		if (
			first &&
			second &&
			first !== 'tie' &&
			second !== 'tie' &&
			first !== second
		)
			positionBias = true
		else if ((first === 'tie') !== (second === 'tie') && first && second)
			positionBias = true
	}
	const scores = valid
		.map((trial) => trialScores(trial, dimension))
		.filter(
			(pair): pair is { baseline: number; candidate: number } => pair !== null,
		)
	const mean = (values: number[]) =>
		values.length ? values.reduce((sum, v) => sum + v, 0) / values.length : null
	const baselineMean = mean(scores.map((s) => s.baseline))
	const candidateMean = mean(scores.map((s) => s.candidate))
	return {
		baselineWins,
		candidateWins,
		ties,
		scoreDeltaMean:
			baselineMean !== null && candidateMean !== null
				? candidateMean - baselineMean
				: null,
		baselineMean,
		candidateMean,
		positionBias,
	}
}

/**
 * Minimum judged-chapter count before a win rate counts as evidence. With
 * fewer chapters even an honest 50% rate is noise (one chapter pair = two
 * swapped trials at best), so reports mark the rate insufficient instead
 * of presenting it as support for an acceptance decision.
 */
export const MIN_JUDGED_CHAPTERS = 6

export type DimensionAggregate = {
	dimension: JudgeDimension
	/** Chapters with at least one valid trial. */
	decided: number
	undecided: number
	baselineWins: number
	candidateWins: number
	ties: number
	/** candidateWins / decided — spec §5 acceptance uses ≥ 50%. */
	candidateWinRate: number | null
	baselineWinRate: number | null
	/**
	 * Chapters the win rate is computed over — the chapters with at least
	 * one valid trial. Reported next to the rate so a 100% "win" over a
	 * single chapter is visibly thin.
	 */
	judgedChapters: number
	/**
	 * True when `judgedChapters` is below MIN_JUDGED_CHAPTERS: the win
	 * rate is reported for information but must not be read as evidence
	 * for or against acceptance.
	 */
	insufficientEvidence: boolean
	/** Mean of per-chapter score deltas. */
	scoreDeltaMean: number | null
	/** Chapters flagged for position bias. */
	positionBiasChapters: string[]
}

/** Aggregate chapter judgments per dimension across all chapters. */
export function aggregateJudgments(
	chapters: readonly ChapterJudgment[],
): DimensionAggregate[] {
	return JUDGE_DIMENSIONS.map((dimension) => {
		let baselineWins = 0
		let candidateWins = 0
		let ties = 0
		let decided = 0
		const positionBiasChapters: string[] = []
		const deltas: number[] = []
		for (const chapter of chapters) {
			const result = chapter.byDimension[dimension]
			if (chapter.undecided) continue
			decided++
			baselineWins += result.baselineWins
			candidateWins += result.candidateWins
			ties += result.ties
			if (result.positionBias)
				positionBiasChapters.push(`${chapter.sampleId}/${chapter.chapterId}`)
			if (result.scoreDeltaMean !== null) deltas.push(result.scoreDeltaMean)
		}
		const outcomes = baselineWins + candidateWins + ties
		return {
			dimension,
			decided,
			undecided: chapters.length - decided,
			baselineWins,
			candidateWins,
			ties,
			candidateWinRate: outcomes ? candidateWins / outcomes : null,
			baselineWinRate: outcomes ? baselineWins / outcomes : null,
			judgedChapters: decided,
			insufficientEvidence: decided < MIN_JUDGED_CHAPTERS,
			scoreDeltaMean: deltas.length
				? deltas.reduce((sum, v) => sum + v, 0) / deltas.length
				: null,
			positionBiasChapters,
		}
	})
}

/* ------------------------------------------------------------------ *
 * Dual-judge orchestration and agreement
 * ------------------------------------------------------------------ */

/**
 * Judge functions keyed by role — both are required for a judged run —
 * plus the model id actually behind each one, so reports name what ran
 * rather than what was configured.
 */
export type JudgeSet = Record<JudgeRole, { model: string; judge: JudgeFn }>

export type DualChapterJudgment = {
	sampleId: string
	chapterId: string
	/** Per-role single-judge results; each has its own position draws. */
	byJudge: Record<JudgeRole, ChapterJudgment>
	/**
	 * Per-dimension agreement between the two judges: the share of trial
	 * pairs (one trial per judge, same order index) whose normalized
	 * outcomes (baseline/candidate/tie) match. null when no comparable
	 * trial pair exists (errors on either side).
	 */
	agreement: Record<JudgeDimension, number | null>
	/** True when both judges are undecided on this chapter. */
	undecided: boolean
}

/**
 * Agreement of one dimension between the two judges on one chapter: trial
 * pairs are matched by order index (first evaluation with first, swapped
 * with swapped); pairs where either side errored are excluded.
 */
export function judgeAgreement(
	primary: ChapterJudgment,
	secondary: ChapterJudgment,
	dimension: JudgeDimension,
): number | null {
	let compared = 0
	let agreed = 0
	for (const order of [0, 1] as const) {
		const first = primary.trials.find((trial) => trial.order === order)
		const second = secondary.trials.find((trial) => trial.order === order)
		if (!first?.submission || !second?.submission) continue
		const left = trialOutcome(first, dimension)
		const right = trialOutcome(second, dimension)
		if (left === null || right === null) continue
		compared++
		if (left === right) agreed++
	}
	return compared === 0 ? null : agreed / compared
}

/**
 * Runs both judges over one chapter pair. Each judge gets an independent
 * position draw from the shared RNG sequence (deterministic under one
 * seed). The primary judge runs first, then the secondary — order fixed so
 * seeds reproduce exactly.
 */
export async function judgeChapterDual(
	judges: JudgeSet,
	base: Omit<JudgePrompt, 'positionA' | 'positionB'>,
	baselineScript: string,
	candidateScript: string,
	rng: () => number,
): Promise<DualChapterJudgment> {
	const byJudge = {} as Record<JudgeRole, ChapterJudgment>
	for (const role of JUDGE_ROLES) {
		byJudge[role] = await judgeChapterPair(
			judges[role].judge,
			base,
			baselineScript,
			candidateScript,
			rng,
		)
	}
	const agreement = Object.fromEntries(
		JUDGE_DIMENSIONS.map((dimension) => [
			dimension,
			judgeAgreement(byJudge.primary, byJudge.secondary, dimension),
		]),
	) as Record<JudgeDimension, number | null>
	return {
		sampleId: base.sampleId,
		chapterId: base.chapterId,
		byJudge,
		agreement,
		undecided: JUDGE_ROLES.every((role) => byJudge[role].undecided),
	}
}

export type DualDimensionAggregate = {
	dimension: JudgeDimension
	/** Per-role aggregates (same shape as single-judge runs). */
	byJudge: Record<JudgeRole, DimensionAggregate>
	/**
	 * Mean per-chapter agreement rate over chapters where agreement could
	 * be computed at all; null when no chapter had a comparable trial pair.
	 */
	agreementRate: number | null
	/** Chapters where agreement could not be computed on either judge. */
	uncomparable: number
}

/** Aggregate dual-judge chapter results per dimension across all chapters. */
export function aggregateDualJudgments(
	chapters: readonly DualChapterJudgment[],
): DualDimensionAggregate[] {
	return JUDGE_DIMENSIONS.map((dimension) => {
		const byJudge = {} as Record<JudgeRole, DimensionAggregate>
		for (const role of JUDGE_ROLES) {
			byJudge[role] = aggregateJudgments(
				chapters.map((chapter) => chapter.byJudge[role]),
			).find((row) => row.dimension === dimension) as DimensionAggregate
		}
		const rates = chapters
			.map((chapter) => chapter.agreement[dimension])
			.filter((rate): rate is number => rate !== null)
		return {
			dimension,
			byJudge,
			agreementRate: rates.length
				? rates.reduce((sum, rate) => sum + rate, 0) / rates.length
				: null,
			uncomparable: chapters.length - rates.length,
		}
	})
}
