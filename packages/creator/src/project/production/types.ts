import type { ImageJobResult } from '@novelive/format/model'
import type { Scene } from '@novelive/format/script'
import type { AgentEvent, ProviderLimiter } from '../../agent/index.js'
import type { CommitApproval, JobOutcome } from '../../chat/tools'
import type { ConfigStore } from '../../config'
import type { CommandInput, CommandOutput, EventEnvelope } from '../../contract'
import type { ProductionSnapshot } from '../../contract/production'
import type { ProductionQueue } from '../../contract/queue'
import type { ReplayOptions } from '../../replay'
import type { ChapterScheduler } from '../../scheduler/chapter'
import type { WorkQueue } from '../../scheduler/work-queue'
import type { RunBudget } from '../../usage/spend'
import type { Project } from '../index'
import type { PreparationProgress } from './progress'

/**
 * Work-scoped invalidation notifications (polish2612 contract §A): the
 * runtime wires these to the chapter.changed/bible.changed publish helpers
 * so production commit points (chapter republish, synthesis batch commit,
 * preparation end) invalidate open editor/bible surfaces without production
 * importing the event envelope shapes itself.
 */
export interface ProductionNotify {
	chapterChanged(
		workId: string,
		chapterId: string,
		reason: 'redo' | 'republish',
	): void
	bibleChanged(
		workId: string,
		volumeId: string | undefined,
		// 'patch'：工作台的角色参考图命令（任务 08）——写设定集条目的
		// 非合成路径与 bible.patch 同一失效语义（打开中的设定集页重读）。
		reason: 'synthesis' | 'preparation' | 'patch',
	): void
}

/**
 * Shared production types leaf. Every module inside production/ — and the
 * production-worker modules — may import these types without closing an
 * import cycle, because this file pulls only from modules that never import
 * back into production/. Anything the service host, the preparation gates
 * or a session expose as part of their contract is declared here, not
 * inferred from an implementation function.
 */

export type ProductionStage =
	| 'preview'
	| 'synthesis'
	| 'writing'
	| 'review'
	| 'art'

export type ResynthesisJob = {
	proposalId: string
	workId: string
	volumeId: string
}

/**
 * Per-volume preview/synthesis preparation gate (created by startPreparation).
 */
export interface Preparation {
	readonly controller: AbortController
	readonly running: Promise<void>
	readonly progress: PreparationProgress
	/** Resolves once the first model unit actually starts (preview lane or
	 * synthesis step); rejects when the run dies before that — the explicit
	 * start/continue commands await exactly this boundary so a preparation
	 * that cannot dispatch even one unit fails the command honestly. */
	readonly underway: Promise<void>
	/** Register one consuming work's controller. The shared series run aborts
	 * only after every registered consumer's controller has aborted. */
	attach(signal: AbortSignal): () => void
	has(volumeId: string): Promise<boolean>
	volume(volumeId: string): Promise<void>
	blocker(volumeId: string): Promise<
		| {
				workId: string
				volumeId: string
				label?: string
		  }
		| undefined
	>
}

/**
 * Per-work session surface: the project handle, the chapter scheduler and
 * the command operations the runtime and the editor revisions ride on.
 * Declared explicitly (rather than inferred from `open`) so the host owner
 * type can name it without importing the session implementation module.
 */
export interface ProductionSession {
	readonly workId: string
	readonly project: Project
	readonly queue: ChapterScheduler
	readonly snapshot: () => ProductionSnapshot
	readonly records: readonly EventEnvelope[]
	finalizeCard(
		input: CommandInput<'production.finalizeCard'>,
	): Promise<ProductionSnapshot>
	reopenCard(
		input: CommandInput<'production.reopenCard'>,
	): Promise<ProductionSnapshot>
	redrawCandidates(
		input: CommandInput<'production.redrawCandidates'>,
	): Promise<ProductionSnapshot>
	restoreVersion(
		input: CommandInput<'production.restoreVersion'>,
	): Promise<ProductionSnapshot>
	drawStyleSamples(
		input: CommandInput<'production.drawStyleSamples'>,
	): Promise<ProductionSnapshot>
	listCharacterCrops(
		input: CommandInput<'production.listCharacterCrops'>,
	): Promise<CommandOutput<'production.listCharacterCrops'>>
	setCharacterReference(
		input: CommandInput<'production.setCharacterReference'>,
	): Promise<CommandOutput<'production.setCharacterReference'>>
	removeCharacterReference(
		input: CommandInput<'production.removeCharacterReference'>,
	): Promise<CommandOutput<'production.removeCharacterReference'>>
	uploadCharacterReference(
		input: CommandInput<'production.uploadCharacterReference'>,
	): Promise<CommandOutput<'production.uploadCharacterReference'>>
	start(): Promise<ProductionSnapshot>
	continue(): Promise<ProductionSnapshot>
	stop(input?: CommandInput<'production.stop'>): Promise<{
		workId: string
		mode: 'immediate'
		cancelledQueued: number
		abortedRunning: number
		preparationStopped: boolean
	}>
	/** 服务 close 的拆卸钩子（不进命令契约）：中止并等完在飞的工作台
	 * 出图任务（重画批次/首批补画），让工程数据库关闭前没有写任务
	 * 还在半空。stop 内部共用同一实现。 */
	settleWorkbenchJobs(): Promise<void>
	retry(chapterId: string): Promise<ProductionSnapshot>
	redo(
		chapterId: string,
		commitApproval?: CommitApproval,
	): Promise<ProductionSnapshot>
	pickAssetCandidate(
		assetId: string,
		candidateId: string,
	): Promise<ProductionSnapshot>
	rewriteScene(
		chapterId: string,
		scene: { sourceIds: readonly string[]; nvs: string; instruction: string },
		signal: AbortSignal,
		events?: (event: AgentEvent) => void,
	): Promise<Scene>
	redraw(
		assetId: string,
		target: { path: string; instruction?: string },
		signal: AbortSignal,
	): Promise<ImageJobResult>
	adoptImage(
		assetId: string,
		source: string,
		commit: (files: Map<string, string | Uint8Array>) => Promise<void>,
	): Promise<string>
	imageConcurrency(): number
	asset(id: string): Promise<{ cachePath: string } | null>
}

/**
 * Owner object for the production service: every piece of mutable state shared
 * across the service lives here, created once per createProduction call and
 * passed explicitly to the domain modules — no module-level globals. It also
 * carries the service-wide dependencies (config, replay, limiter, budget) and
 * the few cross-domain operations the modules share; those are wired once
 * during assembly in index.ts.
 *
 * This type is part of the leaf: because it lives here instead of in a host
 * module, every domain module can take the host as a parameter without
 * importing back into the module that wires the assembly.
 */
export interface ProductionHost {
	// Dependencies
	readonly dataDir: string
	readonly cacheDir: string
	readonly bindingsDir: string
	readonly config: ConfigStore
	readonly replay: ReplayOptions | undefined
	readonly resynthesisReplay: ReplayOptions | undefined
	readonly limiter: ProviderLimiter | undefined
	readonly budget: RunBudget | (() => RunBudget | undefined) | undefined
	readonly stages: readonly ProductionStage[] | undefined
	readonly publish: (event: EventEnvelope) => void
	readonly notify?: ProductionNotify
	readonly active: (busy: boolean) => void

	// Mutable state
	readonly sessions: Map<string, Promise<ProductionSession>>
	/**
	 * Per-workId ledger of in-flight player loads (CON-2): release() must
	 * settle these before returning so no reader keeps touching a released
	 * project folder. Shape lives in player-loads.ts (structural here to
	 * keep this leaf free of implementation imports).
	 */
	readonly playerLoads: Map<
		string,
		{
			readonly loads: Set<Promise<unknown>>
			blocked: boolean
			invalidated: boolean
		}
	>
	readonly settingsRefreshers: Set<() => Promise<void>>
	readonly schedulers: Set<ChapterScheduler>
	readonly jobs: Set<Promise<unknown>>
	readonly shutdown: AbortController
	readonly chapterRecords: Map<string, EventEnvelope[]>
	readonly recoveredProjects: Map<string, Promise<void>>
	readonly resyntheses: Map<string, Promise<JobOutcome>>
	readonly preparations: Map<string, Preparation>
	/**
	 * Per-work launch latch (DEFECT-1): preparation launches key on the work,
	 * never the session instance — the pre-warm launch (fired by the shared
	 * preparation's volume gate) and an explicit production.start/continue
	 * can otherwise both be mid-flight for one work in two sessions, and
	 * both prepareVisual legs would race to commit the same chapter rows.
	 * Keyed on `${projectRoot}:${workId}`; the promise settles when the
	 * launcher's prepareVisual leg finishes (successfully or not), so a
	 * later launch after a settle starts fresh.
	 */
	readonly preparationLaunches: Map<string, Promise<void>>
	readonly visualChanges: Map<
		string,
		ReturnType<typeof Promise.withResolvers<void>>
	>
	loading: number
	awaitingVisual: number
	seq: number
	restored: Promise<void> | undefined
	lastQueue: string | undefined
	// Constructed after the host object itself (it needs publishQueue), then
	// never reassigned.
	workQueue: WorkQueue

	// Cross-domain operations (wired during assembly in index.ts)
	currentBudget(): RunBudget | undefined
	productionReplay(project: Project): ReplayOptions
	visualChanged(root: string): void
	publishBusy(): void
	checkOpen(): void
	runJob<T>(operation: () => Promise<T>): Promise<T>
	publishQueue(queue: ProductionQueue): void
	get(workId: string): Promise<ProductionSession>
	ready(): Promise<void>
}
