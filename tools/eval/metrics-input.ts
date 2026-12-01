/**
 * Input types for metric collection: what the run driver observes of one
 * finished sample run and what `collectMetrics` needs to assemble a
 * report. Kept separate so the driver never has to import the collection
 * implementation.
 */
import type {
	EvalCaps,
	EvalModelConfig,
	EvalStage,
	StageOutcome,
} from './types'

/* ------------------------------------------------------------------ *
 * Input
 * ------------------------------------------------------------------ */

/** One finished sample run, as observed by the driver. */
export type CollectSample = {
	/** Sample id matching samples.json. */
	sampleId: string
	/** Absolute path of the project directory (contains project.db). */
	projectDir: string
	/** Work id inside the project. */
	workId: string
	/** Volume id inside the project. */
	volumeId: string
	/** Chapter ids that entered production, in order. */
	chapterIds: string[]
	/** Per-stage outcomes observed by the driver. */
	stageOutcomes: StageOutcome[]
	/** Wall clock of the sample run (import to last stage end), ms. */
	runWallClockMs: number
	/** Work title as imported. */
	title: string
}

export type CollectInput = {
	/** `--label` value. */
	label: string
	/** Run output directory; report.json and artifact copies land here. */
	outDir: string
	/** ISO timestamp when the run started. */
	startedAt: string
	/** Chapters per sample (`--chapters`). */
	chaptersPerSample: number
	/** Stages requested via `--stages`. */
	stagesRequested: EvalStage[]
	/** Caps in force during the run. */
	caps: EvalCaps
	/** Model configuration in force during the run. */
	models: EvalModelConfig[]
	/** Git commit of the evaluated code, when known. */
	commit: string | null
	/** True when the evaluated tree is the unmodified baseline. */
	baseline: boolean
	/** One entry per imported sample. */
	samples: CollectSample[]
	/**
	 * Samples whose driver crashed before producing a project. Each becomes
	 * a `status: 'crashed'` report entry with zeroed metrics so the report
	 * never silently omits a sample that was supposed to run.
	 */
	crashed?: readonly { sampleId: string; error: string }[]
	/** ISO timestamp for report finalization; defaults to now. */
	finishedAt?: string
}
