/**
 * In-process eval driver: imports one sample book into a temporary project,
 * writes the spec §5 model configuration, and drives the production pipeline
 * through the same command registry the desktop UI uses — no Electron, no
 * message-port transport. Stage outcomes (including failures) are observed
 * from `production.get` snapshots and handed to the metric collector; a
 * failure never throws the run away, it is recorded and the run continues
 * with the remaining samples.
 *
 * Pipeline driving (spec §5):
 *   truncate source (optional) → import.file → import.revise with
 *   autoFinalize: true (the visual workbench replacement for confirm
 *   point 1 — preparation finalizes every card itself and chapter
 *   production starts unattended) → production.get polling
 *   → produce N chapters → production.continue at the first-chapter
 *   confirmation → wait until the requested stages complete for every
 *   requested chapter → production.stop.
 *
 * `--source-chapters` is implemented by pre-truncating the source text with
 * the creator's own `parseTxt` structure detection: `import.revise` cannot
 * drop volumes (the layout invariant forbids it), so the truncated copy is
 * what gets imported — chapter detection in the import then sees exactly
 * the same headings the truncation measured.
 */
import { randomBytes } from 'node:crypto'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectFiles } from '@novelive/format/model'
import { createAesGcmCipher } from '../../../packages/creator/src/config'
import type {
	Command,
	CommandInput,
	CommandOutput,
	ProductionSnapshot,
} from '../../../packages/creator/src/contract'
import {
	headingRules,
	parseTxt,
} from '../../../packages/creator/src/import/txt/structure'
import {
	type CreatorRuntime,
	createCreatorRuntime,
} from '../../../packages/creator/src/runtime'
import { synthesisFiles } from '../../../packages/creator/src/synthesis'
import type { RunBudget as CreatorRunBudget } from '../../../packages/creator/src/usage/spend'
import type { CollectSample } from '../metrics'
import type {
	EvalModelConfig,
	EvalStage,
	ReportStage,
	SampleDefinition,
	StageOutcome,
} from '../types'
import { EVAL_STAGES } from '../types'
import { applyRunBudget, type EvalBudget } from './driver-budget'
import { writeEvalModelConfig } from './driver-config'
import type { RelayCredentials } from './driver-env'
import { verifySampleFile } from './driver-samples'

export type DriverOptions = {
	/** Chapters to produce per sample (`--chapters`). */
	chapters: number
	/** Requested stages in pipeline order (`--stages`). */
	stages: readonly EvalStage[]
	/** Validated run budget; passed explicitly to the creator runtime. */
	budget: EvalBudget
	/** Optional precomputed creator RunBudget (e.g. cross-sample remaining caps). */
	runBudget?: CreatorRunBudget
	/** Relay credentials loaded read-only from .env.local. */
	relay: RelayCredentials
	/** Import only the first N source chapters (`--source-chapters`). */
	sourceChapters?: number
	/** Poll interval for snapshot watching, ms. */
	pollIntervalMs?: number
	/** Overall per-sample watchdog, ms. Defaults to 6 hours. */
	sampleTimeoutMs?: number
	/** Root for temp dirs; defaults to os tmpdir. */
	tempRoot?: string
	/** Receives one line of driver progress per state transition. */
	log?: (line: string) => void
}

export type SampleRunResult = {
	collect: CollectSample
	models: EvalModelConfig[]
	/** Temp dirs retained until the metric collector has read them. */
	projectDir: string
	dataDir: string
	cleanup(): Promise<void>
}

/* ------------------------------------------------------------------ *
 * Stage truncation geometry
 * ------------------------------------------------------------------ */

/**
 * The pipeline order of chapter-level report stages. preview/synthesis are
 * preparation stages (they always run as a pair inside `prepareVolume`);
 * writing/review/art are per-chapter scheduler steps (`stage`+`draw` both
 * count as art).
 */

const CHAPTER_STAGE_ORDER = ['writing', 'review', 'art'] as const
type ChapterStage = (typeof CHAPTER_STAGE_ORDER)[number]

/** The last chapter-level stage the run must reach; null when the run
 *  truncates after preparation (preview/synthesis only). */
function targetChapterStage(stages: readonly EvalStage[]): ChapterStage | null {
	let target: ChapterStage | null = null
	for (const stage of CHAPTER_STAGE_ORDER)
		if (stages.includes(stage)) target = stage
	return target
}

/** Snapshot steps that prove a chapter finished the writing step. */
const PAST_WRITE: Record<string, true> = {
	review: true,
	stage: true,
	draw: true,
}
/** Snapshot steps that prove a chapter finished the review step. */
const PAST_REVIEW: Record<string, true> = { stage: true, draw: true }

function chapterPassed(
	chapter: ProductionSnapshot['chapters'][number],
	stage: ChapterStage,
): boolean {
	if (chapter.status === 'published') return true
	if (chapter.status !== 'producing') return false
	if (stage === 'writing') return PAST_WRITE[chapter.step] === true
	if (stage === 'review') return PAST_REVIEW[chapter.step] === true
	// art is only finished once the chapter is fully published (draw included).
	return false
}

function chapterStageOfStep(
	step: 'write' | 'review' | 'stage' | 'draw',
): ChapterStage {
	if (step === 'write') return 'writing'
	if (step === 'review') return 'review'
	return 'art'
}

/* ------------------------------------------------------------------ *
 * Source pre-truncation
 * ------------------------------------------------------------------ */

/**
 * Writes a copy of the source containing only the first `count` chapters,
 * using the creator's own structure detection so chapter boundaries match
 * what the import wizard will see. Returns the path to use for import —
 * the original when no truncation is needed.
 */
async function truncateSource(
	sourcePath: string,
	count: number,
	directory: string,
): Promise<{ path: string; truncated: boolean }> {
	const text = (await readFile(sourcePath, 'utf8'))
		.replace(/^﻿/, '')
		.replace(/\r\n?/g, '\n')
	const structure = parseTxt(text)
	const chapters = structure.volumes
		.flatMap((volume) => volume.chapters)
		.sort((a, b) => a.line - b.line)
	if (chapters.length <= count) return { path: sourcePath, truncated: false }
	const cut = chapters[count]
	// Chapter lines are 1-based; everything before the (count+1)-th chapter
	// heading stays. A volume/part heading immediately above the cut (blank
	// lines aside) opens the dropped volume — keeping it would make parseTxt
	// yield a trailing volume with no chapters — so strip it together with
	// the blank lines above it.
	const lines = text.split('\n')
	const kept = lines.slice(0, cut.line - 1)
	const volumeHeading = headingRules
		.filter((rule) => rule.kind === 'volume' && rule.enable)
		.map((rule) => rule.pattern)
	const isVolumeHeading = (line: string) => {
		const title = line.trim()
		return (
			title.length <= 100 &&
			volumeHeading.some((pattern) => {
				pattern.lastIndex = 0
				return pattern.test(title)
			})
		)
	}
	let end = kept.length
	while (end > 0 && kept[end - 1].trim() === '') end--
	if (end > 0 && isVolumeHeading(kept[end - 1])) {
		end--
		while (end > 0 && kept[end - 1].trim() === '') end--
	}
	const path = join(directory, 'source-truncated.txt')
	await writeFile(
		path,
		`${kept.slice(0, end).join('\n').replace(/\n+$/, '')}\n`,
	)
	return { path, truncated: true }
}

/* ------------------------------------------------------------------ *
 * The sample driver
 * ------------------------------------------------------------------ */

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	const { promise, resolve, reject } = Promise.withResolvers<void>()
	const timer = setTimeout(() => {
		signal.removeEventListener('abort', onAbort)
		resolve()
	}, ms)
	const onAbort = () => {
		clearTimeout(timer)
		reject(new Error('eval sample watchdog expired'))
	}
	signal.addEventListener('abort', onAbort, { once: true })
	return promise
}

export async function runSample(
	sample: SampleDefinition,
	options: DriverOptions,
): Promise<SampleRunResult> {
	const startedAt = Date.now()
	const log = options.log ?? (() => {})
	const pollMs = options.pollIntervalMs ?? 2_000
	const timeoutMs = options.sampleTimeoutMs ?? 6 * 60 * 60 * 1_000
	const tempRoot = options.tempRoot ?? tmpdir()
	const dataDir = await mkdtemp(join(tempRoot, `agrt-eval-${sample.id}-data-`))
	const projectsRoot = await mkdtemp(
		join(tempRoot, `agrt-eval-${sample.id}-projects-`),
	)

	let projectDir = ''
	let workId = ''
	let title = sample.id
	let targetChapters: string[] = []
	const stageOutcomes: StageOutcome[] = []
	const outcome = (
		stage: ReportStage,
		status: StageOutcome['status'],
		error: string | null = null,
	) => {
		if (stageOutcomes.some((entry) => entry.stage === stage)) return
		stageOutcomes.push({ stage, status, error })
	}
	const failStage = (stage: ReportStage, error: unknown) => {
		const message = error instanceof Error ? error.message : String(error)
		outcome(stage, 'failed', message.slice(0, 500))
		log(`${sample.id}: stage ${stage} FAILED — ${message.slice(0, 200)}`)
	}

	const cleanup = async () => {
		await Promise.all([
			rm(dataDir, { recursive: true, force: true }),
			rm(projectsRoot, { recursive: true, force: true }),
		])
	}

	const buildResult = (models: EvalModelConfig[]): SampleRunResult => ({
		collect: {
			sampleId: sample.id,
			projectDir,
			workId,
			volumeId: 'v0001',
			chapterIds: targetChapters,
			stageOutcomes,
			runWallClockMs: Date.now() - startedAt,
			title,
		},
		models,
		projectDir,
		dataDir,
		cleanup,
	})

	const runBudget =
		options.runBudget ?? applyRunBudget(options.budget, { runId: 'eval' })

	const runtime: CreatorRuntime = createCreatorRuntime({
		dataDir,
		generation: 1,
		// The eval harness runs in a plain Node process without an OS keychain:
		// throwaway per-run data key for the throwaway data directory.
		cipher: createAesGcmCipher(randomBytes(32)),
		keychainAvailable: false,
		runBudget,
		stages: options.stages,
	})
	const controller = new AbortController()
	const watchdog = setTimeout(() => controller.abort(), timeoutMs)
	const call = <K extends Command>(
		command: K,
		payload: CommandInput<K>,
	): Promise<CommandOutput<K>> =>
		runtime.registry.run(command, payload, controller.signal) as Promise<
			CommandOutput<K>
		>

	let models: EvalModelConfig[] = []
	try {
		models = await writeEvalModelConfig(runtime.config, options.relay)

		/* ---- import ---------------------------------------------------- */
		const verifiedPath = await verifySampleFile(sample)
		const sourceChapters = options.sourceChapters ?? sample.sourceChapters
		let importPath = verifiedPath
		if (
			typeof sourceChapters === 'number' &&
			Number.isSafeInteger(sourceChapters) &&
			sourceChapters > 0
		) {
			const truncated = await truncateSource(
				verifiedPath,
				sourceChapters,
				dataDir,
			)
			if (truncated.truncated) {
				importPath = truncated.path
				log(
					`${sample.id}: source truncated to first ${sourceChapters} chapters`,
				)
			}
		}
		log(`${sample.id}: importing ${importPath}`)
		type ImportResult = CommandOutput<'import.file'>
		let wizard: Extract<ImportResult, { status: 'ready' }>
		try {
			const imported = await call('import.file', {
				sourcePath: importPath,
				folder: projectsRoot,
				title: sample.id,
				references: [],
			})
			if (imported.status === 'error')
				throw new Error(
					`import failed: ${imported.code} ${imported.detail ?? ''}`,
				)
			if (imported.status !== 'ready')
				throw new Error(`unexpected import status: ${imported.status}`)
			wizard = imported
		} catch (error) {
			failStage('import', error)
			await cleanup()
			projectDir = ''
			return buildResult(models)
		}
		outcome('import', 'ok')
		projectDir = wizard.projectDir
		workId = wizard.workId
		title = wizard.layout.title || sample.id

		/* ---- production driving ---------------------------------------- */
		const get = () => call('production.get', { workId })

		const targetStage = targetChapterStage(options.stages)

		/* ---- autoFinalize before preparation starts -----------------------
		 * Replaces confirm point 1. The eval import carries the wizard's
		 * default layout (autoFinalize: false), which ends preparation with
		 * draft character cards that have no candidates — finalizing them is
		 * rejected (invalid_config) and no wire command draws a first batch,
		 * so the work would park in the workbench forever. The eval goal is
		 * reaching chapter production deterministically, so the driver
		 * commits the layout with autoFinalize: true through the same
		 * import.revise the wizard's confirm button uses, BEFORE starting
		 * production: preparation then finalizes the style card, draws the
		 * first costume batches, and finalizes the character cards itself —
		 * firstChapterReady commits the chapter rows and chapter production
		 * starts unattended. When the art lane is truncated
		 * (--stages preview,synthesis) the revise is a harmless no-op: that
		 * preparation path never registers cards and never reads the
		 * setting. */
		if (targetStage) {
			try {
				const revised = await call('import.revise', {
					projectDir,
					layout: { ...wizard.layout, autoFinalize: true },
				})
				if (revised.status === 'error')
					throw new Error(
						`import.revise failed: ${revised.code} ${revised.detail ?? ''}`,
					)
			} catch (error) {
				failStage('writing', error)
				return buildResult(models)
			}
		}

		// Preparation starts only on an explicit creator action (D2): the
		// driver is that actor — opening the work page never starts it.
		await call('production.start', { workId })

		// Poll until preparation leaves the preview phase or reports a failure.
		let snapshot: ProductionSnapshot | undefined
		let preparationError: unknown
		log(`${sample.id}: waiting for preview/synthesis preparation`)
		for (;;) {
			controller.signal.throwIfAborted()
			try {
				snapshot = await get()
			} catch (error) {
				preparationError = error
				break
			}
			if (snapshot.preparation?.status === 'failed') {
				preparationError = new Error(
					snapshot.preparation.error?.message ?? '准备失败',
				)
				break
			}
			if (snapshot.phase !== 'preview') break
			await sleep(pollMs, controller.signal)
		}

		if (preparationError) {
			const exists = (rel: string) =>
				access(join(projectDir, rel)).then(
					() => true,
					() => false,
				)
			if (await exists(synthesisFiles('v0001').result.path)) {
				for (const name of ['preview', 'synthesis'] as const)
					if (options.stages.includes(name)) outcome(name, 'ok')
				if (options.stages.includes('art')) {
					failStage('art', preparationError)
				} else if (targetStage) {
					failStage(targetStage, preparationError)
				} else {
					const message =
						preparationError instanceof Error
							? preparationError.message
							: String(preparationError)
					log(
						`${sample.id}: post-synthesis prepareVisual error (ignored for requested stages): ${message.slice(0, 200)}`,
					)
				}
				return buildResult(models)
			}
			if (await exists(projectFiles.digest('v0001').path)) {
				if (options.stages.includes('preview')) outcome('preview', 'ok')
				if (options.stages.includes('synthesis')) {
					failStage('synthesis', preparationError)
				} else {
					const first = EVAL_STAGES.find(
						(stage) => stage !== 'preview' && options.stages.includes(stage),
					)
					if (first) failStage(first, preparationError)
				}
				return buildResult(models)
			}
			// prepareVolume runs preview then synthesis as one inseparable
			// pipeline per volume — when neither artifact exists yet, every
			// requested preparation stage records the same failure.
			const preparationStages = (['preview', 'synthesis'] as const).filter(
				(name) => options.stages.includes(name),
			)
			if (preparationStages.length) {
				for (const name of preparationStages) failStage(name, preparationError)
			} else {
				const first = EVAL_STAGES.find((stage) =>
					options.stages.includes(stage),
				)
				if (first) failStage(first, preparationError)
			}
			return buildResult(models)
		}
		if (!snapshot) throw new Error('unreachable: snapshot missing')
		for (const name of ['preview', 'synthesis'] as const)
			if (options.stages.includes(name)) outcome(name, 'ok')
		log(`${sample.id}: preparation complete (phase=${snapshot.phase})`)

		// The snapshot lists every chapter of the work in production order;
		// the first --chapters of them are the measurement target.
		targetChapters = snapshot.chapters
			.slice(0, Math.min(options.chapters, snapshot.chapters.length))
			.map((chapter) => chapter.chapterId)
		if (!targetChapters.length) {
			failStage('import', new Error('no chapters available after import'))
			return buildResult(models)
		}

		if (!targetStage) return buildResult(models)

		/* ---- visual workbench: wait for production release ----------------
		 * The autoFinalize revise above (committed before production.start)
		 * makes preparation itself finalize every card; the driver only
		 * watches. When the art lane is truncated out of the run
		 * (--stages preview,synthesis,writing) preparation never registers
		 * workbench cards — the release signal there is the chapter rows
		 * themselves (preparation commits them and resumes the scheduler in
		 * one step), observable as a producing/paused work phase. */
		const artLaneActive = options.stages.includes('art')
		for (;;) {
			controller.signal.throwIfAborted()
			const current = await get()
			if (!artLaneActive) {
				if (current.preparation?.status === 'failed') {
					failStage(
						'writing',
						new Error(current.preparation.error?.message ?? '准备失败'),
					)
					return buildResult(models)
				}
				// The art-excluded preparation path commits the chapter rows and
				// calls confirmVisual internally in one shot — once preparation
				// is done the chapters are already producing (or waiting on the
				// first-chapter confirm), never parked at a visual gate.
				if (current.preparation?.status === 'done') break
				await sleep(pollMs, controller.signal)
				continue
			}
			const visual = current.visual
			if (!visual) {
				// Cards appear only once preparation registers them — before
				// that the snapshot honestly carries no workbench at all.
				if (current.preparation?.status === 'failed') {
					failStage(
						'writing',
						new Error(current.preparation.error?.message ?? '准备失败'),
					)
					return buildResult(models)
				}
				if (current.preparation?.status === 'done') {
					failStage(
						'writing',
						new Error('preparation done but no workbench cards registered'),
					)
					return buildResult(models)
				}
				await sleep(pollMs, controller.signal)
				continue
			}
			const cards = visual.cards
			const style = cards.find((card) => card.kind === 'style')
			const characters = cards.filter((card) => card.kind === 'character')
			const released =
				visual.gates.firstChapterReady ||
				(style?.status === 'final' &&
					!characters.some((card) => card.firstChapter) &&
					cards.length > 0)
			if (released) break
			if (current.preparation?.status === 'failed') {
				failStage(
					'writing',
					new Error(current.preparation.error?.message ?? '准备失败'),
				)
				return buildResult(models)
			}
			let acted = false
			if (style?.status === 'draft') {
				try {
					await call('production.finalizeCard', { workId, cardId: 'style' })
					acted = true
				} catch (error) {
					if (
						!(await get()).visual?.cards.some(
							(card) => card.kind === 'style' && card.status === 'final',
						)
					) {
						failStage('writing', error)
						return buildResult(models)
					}
				}
			} else if (current.preparation?.status === 'done') {
				// Preparation is over: nothing will draw more candidates on its
				// own. A draft card at this point can only be stuck for good —
				// report it instead of burning the six-hour watchdog.
				const stuck = cards.find((card) => card.status === 'draft')
				if (stuck) {
					failStage(
						'writing',
						new Error(
							`workbench card ${stuck.cardId} stuck in draft after preparation ` +
								'(no candidates to finalize — the costume batch drew nothing)',
						),
					)
					return buildResult(models)
				}
			}
			if (!acted) await sleep(pollMs, controller.signal)
		}
		log(`${sample.id}: visual workbench final — production released`)
		snapshot = await get()

		/* ---- produce chapters: continue at confirm-first, watch steps -- */
		let continued = false
		let failedStage: ChapterStage | null = null
		let failureDetail = ''

		for (;;) {
			controller.signal.throwIfAborted()
			try {
				snapshot = await get()
			} catch (error) {
				failStage('writing', error)
				return buildResult(models)
			}
			if (snapshot.phase === 'confirm-first' && !continued) {
				log(`${sample.id}: first chapter done at confirm point 2 — continuing`)
				try {
					await call('production.continue', { workId })
					continued = true
				} catch (error) {
					failStage('writing', error)
					return buildResult(models)
				}
			}

			// Failure detection: the work pauses with a chapter issue.
			const failing = snapshot.chapters.find(
				(chapter) =>
					chapter.issue && targetChapters.includes(chapter.chapterId),
			)
			if (
				failing &&
				(snapshot.status === 'stopped' || snapshot.blockedChapterId)
			) {
				failedStage =
					failing.status === 'producing'
						? chapterStageOfStep(failing.step)
						: targetStage
				failureDetail = `${failing.chapterId}: ${failing.issue?.kind ?? 'unknown'} ${failing.issue?.detail ?? ''}`
				break
			}

			// Completion: every requested chapter passed the target stage.
			const tracked = snapshot.chapters.filter((chapter) =>
				targetChapters.includes(chapter.chapterId),
			)
			const passed = tracked.filter((chapter) =>
				chapterPassed(chapter, targetStage),
			)
			if (
				tracked.length >= targetChapters.length &&
				passed.length >= targetChapters.length
			)
				break
			// Budget-paused or generically stopped without a per-chapter issue is
			// still a failure of the stage in flight.
			if (snapshot.status === 'stopped' && snapshot.phase === 'producing') {
				const inFlight = tracked.find(
					(chapter) => chapter.status === 'producing',
				)
				failedStage = inFlight ? chapterStageOfStep(inFlight.step) : targetStage
				failureDetail = inFlight
					? `${inFlight.chapterId}: work stopped mid-stage (${inFlight.issue?.kind ?? 'no detail'})`
					: 'work stopped with no chapter in flight'
				break
			}
			if (snapshot.phase === 'done') break
			await sleep(pollMs, controller.signal)
		}

		try {
			await call('production.stop', { workId })
		} catch (error) {
			// Cleanup path: stopping is best-effort and the measurement is
			// already final — the run result is returned (or the main error
			// propagates) through buildResult/the outer catch below.
			log(
				`${sample.id}: production.stop failed during teardown: ${
					error instanceof Error ? error.message : String(error)
				}`,
			)
		}

		if (failedStage) {
			for (const stage of CHAPTER_STAGE_ORDER) {
				if (!options.stages.includes(stage)) continue
				if (stage === failedStage) failStage(stage, new Error(failureDetail))
				else if (
					CHAPTER_STAGE_ORDER.indexOf(stage) <
					CHAPTER_STAGE_ORDER.indexOf(failedStage)
				)
					outcome(stage, 'ok')
				else outcome(stage, 'skipped')
			}
		} else {
			for (const stage of CHAPTER_STAGE_ORDER)
				if (options.stages.includes(stage)) outcome(stage, 'ok')
		}

		return buildResult(models)
	} catch (error) {
		// Abort (watchdog) or unexpected driver error: record against the first
		// stage that has no outcome yet, so the sample is never silently empty.
		const pending = (
			['import', 'preview', 'synthesis', 'writing', 'review', 'art'] as const
		).find((stage) => stageOutcomes.every((entry) => entry.stage !== stage))
		if (pending) failStage(pending, error)
		return buildResult(models)
	} finally {
		clearTimeout(watchdog)
		// Shutdown is awaited before ANY directory is removed. NOTE: in the
		// legacy pipeline `runtime.shutdown()` does not guarantee in-flight
		// production workers have stopped writing (scheduler dispose clears
		// task tracking before the worker actually finishes), so when a
		// sample is aborted mid-flight the cleanup below can still delete
		// directories a dying worker writes into — the half-written path
		// fragments and ENOENT noise of harness post-mortem BUG-A. That is
		// a legacy-pipeline shutdown-semantics issue owned by the agent
		// kernel/run lifecycle work, not fixable from the harness side.
		// What the harness does guarantee: when the drain itself throws,
		// every directory is left in place — a stale temp dir is
		// recoverable, a half-deleted project is not.
		let drained = true
		try {
			await runtime.shutdown()
		} catch (error) {
			drained = false
			const message = error instanceof Error ? error.message : String(error)
			console.error(
				`${sample.id}: runtime shutdown failed; temp dirs retained at ` +
					`${projectsRoot} — ${message.slice(0, 200)}`,
			)
		}
		if (drained && !projectDir) await cleanup()
	}
}
