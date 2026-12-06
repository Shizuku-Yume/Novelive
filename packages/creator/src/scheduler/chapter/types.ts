import type { ImageJobResult, ImageQueueItem } from '@novelive/format/model'
import type { RetryOwner, RunExecution, RunPolicy } from '../../agent/index.js'
import type { IssueKind } from '../../contract/errors'
import type { StageTrim } from '../../pipeline/art/trim'
import type { ProductionAttempt } from '../../project/production-checkpoint'

export const transientRetries = 2
export const defaultImageConcurrency = 8

export type ChapterLink = 'previous' | 'preview-summary' | 'none'
export type ChapterStep = 'write' | 'review' | 'stage'
export type StepContext = {
	workId: string
	chapterId: string
	link: ChapterLink
	/**
	 * Soft-failure channel: the step finished but left something for the
	 * creator — a partial scene, review blockers that survived the fix-verify
	 * rounds, a ledger update that never landed. The chapter still advances
	 * and publishes; the detail surfaces through the chapter issue instead of
	 * pausing the work. May be called several times per step; details accumulate.
	 */
	recordStepIssue?(detail: string): void
	resumingBudget?: boolean
	recordStageTrim?(trimmed: readonly StageTrim[]): void
	attempt?: ProductionAttempt
	signal: AbortSignal
	/** Shared stage execution carrying end-to-end deadline, retry owner, and retry budget. */
	execution?: RunExecution
}
export type DrawJob = {
	assetId: string
	kind: 'base' | 'variant' | 'cg'
	baseAssetId?: string
}
export type DrawContext = {
	workId: string
	desensitized: boolean
	resumingBudget?: boolean
	replacePlaceholder?: boolean
	framingRecovery?: string
	candidateCount?: number
	signal: AbortSignal
}
export const basePlaceholderIssue = '基准图没画成，差分改用占位图'

export interface ProductionWorker {
	write(context: StepContext): Promise<void>
	review(context: StepContext): Promise<void>
	stage(context: StepContext): Promise<ImageQueueItem[]>
	isDrawn(workId: string, job: DrawJob): Promise<boolean>
	draw(job: DrawJob, context: DrawContext): Promise<ImageJobResult>
	pickAssetCandidate(
		workId: string,
		assetId: string,
		candidateId: string,
		attempt?: ProductionAttempt,
	): Promise<void>
	placeholder(
		job: DrawJob,
		issue: string,
		signal: AbortSignal,
	): Promise<ImageJobResult>
}

export class ProductionTaskError extends Error {
	/**
	 * `kind` steers scheduler retry/pause handling; `code` is the machine-
	 * readable model error code the failure carries to the creator-facing UI.
	 */
	constructor(
		readonly kind: 'transient' | 'moderation' | 'final' | 'reasoning_limit',
		message: string,
		readonly code?: IssueKind,
		options?: { retriesUsed?: number; retryOwner?: RetryOwner },
	) {
		super(message)
		if (options?.retriesUsed !== undefined)
			this.retriesUsed = options.retriesUsed
		if (options?.retryOwner !== undefined) this.retryOwner = options.retryOwner
	}
	/** Retries already consumed by an inner layer (e.g. transport or kernel). */
	readonly retriesUsed?: number
	/** Layer that owned the consumed retries. */
	readonly retryOwner?: RetryOwner
}

export type SchedulerOptions = {
	imageConcurrency?: number
	imageBudget?: (workId: string) => number | undefined
	now?: () => number
	onChange?: () => void
	/**
	 * Fired after a chapter task commits its publish transition (scene files
	 * already written by the stage step): the runtime turns this into the
	 * `chapter.changed` invalidation event so an open editor stops trusting
	 * its pre-publish snapshot.
	 */
	onPublish?: (workId: string, chapterId: string) => void
	/** Shared stage-level reliability policy (deadline, retry cap, retry owner). */
	runPolicy?: Pick<RunPolicy, 'deadlineMs' | 'maxRetries' | 'retryOwner'>
	/**
	 * 作品设置 `confirmFirstChapter`（「第一章做完后停下」，默认开）的读取口：
	 * 调度器本身不碰 work.json，由会话把现有 settings 读取路径接进来；
	 * 每次发布时现调，创作者改开关后下一章发布即生效（PRD-7 同一语义）。
	 * 缺省（测试与极简宿主）按默认开处理。
	 */
	confirmFirstChapter?: (workId: string) => boolean
	slot?: {
		workId: string
		granted(): boolean
		enqueueFirst(): void
	}
}

export type RunLogEntry = {
	runId: string
	kind: 'chapter' | 'image'
	ref: string
	status: string
	errorType: string | null
	errorMessage: string | null
	errorKind: IssueKind | null
	steps: {
		/** 步骤级运行身份（IPC-09）：写/审稿/演出的终态行 step_id 即 journal
		 *  workflow_id，进 chapterRecord 事件的 runId；draw 与崩溃恢复补行
		 *  是随机主键，不共享身份。 */
		stepId: string
		role: string
		purpose: string
		status: string
		errorType: string | null
		errorMessage: string | null
		errorKind: IssueKind | null
		/** 步骤开始的毫秒时间（host.now 时钟）：记录排序的真实时间轴。 */
		startedAt: number
		/** 步骤落定的毫秒时间；崩溃前的旧行可能缺。 */
		endedAt: number | null
	}[]
}

export type TaskRow = {
	task_id: string
	work_id: string
	kind: 'chapter' | 'image'
	ref_id: string
	status: string
	phase: string
	attempts: number
	desensitized: number
	error_type: string | null
	run_id: string | null
	framingRecovery?: string
}
export type Inflight = {
	runId: string
	controller: AbortController
	weight?: number
}

export type PauseReason =
	| 'chapter_failed'
	| 'image_unsupported'
	| 'budget_paused'
	| 'stopped'
	| 'crashed'
	| 'confirm_visual'
	| 'confirm_first'

export const steps: ChapterStep[] = ['write', 'review', 'stage']
export const roles = {
	write: 'writer',
	review: 'reviewer',
	stage: 'art_director',
	draw: 'artist',
} as const
export const nextPhase = {
	write: 'review',
	review: 'stage',
	stage: 'await_draw',
} as const
export const shownStep = {
	queued: 'write',
	write: 'write',
	review: 'review',
	stage: 'stage',
	await_draw: 'draw',
	done: 'draw',
} as const
