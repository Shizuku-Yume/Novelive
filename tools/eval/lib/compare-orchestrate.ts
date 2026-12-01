/**
 * Orchestration core of `pnpm eval compare`: given two run output
 * directories (each with a report.json and artifact copies), compute the
 * full comparison — metric diffs, pairwise screenplay judgments, bible
 * recall — and return the compare.json document. File-system access lives
 * here; the math lives in compare-diff/compare-judge/compare-bible.
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
	Character,
	ForeshadowingEntry,
	GlossaryPatch,
	Location,
	Relation,
	Style,
	TimelineEntry,
} from '@novelive/format/model'
import { parseScript } from '@novelive/format/script'
import { isFsError } from '../../../packages/creator/src/fs-error'
import { parseTxt } from '../../../packages/creator/src/import/txt'
import type {
	ChapterPreview,
	CompareInput,
	EvalReport,
	SampleDefinition,
} from '../types'
import {
	type BibleRecallScore,
	bibleContentToPatch,
	type Patch,
	scoreBibleRecall,
} from './compare-bible'
import {
	diffOrchestration,
	diffSamples,
	diffStageMetrics,
	type MetricDiff,
	type OrchestrationDiff,
	type SampleDiff,
} from './compare-diff'
import {
	aggregateDualJudgments,
	createSeededRng,
	type DualChapterJudgment,
	type DualDimensionAggregate,
	type JudgeSet,
	judgeChapterDual,
} from './compare-judge'

export type CompareOptions = {
	/** Skip the pairwise screenplay judging entirely. */
	noJudge: boolean
	/**
	 * Judge implementations for both roles. The CLI passes the relay-backed
	 * judges; tests inject fakes. Required unless noJudge or self-compare.
	 */
	judges?: JudgeSet
	/** Seed for the A/B position randomization. */
	seed: number
	/**
	 * Sample definitions (tools/eval/samples.json) used to locate original
	 * source text for judging. Samples missing here or on disk degrade
	 * gracefully: their chapters are judged without source text.
	 */
	samples: readonly SampleDefinition[]
	/**
	 * Reference bible patch sets keyed by sample id, for recall scoring
	 * against a fixed reference (e.g. the yesou owner-book consensus)
	 * instead of baseline-vs-candidate. Optional. Each entry carries the
	 * pre-existing confirmed characters the reference was produced against
	 * (the `existing` argument of scoreBiblePatches): the yesou owner-book
	 * reference treats 文素臣 as an update of a seeded confirmed entry, and
	 * without that seed the update-op entries cannot match anything.
	 */
	referenceBibles?: Record<
		string,
		{
			patch: Patch
			existing: readonly Pick<
				Character,
				'id' | 'name' | 'originalName' | 'aliases'
			>[]
		}
	>
	/** Home directory for `~` expansion of sample paths. */
	home?: string
}

/** One chapter skipped during pairwise judging, with the reason. */
export type SkippedChapter = {
	sampleId: string
	chapterId: string
	reason: string
}
export type PairwiseReport = {
	/** False when judging was skipped (--no-judge or self-compare). */
	judged: boolean
	/** Human-readable reason when judged is false. */
	skipped: string | null
	/** Model id per judge role; null when judging was skipped. */
	models: Record<'primary' | 'secondary', string> | null
	seed: number
	chapters: DualChapterJudgment[]
	byDimension: DualDimensionAggregate[]
	/**
	 * Chapters present on both sides but not judged, each with the reason.
	 * Win rates and aggregates cover only the chapters in `chapters` —
	 * skipped chapters never enter a denominator.
	 */
	skippedChapters: SkippedChapter[]
}

export type SampleRecall = {
	/** Chapters the recall was restricted to. */
	chapterIds: string[]
	/** Recall against the fixed reference, when one exists. */
	versusReference: { a: BibleRecallScore; b: BibleRecallScore } | null
	/** Baseline-as-reference recall of the candidate. */
	bVersusA: BibleRecallScore | null
	/** Candidate-as-reference recall of the baseline. */
	aVersusB: BibleRecallScore | null
	/** True when neither side had any bible artifact. */
	unavailable: boolean
}

export type CompareReport = {
	formatVersion: 1
	/** Labels and directories of the two compared runs. */
	a: { label: string; dir: string }
	b: { label: string; dir: string }
	/** True when both inputs resolve to the same run (self-compare smoke). */
	selfCompare: boolean
	startedAt: string
	finishedAt: string
	/** Per-sample metric diffs. */
	metrics: SampleDiff[]
	/** Whole-run total diff. */
	total: MetricDiff[] | null
	/**
	 * Pooled orchestration-health diff across all samples of each run
	 * (retries, interrupted runs, duplicate scopes, latency percentiles,
	 * per-chapter cost); null when neither run recorded orchestration.
	 */
	orchestration: OrchestrationDiff[] | null
	pairwise: PairwiseReport
	bibleRecall: { samples: Record<string, SampleRecall> }
}

/** Raw inputs after reading report.json from one run directory. */
export async function readCompareInput(dir: string): Promise<CompareInput> {
	const report: unknown = JSON.parse(
		await readFile(join(dir, 'report.json'), 'utf8'),
	)
	return { dir, report: report as EvalReport }
}

function expandHome(path: string, home: string) {
	return path.startsWith('~/') ? join(home, path.slice(2)) : path
}

/**
 * Source text of one chapter as paragraph id → text, derived from the
 * original sample file through the same parseTxt the importer uses. The
 * paragraph ids (p0001…) match because both derive from the same chapter
 * split. `chapterOrdinal` is 1-based in volume reading order. Returns null
 * when the sample file is missing or has fewer chapters.
 */
export async function loadSourceChapter(
	samplePath: string,
	chapterOrdinal: number,
): Promise<{ chapterId: string; paragraphs: Record<string, string> } | null> {
	let text: string
	try {
		text = await readFile(samplePath, 'utf8')
	} catch (error) {
		if (isFsError(error, 'ENOENT')) return null
		throw error
	}
	const structure = parseTxt(text)
	const chapters = structure.volumes.flatMap((volume) => volume.chapters)
	const chapter = chapters[chapterOrdinal - 1]
	if (!chapter) return null
	return {
		chapterId: chapter.chapterId,
		paragraphs: Object.fromEntries(
			chapter.paragraphs.map((paragraph) => [paragraph.id, paragraph.text]),
		),
	}
}

function paragraphOrdinal(id: string) {
	const numeric = /^p(\d+)$/.exec(id)
	return numeric ? Number(numeric[1]) : null
}

/** Source text covered by a screenplay, given the chapter's paragraphs. */
export function sourceForScript(
	script: string,
	paragraphs: Record<string, string>,
): string {
	const { scenes } = parseScript(script)
	const parts: string[] = []
	for (const scene of scenes) {
		const from = paragraphOrdinal(scene.source.from)
		const to = paragraphOrdinal(scene.source.to)
		if (from === null || to === null) continue
		for (let i = from; i <= to; i++) {
			const id = `p${String(i).padStart(4, '0')}`
			const text = paragraphs[id]
			if (text !== undefined) parts.push(text)
		}
	}
	return parts.join('\n\n')
}

/**
 * Union of the source coverage of two screenplays: every paragraph either
 * script references, in reading order, deduplicated. The pairwise judge
 * must see a passage even when only one of the two adaptations covers it.
 */
export function unionSource(
	scriptA: string,
	scriptB: string,
	paragraphs: Record<string, string>,
): string {
	const ordinals = new Set<number>()
	for (const script of [scriptA, scriptB]) {
		const { scenes } = parseScript(script)
		for (const scene of scenes) {
			const from = paragraphOrdinal(scene.source.from)
			const to = paragraphOrdinal(scene.source.to)
			if (from === null || to === null) continue
			for (let i = from; i <= to; i++) ordinals.add(i)
		}
	}
	const parts: string[] = []
	for (const ordinal of [...ordinals].sort((a, b) => a - b)) {
		const id = `p${String(ordinal).padStart(4, '0')}`
		const text = paragraphs[id]
		if (text !== undefined) parts.push(text)
	}
	return parts.join('\n\n')
}

/**
 * Loads the bible artifact copies of one run for one sample into the patch
 * shape. Reads every file listed in the bible manifest; merges all scopes
 * (series/volume/work). Returns null when no bible artifacts exist.
 */
export async function loadBiblePatch(
	input: CompareInput,
	sampleId: string,
): Promise<Patch | null> {
	const artifacts = input.report.samples[sampleId]?.artifacts
	if (!artifacts?.bibleManifest) return null
	let manifest: unknown
	try {
		manifest = JSON.parse(
			await readFile(join(input.dir, artifacts.bibleManifest), 'utf8'),
		)
	} catch (error) {
		if (isFsError(error, 'ENOENT')) return null
		throw error
	}
	if (!Array.isArray(manifest)) return null
	const collected = {
		characters: [] as Character[],
		locations: [] as Location[],
		relations: [] as Relation[],
		timeline: [] as TimelineEntry[],
		foreshadowing: [] as ForeshadowingEntry[],
		styles: [] as Style[],
		glossary: [] as GlossaryPatch,
	}
	for (const relative of manifest) {
		if (typeof relative !== 'string') continue
		let parsed: unknown
		try {
			parsed = JSON.parse(await readFile(join(input.dir, relative), 'utf8'))
		} catch (error) {
			if (isFsError(error, 'ENOENT')) continue
			throw error
		}
		if (
			parsed === null ||
			typeof parsed !== 'object' ||
			!('entries' in parsed) ||
			!Array.isArray(parsed.entries)
		)
			continue
		const entries = parsed.entries as unknown[]
		const file = relative.replaceAll('\\', '/')
		if (/bible\/characters\/[^/]+\.json$/.test(file))
			collected.characters.push(...(entries as Character[]))
		else if (/bible\/locations\/[^/]+\.json$/.test(file))
			collected.locations.push(...(entries as Location[]))
		else if (/bible\/relations\.json$/.test(file))
			collected.relations.push(...(entries as Relation[]))
		else if (/bible\/timeline\.json$/.test(file))
			collected.timeline.push(...(entries as TimelineEntry[]))
		else if (/bible\/foreshadowing\.json$/.test(file))
			collected.foreshadowing.push(...(entries as ForeshadowingEntry[]))
		else if (/bible\/style\.json$/.test(file))
			collected.styles.push(...(entries as Style[]))
		else if (/glossary\.json$/.test(file))
			collected.glossary.push(...(entries as GlossaryPatch))
	}
	if (
		collected.characters.length === 0 &&
		collected.locations.length === 0 &&
		collected.relations.length === 0 &&
		collected.timeline.length === 0 &&
		collected.foreshadowing.length === 0 &&
		collected.styles.length === 0 &&
		collected.glossary.length === 0
	)
		return null
	return bibleContentToPatch(collected)
}

/**
 * Loads the preview artifact of one chapter. Returns null when the run has
 * no preview artifact for the chapter. A missing file is corrupt input and
 * propagates as an error.
 */
export async function loadPreview(
	input: CompareInput,
	sampleId: string,
	chapterId: string,
): Promise<ChapterPreview | null> {
	const artifacts = input.report.samples[sampleId]?.artifacts
	const relative = artifacts?.previews[chapterId]
	if (!relative) return null
	return JSON.parse(
		await readFile(join(input.dir, relative), 'utf8'),
	) as ChapterPreview
}

/**
 * Screenplay text of one chapter from the artifact copies, or null when
 * the chapter has no script artifact or the artifact file is absent.
 * readFile errors other than ENOENT (permissions, invalid JSON in
 * neighboring reads) propagate.
 */
export async function loadScript(
	input: CompareInput,
	sampleId: string,
	chapterId: string,
): Promise<string | null> {
	const artifacts = input.report.samples[sampleId]?.artifacts
	const relative = artifacts?.scripts[chapterId]
	if (!relative) return null
	try {
		return await readFile(join(input.dir, relative), 'utf8')
	} catch (error) {
		if (isFsError(error, 'ENOENT')) return null
		throw error
	}
}

function emptyRecall(): BibleRecallScore {
	return {
		reference: 0,
		candidate: 0,
		shared: 0,
		referenceOnly: 0,
		candidateOnly: 0,
		f1: 0,
		recall: null,
	}
}

/** Tie-shaped judgment for self-compare chapters, no model involved. */
function selfTieJudgment(
	sampleId: string,
	chapterId: string,
): DualChapterJudgment {
	const dimension = {
		baselineWins: 0,
		candidateWins: 0,
		ties: 2,
		scoreDeltaMean: 0,
		baselineMean: null,
		candidateMean: null,
		positionBias: false,
	}
	const single = {
		sampleId,
		chapterId,
		trials: [],
		byDimension: {
			faithfulness: { ...dimension },
			readability: { ...dimension },
			staging: { ...dimension },
		},
		undecided: false,
	}
	return {
		sampleId,
		chapterId,
		byJudge: {
			primary: { ...single, byDimension: { ...single.byDimension } },
			secondary: { ...single, byDimension: { ...single.byDimension } },
		},
		agreement: { faithfulness: null, readability: null, staging: null },
		undecided: false,
	}
}

/**
 * Full comparison pipeline. The only effects are file reads of the two
 * input directories plus whatever the injected `judge` function does.
 */
export async function compareCore(
	inputA: CompareInput,
	inputB: CompareInput,
	options: CompareOptions,
): Promise<CompareReport> {
	const startedAt = new Date().toISOString()
	const selfCompare = inputA.dir === inputB.dir
	const metrics = diffSamples(inputA.report.samples, inputB.report.samples)
	const total = diffStageMetrics(inputA.report.total, inputB.report.total)

	/* ---------------- pairwise screenplay judging ---------------- */
	const chapters: DualChapterJudgment[] = []
	const skippedChapters: SkippedChapter[] = []
	let judged = true
	let skipped: string | null = null
	if (options.noJudge) {
		judged = false
		skipped = '--no-judge'
	} else if (selfCompare) {
		judged = false
		skipped =
			'self-compare: identical runs, every pair is a tie by construction'
	} else if (!options.judges) {
		throw new Error('compareCore requires judge functions unless --no-judge')
	}
	const rng = createSeededRng(options.seed)
	if (!options.noJudge) {
		for (const sample of metrics) {
			if (sample.presence !== 'both') continue
			const sampleDef = options.samples.find((s) => s.id === sample.sampleId)
			const home = options.home ?? process.env.HOME ?? ''
			for (const chapter of sample.byChapter) {
				if (chapter.presence !== 'both') continue
				const [scriptA, scriptB] = await Promise.all([
					loadScript(inputA, sample.sampleId, chapter.chapterId),
					loadScript(inputB, sample.sampleId, chapter.chapterId),
				])
				if (!scriptA || !scriptB) {
					skippedChapters.push({
						sampleId: sample.sampleId,
						chapterId: chapter.chapterId,
						reason: !scriptA
							? !scriptB
								? 'neither run has a screenplay for this chapter'
								: 'baseline run has no screenplay for this chapter'
							: 'candidate run has no screenplay for this chapter',
					})
					continue
				}
				if (!judged) {
					chapters.push(selfTieJudgment(sample.sampleId, chapter.chapterId))
					continue
				}
				// Source text: derive from the original sample file using the
				// chapter's ordinal position within the sample's chapter list.
				// The judge receives the UNION of both scripts' source coverage,
				// so a passage only one adaptation covers is still visible.
				let source = ''
				if (sampleDef) {
					const sampleReport = inputA.report.samples[sample.sampleId]
					const ordinal =
						(sampleReport?.chapterIds.indexOf(chapter.chapterId) ?? -1) + 1
					if (ordinal > 0) {
						const loaded = await loadSourceChapter(
							expandHome(sampleDef.path, home),
							ordinal,
						)
						if (loaded)
							source = unionSource(scriptA, scriptB, loaded.paragraphs)
					}
				}
				const judgment = await judgeChapterDual(
					options.judges as JudgeSet,
					{ sampleId: sample.sampleId, chapterId: chapter.chapterId, source },
					scriptA,
					scriptB,
					rng,
				)
				chapters.push(judgment)
			}
		}
	}

	/* ---------------- bible recall ---------------- */
	const recallSamples: Record<string, SampleRecall> = {}
	for (const sample of metrics) {
		const report =
			inputA.report.samples[sample.sampleId] ??
			inputB.report.samples[sample.sampleId]
		const chapterIds = new Set(report?.chapterIds ?? [])
		const [patchA, patchB] = await Promise.all([
			sample.presence !== 'b-only'
				? loadBiblePatch(inputA, sample.sampleId)
				: null,
			sample.presence !== 'a-only'
				? loadBiblePatch(inputB, sample.sampleId)
				: null,
		])
		const reference = options.referenceBibles?.[sample.sampleId]
		// Baseline-vs-candidate scoring uses no pre-existing characters: eval
		// runs start from empty projects. Reference scoring uses the seed the
		// reference itself was produced against (see CompareOptions).
		const noExisting: readonly Pick<
			Character,
			'id' | 'name' | 'originalName' | 'aliases'
		>[] = []
		recallSamples[sample.sampleId] = {
			chapterIds: [...chapterIds],
			versusReference: reference
				? {
						a: patchA
							? scoreBibleRecall(
									reference.patch,
									patchA,
									chapterIds,
									reference.existing,
								)
							: emptyRecall(),
						b: patchB
							? scoreBibleRecall(
									reference.patch,
									patchB,
									chapterIds,
									reference.existing,
								)
							: emptyRecall(),
					}
				: null,
			bVersusA:
				patchA && patchB
					? scoreBibleRecall(patchA, patchB, chapterIds, noExisting)
					: null,
			aVersusB:
				patchA && patchB
					? scoreBibleRecall(patchB, patchA, chapterIds, noExisting)
					: null,
			unavailable: !patchA && !patchB,
		}
	}

	return {
		formatVersion: 1,
		a: { label: inputA.report.label, dir: inputA.dir },
		b: { label: inputB.report.label, dir: inputB.dir },
		selfCompare,
		startedAt,
		finishedAt: new Date().toISOString(),
		metrics,
		total,
		orchestration:
			inputA.report.orchestration == null && inputB.report.orchestration == null
				? null
				: diffOrchestration(
						inputA.report.orchestration,
						inputB.report.orchestration,
					),
		pairwise: {
			judged,
			skipped,
			models:
				judged && options.judges
					? {
							primary: options.judges.primary.model,
							secondary: options.judges.secondary.model,
						}
					: null,
			seed: options.seed,
			chapters,
			skippedChapters,
			byDimension: aggregateDualJudgments(chapters),
		},
		bibleRecall: { samples: recallSamples },
	}
}
