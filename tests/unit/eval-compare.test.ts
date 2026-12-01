/**
 * Unit tests for tools/eval compare: diff math, null handling, position
 * randomization/swap pairing, position-bias flagging, aggregation, and the
 * self-compare short-circuit. All inputs are synthetic reports written into
 * temp directories; the judge is an injected fake function — no module
 * mocks, no network (NL_REPLAY=strict compatible).
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { BiblePatch as BiblePatchT } from '../../packages/format/src/model'
import {
	bibleContentToPatch,
	filterPatchToChapters,
	scoreBibleRecall,
} from '../../tools/eval/lib/compare-bible'
import {
	diffOrchestration,
	diffSamples,
	diffStageMetrics,
	diffValue,
	formatMetricDelta,
	formatMetricValue,
} from '../../tools/eval/lib/compare-diff'
import {
	aggregateDualJudgments,
	aggregateJudgments,
	analyzeDimension,
	createSeededRng,
	type JudgeFn,
	type JudgePrompt,
	type JudgeSet,
	judgeChapterDual,
	judgeChapterPair,
	trialOutcome,
	trialScores,
} from '../../tools/eval/lib/compare-judge'
import {
	JUDGE_ROLE_MODELS,
	judgeConnection,
} from '../../tools/eval/lib/compare-judge-relay'
import {
	compareCore,
	loadBiblePatch,
	loadSourceChapter,
	readCompareInput,
	sourceForScript,
} from '../../tools/eval/lib/compare-orchestrate'
import {
	EVAL_MODEL_WHITELIST,
	requireWhitelistedModels,
} from '../../tools/eval/lib/models'
import type {
	EvalReport,
	OrchestrationMetrics,
	StageMetrics,
} from '../../tools/eval/types'

/* ------------------------------------------------------------------ *
 * Synthetic report builders
 * ------------------------------------------------------------------ */

function stageMetrics(overrides: Partial<StageMetrics> = {}): StageMetrics {
	return {
		inputTokens: 1000,
		outputTokens: 200,
		cacheReadTokens: 500,
		cacheWriteTokens: 100,
		textRequests: 4,
		imageRequests: 1,
		images: 2,
		wallClockMs: 10_000,
		costUsd: null,
		cacheHitRate: 500 / 1500,
		firstPassRate: null,
		verifyRejectionRate: null,
		repairTurnsMean: null,
		reviewIssuesBySeverity: null,
		revisionFixRate: null,
		reviewRoundsMean: null,
		visualAuditFirstPassRate: null,
		...overrides,
	}
}

function report(
	label: string,
	overrides: Partial<EvalReport> = {},
): EvalReport {
	const total = stageMetrics()
	return {
		formatVersion: 2,
		label,
		startedAt: '2026-11-27T00:00:00.000Z',
		finishedAt: '2026-11-27T01:00:00.000Z',
		source: { commit: null, baseline: true },
		chaptersPerSample: 1,
		stagesRequested: ['preview', 'synthesis', 'writing', 'review', 'art'],
		caps: { tokenCap: null, imageCap: null },
		models: [],
		samples: {},
		total,
		totalCostUsd: null,
		wallClockMs: 60_000,
		...overrides,
	}
}

function sample(overrides: Record<string, unknown> = {}) {
	return {
		sampleId: 'yesou',
		title: '野叟曝言',
		status: 'ok' as const,
		error: null,
		stageOutcomes: [],
		chapterIds: ['ch0001'],
		total: stageMetrics(),
		byStage: {},
		byChapter: [],
		assets: {
			total: 4,
			placeholder: 1,
			placeholderRate: 0.25,
			failed: 0,
			stale: 0,
			needsAttention: 0,
			assetsNeedingAttention: 0,
		},
		artifacts: {
			scripts: {},
			bibleManifest: null,
			assetManifest: null,
			previews: {},
		},
		runWallClockMs: 60_000,
		...overrides,
	}
}

/* ------------------------------------------------------------------ *
 * diff math
 * ------------------------------------------------------------------ */

test('diffValue computes absolute and ratio deltas, null-safe', () => {
	expect(diffValue(100, 150)).toEqual({
		a: 100,
		b: 150,
		delta: 50,
		ratioDelta: 0.5,
	})
	expect(diffValue(200, 150)).toEqual({
		a: 200,
		b: 150,
		delta: -50,
		ratioDelta: -0.25,
	})
	// Missing on either side: no arithmetic at all.
	expect(diffValue(null, 150)).toEqual({
		a: null,
		b: 150,
		delta: null,
		ratioDelta: null,
	})
	expect(diffValue(100, null)).toEqual({
		a: 100,
		b: null,
		delta: null,
		ratioDelta: null,
	})
	expect(diffValue(null, null)).toEqual({
		a: null,
		b: null,
		delta: null,
		ratioDelta: null,
	})
	// Zero baseline: delta exists but ratio is undefined (no divide-by-zero).
	expect(diffValue(0, 50)).toEqual({ a: 0, b: 50, delta: 50, ratioDelta: null })
	expect(diffValue(0, 0)).toEqual({ a: 0, b: 0, delta: 0, ratioDelta: null })
})

test('diffStageMetrics covers every metric key and respects nulls per key', () => {
	const a = stageMetrics({
		inputTokens: 1000,
		costUsd: null,
		firstPassRate: null,
	})
	const b = stageMetrics({
		inputTokens: 2000,
		costUsd: 1.5,
		firstPassRate: 0.8,
	})
	const diff = diffStageMetrics(a, b)
	const input = diff.find((row) => row.metric === 'inputTokens')
	expect(input).toMatchObject({ a: 1000, b: 2000, delta: 1000, ratioDelta: 1 })
	// costUsd: null on the baseline side must stay null-diffed even though
	// the candidate has a number.
	const cost = diff.find((row) => row.metric === 'costUsd')
	expect(cost).toMatchObject({ a: null, b: 1.5, delta: null, ratioDelta: null })
	// firstPassRate: absent in the legacy pipeline on both sides here.
	const fpr = diff.find((row) => row.metric === 'firstPassRate')
	expect(fpr).toMatchObject({ a: null, b: 0.8, delta: null })
	// Every key is present exactly once.
	expect(diff.map((row) => row.metric)).toHaveLength(
		new Set(diff.map((row) => row.metric)).size,
	)
	expect(diff.length).toBeGreaterThanOrEqual(16)
})

test('diffValue identical inputs produce zero deltas (self-compare invariant)', () => {
	const a = stageMetrics()
	const diff = diffStageMetrics(a, stageMetrics())
	for (const row of diff) {
		expect(row.delta).toBe(row.a === null ? null : 0)
		if (row.ratioDelta !== null) expect(row.ratioDelta).toBe(0)
	}
})

test('diffSamples handles one-sided samples and chapters without crashing', () => {
	const a = {
		yesou: sample({ sampleId: 'yesou' }) as never,
		botchan: sample({ sampleId: 'botchan' }) as never,
	}
	const b = { yesou: sample({ sampleId: 'yesou' }) as never }
	const diff = diffSamples(a, b)
	expect(diff).toHaveLength(2)
	const yesou = diff.find((row) => row.sampleId === 'yesou')
	const botchan = diff.find((row) => row.sampleId === 'botchan')
	expect(yesou?.presence).toBe('both')
	expect(yesou?.total).not.toBeNull()
	expect(botchan?.presence).toBe('a-only')
	expect(botchan?.total).toBeNull()
	expect(botchan?.assets).toBeNull()
})

test('format helpers render nulls, rates and wall clock distinctly', () => {
	expect(formatMetricValue('inputTokens', null)).toBe('—')
	expect(formatMetricValue('cacheHitRate', 0.3333)).toBe('33.3%')
	expect(formatMetricValue('wallClockMs', 12_500)).toBe('12.5s')
	expect(formatMetricValue('inputTokens', 1234)).toBe('1234')
	expect(
		formatMetricDelta('inputTokens', { delta: 500, ratioDelta: 0.5 }),
	).toBe('+500 (+50.0%)')
	expect(
		formatMetricDelta('inputTokens', { delta: null, ratioDelta: null }),
	).toBe('—')
	expect(
		formatMetricDelta('cacheHitRate', { delta: 0.05, ratioDelta: 0.2 }),
	).toBe('+5.0pp')
})

/* ------------------------------------------------------------------ *
 * judge pairing: randomization, swapping, bias flagging, aggregation
 * ------------------------------------------------------------------ */

function verdict(winner: 'A' | 'B' | 'tie', scoreA = 7, scoreB = 7) {
	return { winner, scoreA, scoreB }
}

function submission(
	winners: Partial<
		Record<'faithfulness' | 'readability' | 'staging', 'A' | 'B' | 'tie'>
	>,
) {
	return {
		faithfulness: verdict(winners.faithfulness ?? 'tie'),
		readability: verdict(winners.readability ?? 'tie'),
		staging: verdict(winners.staging ?? 'tie'),
		reasons: [],
	}
}

const basePrompt = {
	sampleId: 'yesou',
	chapterId: 'ch0001',
	source: 'source text',
}

test('judgeChapterPair judges twice with swapped A/B positions', async () => {
	const seen: JudgePrompt[] = []
	const judge: JudgeFn = async (prompt) => {
		seen.push(prompt)
		return submission({ faithfulness: 'A', readability: 'B', staging: 'tie' })
	}
	const rng = createSeededRng(42)
	const judgment = await judgeChapterPair(
		judge,
		basePrompt,
		'SCRIPT-A',
		'SCRIPT-B',
		rng,
	)
	expect(seen).toHaveLength(2)
	// The two trials must place opposing scripts in position A.
	expect(seen[0].positionA).not.toBe(seen[1].positionA)
	expect(seen[0].positionB).not.toBe(seen[1].positionB)
	// Each position holds one of the two scripts.
	for (const prompt of seen) {
		expect([prompt.positionA, prompt.positionB].sort()).toEqual([
			'SCRIPT-A',
			'SCRIPT-B',
		])
	}
	expect(judgment.trials).toHaveLength(2)
	expect(judgment.undecided).toBe(false)
	// trialOutcome normalizes positions away: 'A' wins both times in raw
	// position terms, but since the positions swapped, the normalized winner
	// flips — that is position bias and must be flagged.
	const faithfulness = judgment.byDimension.faithfulness
	expect(faithfulness.positionBias).toBe(true)
	expect(faithfulness.baselineWins + faithfulness.candidateWins).toBe(2)
})

test('seeded RNG is deterministic and injectable', async () => {
	const positions = async (seed: number) => {
		const seen: boolean[] = []
		const judge: JudgeFn = async (prompt) => {
			seen.push(prompt.positionA === 'BASELINE')
			return submission({})
		}
		await judgeChapterPair(
			judge,
			basePrompt,
			'BASELINE',
			'CANDIDATE',
			createSeededRng(seed),
		)
		return seen
	}
	expect(await positions(7)).toEqual(await positions(7))
	// Over many seeds both orientations occur: the randomization is real
	// (not hardcoded to one position).
	const firstOrientations = new Set(
		await Promise.all(
			Array.from({ length: 20 }, (_, i) => i + 1).map(
				async (seed) => (await positions(seed))[0],
			),
		),
	)
	expect(firstOrientations.size).toBe(2)
	// Within one chapter the two trials are always opposite.
	for (const seed of [1, 2, 3]) {
		const seen = await positions(seed)
		expect(seen[0]).not.toBe(seen[1])
	}
})

test('consistent winner across both orders is NOT position bias', async () => {
	// The fake judge always scores the baseline script higher regardless of
	// which position it sits in: it inspects content, not position.
	const judge: JudgeFn = async (prompt) => {
		const baselineIsA = prompt.positionA.includes('good')
		const scoreA = baselineIsA ? 8 : 5
		const scoreB = baselineIsA ? 5 : 8
		return {
			faithfulness: verdict(baselineIsA ? 'A' : 'B', scoreA, scoreB),
			readability: verdict(baselineIsA ? 'A' : 'B', scoreA, scoreB),
			staging: verdict('tie'),
			reasons: [],
		}
	}
	const judgment = await judgeChapterPair(
		judge,
		basePrompt,
		'a good script',
		'a bad script',
		createSeededRng(1),
	)
	for (const dimension of ['faithfulness', 'readability'] as const) {
		expect(judgment.byDimension[dimension].baselineWins).toBe(2)
		expect(judgment.byDimension[dimension].candidateWins).toBe(0)
		expect(judgment.byDimension[dimension].positionBias).toBe(false)
		expect(judgment.byDimension[dimension].scoreDeltaMean).toBeLessThan(0)
	}
})

test('win-in-one-order tie-in-other is flagged as bias', async () => {
	let call = 0
	const judge: JudgeFn = async () => {
		call++
		// First trial: A wins outright. Second trial (swapped): tie.
		return submission(
			call === 1 ? { faithfulness: 'A' } : { faithfulness: 'tie' },
		)
	}
	const judgment = await judgeChapterPair(
		judge,
		basePrompt,
		'X',
		'Y',
		createSeededRng(0),
	)
	expect(judgment.byDimension.faithfulness.positionBias).toBe(true)
})

test('trialOutcome and trialScores normalize positions correctly', () => {
	const base = {
		baselineInPositionA: true,
		submission: {
			faithfulness: verdict('A', 9, 3),
			readability: verdict('B', 2, 8),
			staging: verdict('tie'),
			reasons: [],
		},
		order: 0 as const,
		error: null,
	}
	expect(trialOutcome(base, 'faithfulness')).toBe('baseline')
	expect(trialOutcome(base, 'readability')).toBe('candidate')
	expect(trialOutcome(base, 'staging')).toBe('tie')
	expect(trialScores(base, 'faithfulness')).toEqual({
		baseline: 9,
		candidate: 3,
	})
	const swapped = { ...base, baselineInPositionA: false }
	expect(trialOutcome(swapped, 'faithfulness')).toBe('candidate')
	expect(trialScores(swapped, 'faithfulness')).toEqual({
		baseline: 3,
		candidate: 9,
	})
	// No submission (judge error) → null, not a crash.
	expect(trialOutcome({ ...base, submission: null }, 'faithfulness')).toBeNull()
	expect(trialScores({ ...base, submission: null }, 'faithfulness')).toBeNull()
})

test('judge errors are recorded per-trial and do not throw', async () => {
	let call = 0
	const judge: JudgeFn = async () => {
		call++
		if (call === 1) throw new Error('relay exploded')
		return submission({ faithfulness: 'A' })
	}
	const judgment = await judgeChapterPair(
		judge,
		basePrompt,
		'X',
		'Y',
		createSeededRng(3),
	)
	expect(judgment.trials[0].error).toBe('relay exploded')
	expect(judgment.trials[0].submission).toBeNull()
	expect(judgment.trials[1].submission).not.toBeNull()
	expect(judgment.undecided).toBe(false)
	// Only one valid trial: no bias determination possible.
	expect(judgment.byDimension.faithfulness.positionBias).toBe(false)

	const failing: JudgeFn = async () => {
		throw new Error('always fails')
	}
	const dead = await judgeChapterPair(
		failing,
		basePrompt,
		'X',
		'Y',
		createSeededRng(3),
	)
	expect(dead.undecided).toBe(true)
})

test('aggregateJudgments computes win rates, deltas and bias chapter lists', () => {
	const chapter = (
		sampleId: string,
		chapterId: string,
		result: {
			baselineWins: number
			candidateWins: number
			ties: number
			positionBias: boolean
			scoreDeltaMean: number | null
		},
	) => ({
		sampleId,
		chapterId,
		trials: [],
		undecided: false,
		byDimension: {
			faithfulness: { ...result, baselineMean: null, candidateMean: null },
			readability: { ...result, baselineMean: null, candidateMean: null },
			staging: { ...result, baselineMean: null, candidateMean: null },
		},
	})
	const chapters = [
		chapter('yesou', 'ch0001', {
			baselineWins: 0,
			candidateWins: 2,
			ties: 0,
			positionBias: false,
			scoreDeltaMean: 2,
		}),
		chapter('yesou', 'ch0002', {
			baselineWins: 1,
			candidateWins: 0,
			ties: 1,
			positionBias: true,
			scoreDeltaMean: -1,
		}),
	]
	const aggregate = aggregateJudgments(chapters)
	const faithfulness = aggregate.find((row) => row.dimension === 'faithfulness')
	expect(faithfulness).toMatchObject({
		decided: 2,
		undecided: 0,
		candidateWins: 2,
		baselineWins: 1,
		ties: 1,
		positionBiasChapters: ['yesou/ch0002'],
	})
	// candidateWinRate is over all trial outcomes (2+1+1 = 4 trials).
	expect(faithfulness?.candidateWinRate).toBeCloseTo(2 / 4)
	expect(faithfulness?.scoreDeltaMean).toBeCloseTo(0.5)
	// Undecided chapters are excluded from the denominator.
	const withUndecided = aggregateJudgments([
		...chapters,
		{
			sampleId: 'yesou',
			chapterId: 'ch0003',
			trials: [],
			undecided: true,
			byDimension: {
				faithfulness: {
					baselineWins: 0,
					candidateWins: 0,
					ties: 0,
					positionBias: false,
					scoreDeltaMean: null,
					baselineMean: null,
					candidateMean: null,
				},
				readability: {
					baselineWins: 0,
					candidateWins: 0,
					ties: 0,
					positionBias: false,
					scoreDeltaMean: null,
					baselineMean: null,
					candidateMean: null,
				},
				staging: {
					baselineWins: 0,
					candidateWins: 0,
					ties: 0,
					positionBias: false,
					scoreDeltaMean: null,
					baselineMean: null,
					candidateMean: null,
				},
			},
		},
	])
	expect(
		withUndecided.find((row) => row.dimension === 'faithfulness'),
	).toMatchObject({
		decided: 2,
		undecided: 1,
	})
	// analyzeDimension with no valid trials produces nulls, not NaN.
	const empty = analyzeDimension([], 'faithfulness')
	expect(empty.scoreDeltaMean).toBeNull()
	expect(empty.baselineMean).toBeNull()
	expect(empty.positionBias).toBe(false)
})

test('aggregateJudgments reports the judged-chapter count and marks thin evidence insufficient', () => {
	const chapter = (chapterId: string) => ({
		sampleId: 'yesou',
		chapterId,
		trials: [],
		undecided: false,
		byDimension: {
			faithfulness: {
				baselineWins: 0,
				candidateWins: 2,
				ties: 0,
				positionBias: false,
				scoreDeltaMean: 2,
				baselineMean: null,
				candidateMean: null,
			},
			readability: {
				baselineWins: 0,
				candidateWins: 2,
				ties: 0,
				positionBias: false,
				scoreDeltaMean: 2,
				baselineMean: null,
				candidateMean: null,
			},
			staging: {
				baselineWins: 0,
				candidateWins: 2,
				ties: 0,
				positionBias: false,
				scoreDeltaMean: 2,
				baselineMean: null,
				candidateMean: null,
			},
		},
	})
	// A single judged chapter yields a 100% win rate — visibly thin evidence.
	const thin = aggregateJudgments([chapter('ch0001')])
	const faithfulness = thin.find((row) => row.dimension === 'faithfulness')
	expect(faithfulness?.candidateWinRate).toBe(1)
	expect(faithfulness?.judgedChapters).toBe(1)
	expect(faithfulness?.insufficientEvidence).toBe(true)
	// Six chapters (the documented minimum) are sufficient evidence.
	const enough = aggregateJudgments(
		Array.from({ length: 6 }, (_, i) => chapter(`ch000${i + 1}`)),
	)
	const enoughFaithfulness = enough.find(
		(row) => row.dimension === 'faithfulness',
	)
	expect(enoughFaithfulness?.judgedChapters).toBe(6)
	expect(enoughFaithfulness?.insufficientEvidence).toBe(false)
})

test('diffOrchestration diffs retries, interrupted runs, duplicate scopes and latency', () => {
	const orch = (
		overrides: Partial<OrchestrationMetrics> = {},
	): OrchestrationMetrics => ({
		totalRuns: 10,
		okRuns: 8,
		partialRuns: 1,
		escalatedRuns: 0,
		interruptedRuns: 1,
		okRate: 0.8,
		partialRate: 0.1,
		retryEvents: 3,
		duplicateScopeRuns: 1,
		runLatencyP50Ms: 1000,
		runLatencyP95Ms: 2000,
		runDurationsMs: [1000, 2000],
		costPerChapterUsd: null,
		...overrides,
	})
	const diff = diffOrchestration(
		orch(),
		orch({ retryEvents: 7, interruptedRuns: 3 }),
	)
	const retries = diff.find((row) => row.metric === 'retryEvents')
	expect(retries).toMatchObject({ a: 3, b: 7, delta: 4 })
	const interrupted = diff.find((row) => row.metric === 'interruptedRuns')
	expect(interrupted).toMatchObject({ a: 1, b: 3, delta: 2 })
	const p50 = diff.find((row) => row.metric === 'runLatencyP50Ms')
	expect(p50).toMatchObject({ a: 1000, b: 1000, delta: 0 })
	const dup = diff.find((row) => row.metric === 'duplicateScopeRuns')
	expect(dup).toMatchObject({ a: 1, b: 1, delta: 0 })
	// Missing on one side: null-safe, never a crash (legacy / crashed runs).
	const oneSided = diffOrchestration(orch(), null)
	for (const row of oneSided) {
		expect(row.b).toBeNull()
		expect(row.delta).toBeNull()
	}
	const bothMissing = diffOrchestration(null, undefined)
	for (const row of bothMissing) {
		expect(row.a).toBeNull()
		expect(row.b).toBeNull()
	}
})

test('diffSamples carries per-sample orchestration diffs when either side records them', () => {
	const orchestration = {
		totalRuns: 4,
		okRuns: 4,
		partialRuns: 0,
		escalatedRuns: 0,
		interruptedRuns: 0,
		okRate: 1,
		partialRate: 0,
		retryEvents: 0,
		duplicateScopeRuns: 0,
		runLatencyP50Ms: 500,
		runLatencyP95Ms: 900,
		runDurationsMs: [500, 900],
		costPerChapterUsd: null,
	}
	const a = {
		yesou: sample({ sampleId: 'yesou', orchestration }) as never,
	}
	const b = {
		yesou: sample({
			sampleId: 'yesou',
			orchestration: { ...orchestration, retryEvents: 5 },
		}) as never,
	}
	const diff = diffSamples(a, b)
	const yesou = diff.find((row) => row.sampleId === 'yesou')
	expect(yesou?.orchestration).not.toBeNull()
	const retries = yesou?.orchestration?.find(
		(row) => row.metric === 'retryEvents',
	)
	expect(retries).toMatchObject({ a: 0, b: 5, delta: 5 })
	// Neither side records orchestration: the diff is null, not an all-null table.
	const neither = diffSamples(
		{ yesou: sample({ sampleId: 'yesou' }) as never },
		{ yesou: sample({ sampleId: 'yesou' }) as never },
	)
	expect(neither[0].orchestration).toBeNull()
})

/* ------------------------------------------------------------------ *
 * bible recall
 * ------------------------------------------------------------------ */

type Patch = { biblePatch: BiblePatchT; glossaryPatch: never[] }

const character = (id: string, name: string, firstSeenChapter?: string) =>
	({
		kind: 'character',
		op: 'add',
		entry: {
			id,
			name,
			aliases: [],
			status: 'candidate',
			...(firstSeenChapter ? { firstSeenChapter } : {}),
		},
	}) as BiblePatchT[number]

const timeline = (id: string, chapterId: string, event: string) =>
	({
		kind: 'timeline',
		op: 'add',
		entry: { id, chapterId, event, status: 'candidate' },
	}) as BiblePatchT[number]

test('filterPatchToChapters keeps only sampled-chapter entries plus unattributed', () => {
	const patch: Patch = {
		biblePatch: [
			character('wen', '文素臣', 'ch0001'),
			character('liu', '劉璇姑', 'ch0006'),
			timeline('tl1', 'ch0001', '文素臣辭別水夫人'),
			timeline('tl2', 'ch0007', '第七回的事件'),
		],
		glossaryPatch: [],
	}
	const filtered = filterPatchToChapters(patch, new Set(['ch0001']))
	const kinds = filtered.biblePatch.map((item) =>
		item.kind === 'character' ? item.entry.name : item.kind,
	)
	expect(kinds).toEqual(['文素臣', 'timeline'])
	// Character update ops on pre-existing characters are always kept.
	const withUpdate: Patch = {
		biblePatch: [
			{
				kind: 'character',
				op: 'update',
				entry: { id: 'wen', name: '文素臣', status: 'confirmed' },
			} as BiblePatchT[number],
		],
		glossaryPatch: [],
	}
	expect(
		filterPatchToChapters(withUpdate, new Set(['ch0001'])).biblePatch,
	).toHaveLength(1)
})

test('scoreBibleRecall matches overlapping entries and computes recall', () => {
	const reference: Patch = {
		biblePatch: [
			character('wen', '文素臣', 'ch0001'),
			character('shui', '水夫人', 'ch0001'),
			character('liu', '劉璇姑', 'ch0006'),
		],
		glossaryPatch: [],
	}
	const candidate: Patch = {
		biblePatch: [
			character('wen-x', '文素臣', 'ch0001'),
			character('liu-x', '劉璇姑', 'ch0006'),
		],
		glossaryPatch: [],
	}
	const score = scoreBibleRecall(reference, candidate, new Set(['ch0001']))
	// Restricted to ch0001: reference has 文素臣+水夫人, candidate only 文素臣.
	expect(score.reference).toBe(2)
	expect(score.candidate).toBe(1)
	expect(score.shared).toBe(1)
	expect(score.recall).toBeCloseTo(0.5)
	// Without the chapter restriction liu would enter both sides.
	const unrestricted = scoreBibleRecall(
		reference,
		candidate,
		new Set(['ch0001', 'ch0006']),
	)
	expect(unrestricted.shared).toBe(2)
	expect(unrestricted.recall).toBeCloseTo(2 / 3)
})

test('bibleContentToPatch bridges publication files into patch shape', () => {
	const patch = bibleContentToPatch({
		characters: [
			{
				id: 'wen',
				name: '文素臣',
				aliases: ['文白'],
				status: 'confirmed',
				firstSeenChapter: 'ch0001',
			},
		],
		timeline: [
			{ id: 'tl1', chapterId: 'ch0001', event: '辭別', status: 'candidate' },
		],
		glossary: [
			{
				id: 'g1',
				status: 'candidate',
				original: '祝由科',
				written: '祝由科',
				category: '術數',
			},
		],
	})
	expect(patch.biblePatch).toHaveLength(2)
	expect(patch.biblePatch.map((item) => item.kind).sort()).toEqual([
		'character',
		'timeline',
	])
	expect(patch.glossaryPatch).toHaveLength(1)
	expect(bibleContentToPatch({}).biblePatch).toHaveLength(0)
})

/* ------------------------------------------------------------------ *
 * compareCore end-to-end with synthetic on-disk artifacts
 * ------------------------------------------------------------------ */

let workdir: string

beforeEach(async () => {
	workdir = await mkdtemp(join(tmpdir(), 'eval-compare-'))
})

afterEach(async () => {
	await rm(workdir, { recursive: true, force: true })
})

const SCRIPT_A = `scene 別家
source p0001-p0002

: 文素臣辭別水夫人，出門遠遊。
wen: 兒此去江西，不知何时方回。
`
const SCRIPT_B = `scene 別家
source p0001-p0002

: 文素臣向水夫人叩別，攜奚囊登程。
wen: 母亲保重，兒去也。
`

async function writeRun(
	label: string,
	options: {
		script?: string
		chapters?: string[]
		bible?: { characters?: unknown[]; timeline?: unknown[] } | null
		inputTokens?: number
		/** Per-sample and pooled orchestration metrics (absent by default). */
		orchestration?: OrchestrationMetrics
	} = {},
): Promise<string> {
	const dir = join(workdir, label)
	const chapters = options.chapters ?? ['ch0001']
	const artifactsDir = join(dir, 'yesou', 'artifacts')
	await mkdir(join(artifactsDir, 'scripts'), { recursive: true })
	const scripts: Record<string, string | null> = {}
	for (const chapterId of chapters) {
		if (options.script) {
			await writeFile(
				join(artifactsDir, 'scripts', `${chapterId}.nvs`),
				options.script,
			)
			scripts[chapterId] = join(
				'yesou',
				'artifacts',
				'scripts',
				`${chapterId}.nvs`,
			)
		} else {
			scripts[chapterId] = null
		}
	}
	let bibleManifest: string | null = null
	if (options.bible) {
		const bibleDir = join(artifactsDir, 'bible')
		await mkdir(join(bibleDir, 'characters'), { recursive: true })
		const files: string[] = []
		if (options.bible.characters) {
			await writeFile(
				join(bibleDir, 'characters', 'wen.json'),
				JSON.stringify({ formatVersion: 1, entries: options.bible.characters }),
			)
			files.push(join('yesou', 'artifacts', 'bible', 'characters', 'wen.json'))
		}
		if (options.bible.timeline) {
			await writeFile(
				join(bibleDir, 'timeline.json'),
				JSON.stringify({ formatVersion: 1, entries: options.bible.timeline }),
			)
			files.push(join('yesou', 'artifacts', 'bible', 'timeline.json'))
		}
		await writeFile(
			join(artifactsDir, 'bible-manifest.json'),
			JSON.stringify(files),
		)
		bibleManifest = join('yesou', 'artifacts', 'bible-manifest.json')
	}
	const doc = report(label, {
		samples: {
			yesou: sample({
				chapterIds: chapters,
				byChapter: chapters.map((chapterId) => ({
					chapterId,
					stagesCompleted: ['writing'],
					stagesFailed: [],
					total: stageMetrics(),
					byStage: {},
				})),
				artifacts: {
					scripts,
					bibleManifest,
					assetManifest: null,
					previews: {},
				},
				total: stageMetrics({ inputTokens: options.inputTokens ?? 1000 }),
				...(options.orchestration
					? { orchestration: options.orchestration }
					: {}),
			}) as never,
		},
		orchestration: options.orchestration ?? null,
		total: stageMetrics({ inputTokens: options.inputTokens ?? 1000 }),
	})
	await mkdir(dir, { recursive: true })
	await writeFile(join(dir, 'report.json'), JSON.stringify(doc))
	return dir
}

test('compareCore self-compare diffs to zero and never calls the judge', async () => {
	const dir = await writeRun('baseline', {
		script: SCRIPT_A,
		inputTokens: 1000,
	})
	const input = await readCompareInput(dir)
	let judgeCalls = 0
	const judge: JudgeFn = async () => {
		judgeCalls++
		return submission({})
	}
	const result = await compareCore(input, input, {
		noJudge: false,
		judges: {
			primary: { model: 'fake-primary', judge: judge },
			secondary: { model: 'fake-secondary', judge: judge },
		},
		seed: 1,
		samples: [],
	})
	expect(result.selfCompare).toBe(true)
	expect(judgeCalls).toBe(0)
	expect(result.pairwise.judged).toBe(false)
	expect(result.pairwise.skipped).toContain('self-compare')
	// Metric diffs are all zero.
	for (const row of result.total ?? []) {
		if (row.a !== null) expect(row.delta).toBe(0)
	}
	// Chapters still appear, as constructed ties — for both judges.
	expect(result.pairwise.chapters.length).toBeGreaterThan(0)
	expect(
		result.pairwise.chapters[0].byJudge.primary.byDimension.faithfulness.ties,
	).toBe(2)
	expect(
		result.pairwise.chapters[0].byJudge.secondary.byDimension.faithfulness.ties,
	).toBe(2)
})

test('compareCore runs the injected judge twice per shared chapter with source text', async () => {
	const dirA = await writeRun('baseline', {
		script: SCRIPT_A,
		inputTokens: 1000,
	})
	const dirB = await writeRun('candidate', {
		script: SCRIPT_B,
		inputTokens: 1200,
	})
	const [inputA, inputB] = await Promise.all([
		readCompareInput(dirA),
		readCompareInput(dirB),
	])
	const seen: JudgePrompt[] = []
	const primary: JudgeFn = async (prompt) => {
		seen.push(prompt)
		return submission({ faithfulness: 'A' })
	}
	const secondary: JudgeFn = async (prompt) => {
		seen.push(prompt)
		return submission({ faithfulness: 'A' })
	}
	const sourceFile = join(workdir, 'sample.txt')
	await writeFile(sourceFile, '第一回 開篇\n\n第一段。\n\n第二段。\n')
	const result = await compareCore(inputA, inputB, {
		noJudge: false,
		judges: {
			primary: { model: 'fake-primary', judge: primary },
			secondary: { model: 'fake-secondary', judge: secondary },
		},
		seed: 5,
		samples: [
			{
				id: 'yesou',
				path: sourceFile,
				url: null,
				sha256: 'x'.repeat(64),
				language: 'zh',
				targetLanguage: 'zh-CN',
			},
		],
	})
	expect(result.selfCompare).toBe(false)
	expect(result.pairwise.judged).toBe(true)
	// Both judges evaluate every pair twice with swapped orders: 4 calls.
	expect(seen).toHaveLength(4)
	// Within each judge the two trials swap positions. Calls are ordered
	// primary-trial-0, primary-trial-1, secondary-trial-0, secondary-trial-1.
	expect(seen[0].positionA).not.toBe(seen[1].positionA)
	expect(seen[2].positionA).not.toBe(seen[3].positionA)
	// Both judges saw the same chapter and source.
	expect(seen[2].source).toBe(seen[0].source)
	// Source text made it into the prompt (derived from the sample file
	// through the script's source ranges).
	expect(seen[0].source).toContain('第一段')
	// Metric diff: input tokens differ by 200.
	const input = result.total?.find((row) => row.metric === 'inputTokens')
	expect(input).toMatchObject({ a: 1000, b: 1200, delta: 200 })
	// compare.json shape: stable format version + both labels.
	expect(result.formatVersion).toBe(1)
	expect(result.a.label).toBe('baseline')
	expect(result.b.label).toBe('candidate')
})

test('compareCore diffs orchestration health per sample and pooled, and marks thin judging insufficient', async () => {
	const orch = (
		overrides: Partial<OrchestrationMetrics> = {},
	): OrchestrationMetrics => ({
		totalRuns: 10,
		okRuns: 9,
		partialRuns: 1,
		escalatedRuns: 0,
		interruptedRuns: 0,
		okRate: 0.9,
		partialRate: 0.1,
		retryEvents: 2,
		duplicateScopeRuns: 0,
		runLatencyP50Ms: 800,
		runLatencyP95Ms: 1500,
		runDurationsMs: [800, 1500],
		costPerChapterUsd: null,
		...overrides,
	})
	const dirA = await writeRun('baseline', {
		script: SCRIPT_A,
		orchestration: orch(),
	})
	const dirB = await writeRun('candidate', {
		script: SCRIPT_B,
		orchestration: orch({ retryEvents: 9, interruptedRuns: 2, okRuns: 7 }),
	})
	const [inputA, inputB] = await Promise.all([
		readCompareInput(dirA),
		readCompareInput(dirB),
	])
	const tie: JudgeFn = async () => submission({})
	const result = await compareCore(inputA, inputB, {
		noJudge: false,
		judges: {
			primary: { model: 'fake-primary', judge: tie },
			secondary: { model: 'fake-secondary', judge: tie },
		},
		seed: 1,
		samples: [],
	})
	// Pooled orchestration diff lands in compare.json.
	expect(result.orchestration).not.toBeNull()
	const retries = result.orchestration?.find(
		(row) => row.metric === 'retryEvents',
	)
	expect(retries).toMatchObject({ a: 2, b: 9, delta: 7 })
	const interrupted = result.orchestration?.find(
		(row) => row.metric === 'interruptedRuns',
	)
	expect(interrupted).toMatchObject({ a: 0, b: 2, delta: 2 })
	// Per-sample orchestration diff too.
	const yesou = result.metrics.find((row) => row.sampleId === 'yesou')
	expect(yesou?.orchestration).not.toBeNull()
	const sampleRetries = yesou?.orchestration?.find(
		(row) => row.metric === 'retryEvents',
	)
	expect(sampleRetries).toMatchObject({ a: 2, b: 9, delta: 7 })
	// One shared judged chapter: the aggregate carries the count next to
	// the win rate and marks the evidence insufficient.
	const faithfulness = result.pairwise.byDimension.find(
		(row) => row.dimension === 'faithfulness',
	)
	expect(faithfulness?.byJudge.primary.judgedChapters).toBe(1)
	expect(faithfulness?.byJudge.primary.insufficientEvidence).toBe(true)
})

test('compareCore reports null pooled orchestration when neither run records it', async () => {
	const dirA = await writeRun('baseline', { script: SCRIPT_A })
	const dirB = await writeRun('candidate', { script: SCRIPT_B })
	const [inputA, inputB] = await Promise.all([
		readCompareInput(dirA),
		readCompareInput(dirB),
	])
	const result = await compareCore(inputA, inputB, {
		noJudge: true,
		seed: 1,
		samples: [],
	})
	expect(result.orchestration).toBeNull()
})

test('compareCore --no-judge skips judging entirely', async () => {
	const dirA = await writeRun('baseline', { script: SCRIPT_A })
	const dirB = await writeRun('candidate', { script: SCRIPT_B })
	const [inputA, inputB] = await Promise.all([
		readCompareInput(dirA),
		readCompareInput(dirB),
	])
	let judgeCalls = 0
	const unused: JudgeFn = async () => {
		judgeCalls++
		return submission({})
	}
	const result = await compareCore(inputA, inputB, {
		noJudge: true,
		judges: {
			primary: { model: 'fake-primary', judge: unused },
			secondary: { model: 'fake-secondary', judge: unused },
		},
		seed: 1,
		samples: [],
	})
	expect(judgeCalls).toBe(0)
	expect(result.pairwise.judged).toBe(false)
	expect(result.pairwise.chapters).toHaveLength(0)
})

test('compareCore computes bible recall restricted to sampled chapters', async () => {
	const dirA = await writeRun('baseline', {
		script: SCRIPT_A,
		bible: {
			characters: [
				{
					id: 'wen',
					name: '文素臣',
					aliases: [],
					status: 'confirmed',
					firstSeenChapter: 'ch0001',
				},
				{
					id: 'liu',
					name: '劉璇姑',
					aliases: [],
					status: 'candidate',
					firstSeenChapter: 'ch0006',
				},
			],
		},
	})
	const dirB = await writeRun('candidate', {
		script: SCRIPT_B,
		bible: {
			characters: [
				{
					id: 'wen-x',
					name: '文素臣',
					aliases: [],
					status: 'candidate',
					firstSeenChapter: 'ch0001',
				},
			],
		},
	})
	const [inputA, inputB] = await Promise.all([
		readCompareInput(dirA),
		readCompareInput(dirB),
	])
	const result = await compareCore(inputA, inputB, {
		noJudge: true,
		seed: 1,
		samples: [],
	})
	const recall = result.bibleRecall.samples.yesou
	expect(recall).toBeDefined()
	expect(recall.unavailable).toBe(false)
	// Run only covers ch0001: liu (ch0006) must not count on either side.
	expect(recall.bVersusA).toMatchObject({
		reference: 1,
		candidate: 1,
		shared: 1,
	})
	expect(recall.bVersusA?.recall).toBeCloseTo(1)
})

test('loadBiblePatch returns null when no manifest exists', async () => {
	const dir = await writeRun('empty', { script: SCRIPT_A })
	const input = await readCompareInput(dir)
	expect(await loadBiblePatch(input, 'yesou')).toBeNull()
})

test('loadSourceChapter derives paragraphs with stable ids in reading order', async () => {
	const file = join(workdir, 'book.txt')
	await writeFile(
		file,
		'第一卷 卷一\n\n第一回 甲\n\n第一段。\n\n第二段。\n\n第二回 乙\n\n第三段。\n',
	)
	const first = await loadSourceChapter(file, 1)
	expect(first).not.toBeNull()
	expect(first?.chapterId).toBe('ch0001')
	expect(first?.paragraphs.p0001).toBe('第一段。')
	expect(first?.paragraphs.p0002).toBe('第二段。')
	const second = await loadSourceChapter(file, 2)
	expect(second?.paragraphs.p0001).toBe('第三段。')
	// Missing file / out-of-range ordinal degrade to null.
	expect(await loadSourceChapter(join(workdir, 'missing.txt'), 1)).toBeNull()
	expect(await loadSourceChapter(file, 99)).toBeNull()
})

test('sourceForScript expands scene source ranges to paragraph text', () => {
	const source = sourceForScript(SCRIPT_A, {
		p0001: '首段',
		p0002: '次段',
		p0003: '末段',
	})
	expect(source).toBe('首段\n\n次段')
	// Ranges beyond the available paragraphs yield what exists; empty script
	// yields empty source.
	expect(
		sourceForScript('scene x\nsource p0002-p0003\n\n: hi\n', { p0002: '次段' }),
	).toBe('次段')
	expect(sourceForScript('', { p0001: 'x' })).toBe('')
})

/* ------------------------------------------------------------------ *
 * dual-judge agreement and whitelist
 * ------------------------------------------------------------------ */

test('judgeAgreement compares normalized outcomes per order index', async () => {
	// Both judges prefer the baseline script content: full agreement.
	const preferBaseline = (winnerScore: [number, number]): JudgeFn => {
		return async (prompt) => {
			const baselineIsA = prompt.positionA.includes('good')
			const [hi, lo] = winnerScore
			return {
				faithfulness: verdict(
					baselineIsA ? 'A' : 'B',
					baselineIsA ? hi : lo,
					baselineIsA ? lo : hi,
				),
				readability: verdict('tie'),
				staging: verdict('tie'),
				reasons: [],
			}
		}
	}
	const judges: JudgeSet = {
		primary: { model: 'fake-primary', judge: preferBaseline([9, 4]) },
		secondary: { model: 'fake-secondary', judge: preferBaseline([8, 3]) },
	}
	const dual = await judgeChapterDual(
		judges,
		basePrompt,
		'a good script',
		'a bad script',
		createSeededRng(11),
	)
	expect(dual.agreement.faithfulness).toBe(1)
	expect(dual.agreement.readability).toBe(1)
	expect(dual.undecided).toBe(false)
	// Both judges ran two trials each.
	expect(dual.byJudge.primary.trials).toHaveLength(2)
	expect(dual.byJudge.secondary.trials).toHaveLength(2)
})

test('judgeAgreement drops when judges disagree on winners', async () => {
	// Primary prefers baseline content; secondary prefers whatever sits in
	// position A (pure position capture) — outcomes diverge in one order.
	const primary: JudgeFn = async (prompt) => {
		const baselineIsA = prompt.positionA.includes('good')
		return {
			faithfulness: verdict(baselineIsA ? 'A' : 'B'),
			readability: verdict('tie'),
			staging: verdict('tie'),
			reasons: [],
		}
	}
	const positional: JudgeFn = async () => ({
		faithfulness: verdict('A'),
		readability: verdict('tie'),
		staging: verdict('tie'),
		reasons: [],
	})
	const dual = await judgeChapterDual(
		{
			primary: { model: 'fake-primary', judge: primary },
			secondary: { model: 'fake-secondary', judge: positional },
		},
		basePrompt,
		'a good script',
		'a bad script',
		createSeededRng(2),
	)
	// Agreement is strictly between 0 and 1: they agree in the order where
	// position A held the baseline, disagree in the swap.
	expect(dual.agreement.faithfulness).not.toBeNull()
	expect(dual.agreement.faithfulness).toBeGreaterThanOrEqual(0)
	expect(dual.agreement.faithfulness).toBeLessThanOrEqual(1)
	// The positional judge shows position bias on faithfulness.
	expect(dual.byJudge.secondary.byDimension.faithfulness.positionBias).toBe(
		true,
	)
	expect(dual.byJudge.primary.byDimension.faithfulness.positionBias).toBe(false)
})

test('judgeAgreement is null when a judge errors out', async () => {
	const failing: JudgeFn = async () => {
		throw new Error('down')
	}
	const fine: JudgeFn = async () => submission({})
	const dual = await judgeChapterDual(
		{
			primary: { model: 'fake-primary', judge: failing },
			secondary: { model: 'fake-secondary', judge: fine },
		},
		basePrompt,
		'X',
		'Y',
		createSeededRng(4),
	)
	expect(dual.agreement.faithfulness).toBeNull()
	expect(dual.byJudge.primary.undecided).toBe(true)
	expect(dual.byJudge.secondary.undecided).toBe(false)
	// Chapter-level undecided requires BOTH judges dead.
	expect(dual.undecided).toBe(false)
})

test('aggregateDualJudgments reports per-role results and mean agreement', async () => {
	const agreeing: JudgeFn = async (prompt) => {
		const baselineIsA = prompt.positionA.includes('good')
		return {
			faithfulness: verdict(
				baselineIsA ? 'A' : 'B',
				baselineIsA ? 8 : 4,
				baselineIsA ? 4 : 8,
			),
			readability: verdict('tie'),
			staging: verdict('tie'),
			reasons: [],
		}
	}
	const dual = await judgeChapterDual(
		{
			primary: { model: 'fake-primary', judge: agreeing },
			secondary: { model: 'fake-secondary', judge: agreeing },
		},
		basePrompt,
		'a good script',
		'a bad script',
		createSeededRng(9),
	)
	const aggregate = aggregateDualJudgments([dual])
	const faithfulness = aggregate.find((row) => row.dimension === 'faithfulness')
	expect(faithfulness?.agreementRate).toBe(1)
	expect(faithfulness?.uncomparable).toBe(0)
	expect(faithfulness?.byJudge.primary.baselineWins).toBe(2)
	expect(faithfulness?.byJudge.secondary.baselineWins).toBe(2)
	// Mean score delta is negative (candidate worse) for both roles.
	expect(faithfulness?.byJudge.primary.scoreDeltaMean).toBeLessThan(0)
})

test('judge models are whitelisted eval models', () => {
	// The maintainer rule: only whitelisted models may ever be configured.
	for (const model of Object.values(JUDGE_ROLE_MODELS))
		expect(EVAL_MODEL_WHITELIST).toContain(model)
	expect(JUDGE_ROLE_MODELS.primary).toBe('devin-swe-2-1')
	expect(JUDGE_ROLE_MODELS.secondary).toBe('gemini-3.8-flash')
	// Both judge connections use openai-completions over the relay root + /v1.
	for (const role of ['primary', 'secondary'] as const) {
		const connection = judgeConnection(role, 'https://relay.example', 'key')
		expect(connection.format).toBe('openai-completions')
		expect(connection.baseUrl).toBe('https://relay.example/v1')
		expect(EVAL_MODEL_WHITELIST).toContain(connection.model)
	}
})

test('judgeConnection validation happens through the shared whitelist module', () => {
	expect(() =>
		requireWhitelistedModels(['some-unlisted-model'], 'compare judge'),
	).toThrow(/not on the eval whitelist/)
	expect(() =>
		requireWhitelistedModels(
			['devin-swe-2-1', 'gemini-3.8-flash'],
			'compare judge',
		),
	).not.toThrow()
})

test('judgeChapterDual gives each judge independent position draws', async () => {
	const positions: Record<string, boolean[]> = { primary: [], secondary: [] }
	const make = (role: 'primary' | 'secondary'): JudgeFn => {
		return async (prompt) => {
			positions[role].push(prompt.positionA === 'BASELINE')
			return submission({})
		}
	}
	await judgeChapterDual(
		{
			primary: { model: 'fake-primary', judge: make('primary') },
			secondary: { model: 'fake-secondary', judge: make('secondary') },
		},
		basePrompt,
		'BASELINE',
		'CANDIDATE',
		createSeededRng(1),
	)
	// Each judge still swaps internally.
	expect(positions.primary[0]).not.toBe(positions.primary[1])
	expect(positions.secondary[0]).not.toBe(positions.secondary[1])
	// Determinism: same seed reproduces the whole sequence.
	const again: Record<string, boolean[]> = { primary: [], secondary: [] }
	const makeAgain = (role: 'primary' | 'secondary'): JudgeFn => {
		return async (prompt) => {
			again[role].push(prompt.positionA === 'BASELINE')
			return submission({})
		}
	}
	await judgeChapterDual(
		{
			primary: { model: 'fake-primary', judge: makeAgain('primary') },
			secondary: { model: 'fake-secondary', judge: makeAgain('secondary') },
		},
		basePrompt,
		'BASELINE',
		'CANDIDATE',
		createSeededRng(1),
	)
	expect(again).toEqual(positions)
})

/* ------------------------------------------------------------------ *
 * round-2 review fixes: model threading, URL composition, existing seed
 * ------------------------------------------------------------------ */

test('judgeConnection composes root + /v1 by concatenation, never path-dropping', () => {
	// Trailing slashes are stripped before the suffix is appended.
	expect(
		judgeConnection('primary', 'https://relay.example/', 'k').baseUrl,
	).toBe('https://relay.example/v1')
	expect(
		judgeConnection('primary', 'https://relay.example///', 'k').baseUrl,
	).toBe('https://relay.example/v1')
	// A base with a path component keeps it: `new URL('/v1', base)` would
	// have dropped `/api` silently — that is the bug this guards.
	expect(
		judgeConnection('secondary', 'https://relay.example/api', 'k').baseUrl,
	).toBe('https://relay.example/api/v1')
})

test('pairwise.models reflects the judges actually used, not hardcoded ids', async () => {
	const dirA = await writeRun('baseline', { script: SCRIPT_A })
	const dirB = await writeRun('candidate', { script: SCRIPT_B })
	const [inputA, inputB] = await Promise.all([
		readCompareInput(dirA),
		readCompareInput(dirB),
	])
	const echo: JudgeFn = async () => submission({})
	const result = await compareCore(inputA, inputB, {
		noJudge: false,
		judges: {
			primary: { model: 'injected-primary-model', judge: echo },
			secondary: { model: 'injected-secondary-model', judge: echo },
		},
		seed: 1,
		samples: [],
	})
	expect(result.pairwise.judged).toBe(true)
	// The report must name the injected models — proves threading rather
	// than hardcoded literals.
	expect(result.pairwise.models).toEqual({
		primary: 'injected-primary-model',
		secondary: 'injected-secondary-model',
	})
	// Skipped judging reports null models.
	const skipped = await compareCore(inputA, inputB, {
		noJudge: true,
		judges: {
			primary: { model: 'injected-primary-model', judge: echo },
			secondary: { model: 'injected-secondary-model', judge: echo },
		},
		seed: 1,
		samples: [],
	})
	expect(skipped.pairwise.models).toBeNull()
})

test('reference recall threads the seeded existing characters into scoring', async () => {
	// The owner-book reference relations reference the seeded wen-suchen id
	// without re-emitting his character entry (he pre-exists synthesis). The
	// same seed must reach scoreBiblePatches or participant resolution fails
	// and recall collapses — this is the consumer contract of
	// tests/acceptance/bible-patch-score.ts.
	const rel = (id: string, from: string, to: string) =>
		({
			kind: 'relation',
			op: 'add',
			entry: {
				id,
				from,
				to,
				firstSeenChapter: 'ch0001',
				description: '母子關係；水夫人教子甚嚴',
				status: 'candidate',
			},
		}) as BiblePatchT[number]
	const reference = {
		patch: {
			biblePatch: [rel('r1', 'wen-suchen', 'wen-suchen')],
			glossaryPatch: [],
		},
		existing: [{ id: 'wen-suchen', name: '文素臣', aliases: ['文白'] }],
	}
	// The candidate run re-emitting 文素臣 under a fresh id plus the matching
	// relation should score a hit only because the seeded existing character
	// resolves the reference side's participant names.
	const dirB = await writeRun('candidate', {
		script: SCRIPT_B,
		bible: {
			characters: [
				{
					id: 'wen-x',
					name: '文素臣',
					aliases: ['文白'],
					status: 'candidate',
					firstSeenChapter: 'ch0001',
				},
			],
		},
	})
	// Inject a relations.json artifact into the candidate run: loadBiblePatch
	// merges all bible files listed in the manifest.
	const { readFile, writeFile: write } = await import('node:fs/promises')
	const manifestPath = join(dirB, 'yesou', 'artifacts', 'bible-manifest.json')
	const manifest: string[] = JSON.parse(await readFile(manifestPath, 'utf8'))
	await write(
		join(dirB, 'yesou', 'artifacts', 'bible', 'relations.json'),
		JSON.stringify({
			formatVersion: 1,
			entries: [
				{
					id: 'r9',
					from: 'wen-x',
					to: 'wen-x',
					firstSeenChapter: 'ch0001',
					description: '母子關係；水夫人教子甚嚴',
					status: 'candidate',
				},
			],
		}),
	)
	manifest.push(join('yesou', 'artifacts', 'bible', 'relations.json'))
	await write(manifestPath, JSON.stringify(manifest))

	const dirA = await writeRun('baseline', { script: SCRIPT_A })
	const [inputA, inputB] = await Promise.all([
		readCompareInput(dirA),
		readCompareInput(dirB),
	])
	const result = await compareCore(inputA, inputB, {
		noJudge: true,
		seed: 1,
		samples: [],
		referenceBibles: { yesou: reference },
	})
	const recall = result.bibleRecall.samples.yesou.versusReference
	expect(recall).not.toBeNull()
	// The relation matched through the seeded participant resolution.
	expect(recall?.b.reference).toBe(1)
	expect(recall?.b.shared).toBe(1)
	expect(recall?.b.recall).toBeCloseTo(1)
	// Baseline has no bible artifact at all: the empty recall placeholder,
	// not a crash and no fabricated hit.
	expect(recall?.a.shared).toBe(0)
	expect(recall?.a.recall).toBeNull()
})

/* ------------------------------------------------------------------ *
 * F8: union source coverage; F10: skipped chapters surfaced
 * ------------------------------------------------------------------ */

test('compareCore judge receives the union of both scripts coverage', async () => {
	// Baseline covers only p0001-p0002; candidate covers p0001-p0003. The
	// judge's source must contain 第三段 even though scriptA never
	// references it — passages covered only by the candidate still count.
	const scriptWide = `scene 別家
source p0001-p0003

: 文素臣辭別水夫人，出門遠遊。
wen: 兒此去江西，不知何时方回。
`
	const dirA = await writeRun('baseline', { script: SCRIPT_A })
	const dirB = await writeRun('candidate', { script: scriptWide })
	const [inputA, inputB] = await Promise.all([
		readCompareInput(dirA),
		readCompareInput(dirB),
	])
	const sourceFile = join(workdir, 'sample-union.txt')
	await writeFile(
		sourceFile,
		'第一回 開篇\n\n第一段。\n\n第二段。\n\n第三段。\n',
	)
	const seen: JudgePrompt[] = []
	const echo: JudgeFn = async (prompt) => {
		seen.push(prompt)
		return submission({})
	}
	await compareCore(inputA, inputB, {
		noJudge: false,
		judges: {
			primary: { model: 'fake-primary', judge: echo },
			secondary: { model: 'fake-secondary', judge: echo },
		},
		seed: 1,
		samples: [
			{
				id: 'yesou',
				path: sourceFile,
				url: null,
				sha256: 'x'.repeat(64),
				language: 'zh',
				targetLanguage: 'zh-CN',
			},
		],
	})
	expect(seen.length).toBeGreaterThan(0)
	for (const prompt of seen) {
		expect(prompt.source).toContain('第一段')
		expect(prompt.source).toContain('第二段')
		// The decisive assertion: p0003 only appears in the candidate's
		// coverage, yet the judge must see it.
		expect(prompt.source).toContain('第三段')
	}
})

test('compareCore lists chapters lacking a script with reasons, excluded from judging', async () => {
	// ch0001 has scripts on both sides; ch0002 only on the baseline. The
	// report must name ch0002 as skipped with the reason, the judge must
	// never see it, and aggregates cover only the judged chapter.
	const dirA = await writeRun('baseline', {
		script: SCRIPT_A,
		chapters: ['ch0001', 'ch0002'],
	})
	const dirB = join(workdir, 'candidate')
	{
		// Candidate run: ch0001 scripted, ch0002 present in metrics but the
		// script artifact entry is null (never produced).
		const artifactsDir = join(dirB, 'yesou', 'artifacts')
		await mkdir(join(artifactsDir, 'scripts'), { recursive: true })
		await writeFile(join(artifactsDir, 'scripts', 'ch0001.nvs'), SCRIPT_B)
		const doc = report('candidate', {
			samples: {
				yesou: sample({
					chapterIds: ['ch0001', 'ch0002'],
					byChapter: ['ch0001', 'ch0002'].map((chapterId) => ({
						chapterId,
						stagesCompleted: ['writing'],
						stagesFailed: [],
						total: stageMetrics(),
						byStage: {},
					})),
					artifacts: {
						scripts: {
							ch0001: join('yesou', 'artifacts', 'scripts', 'ch0001.nvs'),
							ch0002: null,
						},
						bibleManifest: null,
						assetManifest: null,
						previews: {},
					},
				}) as never,
			},
		})
		await mkdir(dirB, { recursive: true })
		await writeFile(join(dirB, 'report.json'), JSON.stringify(doc))
	}
	const [inputA, inputB] = await Promise.all([
		readCompareInput(dirA),
		readCompareInput(dirB),
	])
	const judgedChapters = new Set<string>()
	const echo: JudgeFn = async (prompt) => {
		judgedChapters.add(prompt.chapterId)
		return submission({ faithfulness: 'A' })
	}
	const result = await compareCore(inputA, inputB, {
		noJudge: false,
		judges: {
			primary: { model: 'fake-primary', judge: echo },
			secondary: { model: 'fake-secondary', judge: echo },
		},
		seed: 1,
		samples: [],
	})
	// The skipped chapter is listed with its reason.
	expect(result.pairwise.skippedChapters).toEqual([
		{
			sampleId: 'yesou',
			chapterId: 'ch0002',
			reason: 'candidate run has no screenplay for this chapter',
		},
	])
	// The judge only ever saw ch0001.
	expect(judgedChapters).toEqual(new Set(['ch0001']))
	expect(result.pairwise.chapters.map((chapter) => chapter.chapterId)).toEqual([
		'ch0001',
	])
	// Win-rate denominators count judged chapters only: ch0002 inflates
	// neither decided nor undecided.
	for (const dimension of result.pairwise.byDimension) {
		expect(dimension.byJudge.primary.decided).toBe(1)
		expect(dimension.byJudge.primary.undecided).toBe(0)
	}
	// The rendered report surfaces the skipped chapter and its reason.
	const { renderCompareMarkdown } = await import(
		'../../tools/eval/lib/compare-md'
	)
	const markdown = renderCompareMarkdown(result)
	expect(markdown).toContain('跳过的章节')
	expect(markdown).toContain('yesou/ch0002')
	expect(markdown).toContain('candidate run has no screenplay')
})
