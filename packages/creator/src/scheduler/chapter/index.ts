import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import type {
	ImageJobResult,
	ImageQueueItem,
	WorkPhase,
} from '@novelive/format/model'
import {
	AgentRunError,
	createRunExecution,
	type RetryOwner,
	type RunExecution,
	type RunPolicy,
} from '../../agent/index.js'
import { withAgentWorkflow } from '../../agent/trace-context.js'
import type { IssueKind } from '../../contract/errors'
import { issueKinds } from '../../contract/errors'
import type {
	ProductionChapter,
	ProductionSnapshot,
} from '../../contract/production'
import { TextModelError } from '../../models/text'
import { spriteFrameIssue } from '../../pipeline/art/check'
import type { StageTrim } from '../../pipeline/art/trim'
import {
	type ProductionAttempt,
	productionCheckpointCommitted,
	requeuePickedAsset,
} from '../../project/production-checkpoint'
import { SpendBudgetError } from '../../usage/spend'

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
	signal: AbortSignal
}
const basePlaceholderIssue = '基准图没画成，差分改用占位图'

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
	/** Shared stage-level reliability policy (deadline, retry cap, retry owner). */
	runPolicy?: Pick<RunPolicy, 'deadlineMs' | 'maxRetries' | 'retryOwner'>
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
		role: string
		purpose: string
		status: string
		errorType: string | null
		errorMessage: string | null
		errorKind: IssueKind | null
	}[]
}

/** Classify a step/task failure into the creator-facing issue kind. */
export function failureKind(error: Error): IssueKind {
	if (budgetRefusal(error)) return 'budget_paused'
	if (error instanceof ProductionTaskError) {
		if (error.kind === 'moderation') return 'moderation'
		if (error.kind === 'reasoning_limit') return 'reasoning_limit'
		if (error.code) return error.code
	}
	// Production steps mostly rethrow the model error bare; kernel runs wrap it
	// in an AgentRunError that carries the same provider classification on
	// `code`. Every text model error code is already an issue kind;
	// command-transport codes (unsupported/stale_revision/creator_down) and
	// anything else collapse to unknown.
	if (
		(error instanceof TextModelError || error instanceof AgentRunError) &&
		error.code !== undefined
	)
		return issueKindOf(error.code) ?? 'unknown'
	if ('code' in error) return issueKindOf(error.code) ?? 'unknown'
	return 'unknown'
}

/** Narrow a persisted metadata value to an issue kind. */
function issueKindOf(value: unknown): IssueKind | undefined {
	return typeof value === 'string' &&
		(issueKinds as readonly string[]).includes(value)
		? (value as IssueKind)
		: undefined
}

/**
 * Pre-structured runs only have the scheduler error type and the formatted
 * `[code] …` message; classify those once at the boundary. Runs written
 * after this change carry `meta.errorKind` and never reach this fallback.
 */
function legacyFailureKind(failure: {
	error_type: string | null
	error_message: string | null
}): IssueKind {
	const type = failure.error_type
	if (
		type === 'budget_paused' ||
		type === 'portrait_framing' ||
		type === 'matting_unavailable' ||
		type === 'reasoning_limit' ||
		type === 'moderation' ||
		type === 'placeholder'
	)
		return type
	const match = /^\[([a-z_]+)\] /.exec(failure.error_message ?? '')?.[1]
	return issueKindOf(match) ?? 'unknown'
}

type TaskRow = {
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
type Inflight = { runId: string; controller: AbortController }
const budgetRefusal = (error: Error) =>
	error instanceof SpendBudgetError || error.cause instanceof SpendBudgetError

type PauseReason =
	| 'chapter_failed'
	| 'image_unsupported'
	| 'budget_paused'
	| 'stopped'
	| 'crashed'
	| 'confirm_visual'
	| 'confirm_first'

const steps: ChapterStep[] = ['write', 'review', 'stage']
const roles = {
	write: 'writer',
	review: 'reviewer',
	stage: 'art_director',
	draw: 'artist',
} as const
const nextPhase = {
	write: 'review',
	review: 'stage',
	stage: 'await_draw',
} as const
const shownStep = {
	queued: 'write',
	write: 'write',
	review: 'review',
	stage: 'stage',
	await_draw: 'draw',
	done: 'draw',
} as const
const assetKind = {
	character: 'base',
	location: 'base',
	expression: 'variant',
	variant: 'variant',
	cg: 'cg',
} as const

function transaction(db: DatabaseSync, body: () => void) {
	if (db.isTransaction) return body()
	db.exec('BEGIN IMMEDIATE')
	try {
		body()
		db.exec('COMMIT')
	} catch (error) {
		db.exec('ROLLBACK')
		throw error
	}
}

function interruptTask(db: DatabaseSync, task: TaskRow, at: number) {
	db.prepare("UPDATE task SET status = 'interrupted' WHERE task_id = ?").run(
		task.task_id,
	)
	if (task.run_id) {
		db.prepare(
			`UPDATE run SET status = 'interrupted', ended_at = ?, error_type = NULL, error_message = NULL
			WHERE run_id = ? AND status = 'running'`,
		).run(at, task.run_id)
		db.prepare(
			`INSERT INTO run_step (step_id, run_id, seq, operation_name, role, purpose, status, started_at, ended_at)
			SELECT ?, ?, COALESCE(MAX(seq), 0) + 1, ?, ?, ?, 'cancelled', ?, ? FROM run_step WHERE run_id = ?`,
		).run(
			randomUUID(),
			task.run_id,
			task.kind === 'image' ? 'generate_content' : 'chat',
			task.kind === 'image'
				? roles.draw
				: (roles[task.phase as ChapterStep] ?? roles.write),
			task.kind === 'image' ? 'draw' : task.phase,
			at,
			at,
			task.run_id,
		)
	}
	if (task.kind === 'image') {
		db.prepare(
			"UPDATE asset SET status = 'pending' WHERE work_id = ? AND asset_key = ? AND status = 'drawing'",
		).run(task.work_id, task.ref_id)
	}
}

export function recoverChapterWork(
	db: DatabaseSync,
	workId: string | null = null,
	now = Date.now,
) {
	transaction(db, () => {
		const tasks = db
			.prepare(
				`SELECT * FROM task WHERE status = 'running' AND kind IN ('chapter', 'image')
			AND (? IS NULL OR work_id = ?)`,
			)
			.all(workId, workId) as TaskRow[]
		for (const task of tasks) interruptTask(db, task, now())
		db.prepare(
			`UPDATE asset SET status = 'pending' WHERE status = 'drawing' AND (? IS NULL OR work_id = ?)
			AND NOT EXISTS (SELECT 1 FROM task t WHERE t.work_id = asset.work_id AND t.kind = 'image'
				AND t.ref_id = asset.asset_key AND t.status = 'running')`,
		).run(workId, workId)
		db.prepare(
			`UPDATE work SET status = 'paused', pause_reason = 'crashed'
			WHERE status IN ('active', 'queued') AND (? IS NULL OR work_id = ?)
			AND EXISTS (SELECT 1 FROM task t WHERE t.work_id = work.work_id AND t.kind = 'chapter')`,
		).run(workId, workId)
	})
}

export class ChapterScheduler {
	private readonly inflight = new Map<string, Inflight>()
	private readonly running = new Set<Promise<void>>()
	private imageConcurrency: number
	private readonly now: () => number
	private readonly onChange?: () => void
	private readonly slot?: SchedulerOptions['slot']
	private readonly imageBudget?: SchedulerOptions['imageBudget']
	private readonly runPolicy?: SchedulerOptions['runPolicy']
	private disposed = false

	constructor(
		private readonly db: DatabaseSync,
		private readonly worker: ProductionWorker,
		options: SchedulerOptions = {},
	) {
		this.imageConcurrency = options.imageConcurrency ?? defaultImageConcurrency
		this.now = options.now ?? Date.now
		this.onChange = options.onChange
		this.slot = options.slot
		this.imageBudget = options.imageBudget
		this.runPolicy = options.runPolicy
		recoverChapterWork(db, this.slot?.workId, this.now)
	}

	setImageConcurrency(limit: number) {
		this.imageConcurrency = limit
	}

	start(
		workId: string,
		chapterIds: readonly string[],
		visual: readonly ImageQueueItem[] = [],
	): ProductionSnapshot {
		this.transaction(() => {
			let previous: string | undefined
			chapterIds.forEach((chapterId, index) => {
				const first = index === 0 ? 1 : 0
				this.exec(
					'INSERT INTO chapter (work_id, chapter_id, ord, prioritized) VALUES (?, ?, ?, ?)',
					workId,
					chapterId,
					index + 1,
					first,
				)
				const taskId = this.insertTask(workId, 'chapter', chapterId, first)
				if (previous) this.addDep(taskId, previous, true)
				previous = taskId
			})
			for (const item of visual) this.ensureImageTask(workId, item)
			this.setWork(workId, 'awaiting_confirm', 'confirm_visual')
		})
		this.pump()
		return this.snapshot(workId)
	}

	confirmVisual(workId: string): ProductionSnapshot {
		if (this.pauseReason(workId) === 'confirm_visual') {
			this.resumeWork(workId)
			this.pump()
		}
		return this.snapshot(workId)
	}

	continue(workId: string): ProductionSnapshot {
		const work = this.work(workId)
		if (work.status === 'awaiting_confirm' && work.reason === 'confirm_first') {
			let repaired = false
			this.transaction(() => {
				repaired = this.requeueRecoverablePlaceholders(workId)
				if (repaired) this.requeueWork(workId)
			})
			if (!repaired) this.resumeWork(workId)
		} else if (work.status === 'paused' && work.reason !== 'chapter_failed') {
			this.transaction(() => {
				this.restageOversizedChapters(workId)
				this.exec(
					`UPDATE chapter SET flagged = 0 WHERE work_id = ? AND chapter_id IN
					(SELECT ref_id FROM task WHERE work_id = ? AND kind = 'chapter' AND status = 'needs_attention' AND error_type = 'budget_paused')`,
					workId,
					workId,
				)
				this.exec(
					`UPDATE task SET status = 'queued'
					WHERE work_id = ? AND kind = 'chapter' AND status = 'needs_attention' AND error_type = 'budget_paused'`,
					workId,
				)
				for (const task of this.all<{ task_id: string; ref_id: string }>(
					`SELECT task_id, ref_id FROM task
					WHERE work_id = ? AND kind = 'image' AND status = 'needs_attention'
					AND COALESCE(error_type, '') <> 'needs_attention'`,
					workId,
				)) {
					this.exec(
						`UPDATE task SET status = 'queued', attempts = 0,
						desensitized = CASE WHEN error_type IN ('reasoning_limit', 'budget_paused') THEN desensitized ELSE 0 END,
						error_type = CASE WHEN error_type IN ('budget_paused', 'portrait_framing') THEN error_type END WHERE task_id = ?`,
						task.task_id,
					)
					this.exec(
						"UPDATE asset SET status = 'pending' WHERE work_id = ? AND asset_key = ?",
						workId,
						task.ref_id,
					)
				}
				this.requeueRecoverablePlaceholders(workId)
				this.requeueWork(workId)
			})
		}
		this.pump()
		return this.snapshot(workId)
	}

	stop(workId: string) {
		let cancelledQueued = 0
		let abortedRunning = 0
		this.transaction(() => {
			cancelledQueued = Number(
				this.exec(
					"UPDATE task SET status = 'cancelled' WHERE work_id = ? AND status = 'queued'",
					workId,
				).changes,
			)
			for (const task of this.all<TaskRow>(
				"SELECT * FROM task WHERE work_id = ? AND status = 'running'",
				workId,
			)) {
				this.interrupt(task)
				abortedRunning++
			}
			const work = this.work(workId)
			if (work.status === 'active' || work.status === 'queued') {
				this.setWork(workId, 'paused', 'stopped')
			}
		})
		this.pump()
		return {
			workId,
			mode: 'immediate' as const,
			cancelledQueued,
			abortedRunning,
		}
	}

	prioritizeChapter(workId: string, chapterId: string): ProductionSnapshot {
		this.transaction(() => {
			this.exec(
				'UPDATE chapter SET prioritized = 1 WHERE work_id = ? AND chapter_id = ?',
				workId,
				chapterId,
			)
			this.exec(
				"UPDATE task SET priority = MAX(priority, 1) WHERE work_id = ? AND kind = 'chapter' AND ref_id = ?",
				workId,
				chapterId,
			)
		})
		this.pump()
		return this.snapshot(workId)
	}

	retryChapter(workId: string, chapterId: string): ProductionSnapshot {
		const task = this.get<TaskRow>(
			"SELECT * FROM task WHERE work_id = ? AND kind = 'chapter' AND ref_id = ? AND status = 'needs_attention'",
			workId,
			chapterId,
		)
		if (task) {
			this.transaction(() => {
				this.exec(
					`UPDATE task SET status = 'queued', attempts = 0, desensitized = 0, error_type = NULL,
					priority = (SELECT MAX(priority) + 1 FROM task WHERE work_id = ? AND kind = 'chapter')
					WHERE task_id = ?`,
					workId,
					task.task_id,
				)
				this.exec(
					'UPDATE chapter SET flagged = 0 WHERE work_id = ? AND chapter_id = ?',
					workId,
					chapterId,
				)
				if (this.pauseReason(workId) === 'chapter_failed') {
					this.resumeWork(workId)
				}
			})
			this.pump()
		}
		return this.snapshot(workId)
	}

	/**
	 * Human pick of one persisted candidate for a review-exhausted base asset.
	 * The worker validates and installs the candidate bytes (registry → drawn);
	 * the image task is then requeued and short-circuits to `drawn`, which
	 * releases the dependent variant/expression tasks on the next pump.
	 */
	async pickAssetCandidate(
		workId: string,
		assetId: string,
		candidateId: string,
	): Promise<ProductionSnapshot> {
		const row = this.get<{ task_id: string; run_id: string | null }>(
			`SELECT t.task_id, t.run_id FROM task t JOIN asset a ON a.work_id = t.work_id AND a.asset_key = t.ref_id
			WHERE t.work_id = ? AND t.kind = 'image' AND t.ref_id = ?
			AND t.status = 'needs_attention' AND t.error_type = 'needs_attention'
			AND a.status = 'needs_attention'`,
			workId,
			assetId,
		)
		if (!row)
			throw {
				code: 'stale_revision',
				message: '这张素材不在待挑选状态，请刷新后重试。',
			}
		await this.worker.pickAssetCandidate(
			workId,
			assetId,
			candidateId,
			row.run_id === null
				? undefined
				: {
						taskId: row.task_id,
						runId: row.run_id,
						startedAt: this.now(),
					},
		)
		if (
			!productionCheckpointCommitted(this.db, row.task_id, row.run_id, 'pick')
		)
			this.transaction(() => requeuePickedAsset(this.db, row.task_id))
		this.pump()
		return this.snapshot(workId)
	}

	redoChapter(workId: string, chapterId: string): ProductionSnapshot {
		const task = this.get<TaskRow>(
			"SELECT * FROM task WHERE work_id = ? AND kind = 'chapter' AND ref_id = ?",
			workId,
			chapterId,
		)
		if (!task) throw { code: 'not_found', message: '制作队列中找不到这一章' }
		if (task.status === 'running')
			throw { code: 'stale_revision', message: '这一章正在制作，请稍后重做' }
		const work = this.work(workId)
		const first = this.get<{ chapter_id: string }>(
			'SELECT chapter_id FROM chapter WHERE work_id = ? ORDER BY ord LIMIT 1',
			workId,
		)?.chapter_id
		if (
			work.status === 'awaiting_confirm' &&
			!(
				work.reason === 'confirm_first' &&
				first === chapterId &&
				task.status === 'done'
			)
		)
			throw { code: 'invalid_config', message: '请先处理确认点，再重做章节' }
		this.transaction(() => {
			this.exec(
				`UPDATE task SET status = 'queued', phase = 'queued', attempts = 0, desensitized = 0,
				error_type = NULL, priority = (SELECT MAX(priority) + 1 FROM task WHERE work_id = ? AND kind = 'chapter')
				WHERE task_id = ?`,
				workId,
				task.task_id,
			)
			this.exec(
				"UPDATE chapter SET flagged = 0, user_state = 'waiting' WHERE work_id = ? AND chapter_id = ?",
				workId,
				chapterId,
			)
			if (work.status === 'awaiting_confirm') this.resumeWork(workId)
			if (work.status === 'done') this.requeueWork(workId)
			else if (
				work.reason === 'chapter_failed' &&
				!this.get(
					"SELECT 1 FROM task WHERE work_id = ? AND kind = 'chapter' AND status = 'needs_attention'",
					workId,
				)
			)
				this.resumeWork(workId)
		})
		this.pump()
		return this.snapshot(workId)
	}

	snapshot(workId: string): ProductionSnapshot {
		const work = this.work(workId)
		const rows = this.all<{
			chapter_id: string
			user_state: 'waiting' | 'producing' | 'published'
			flagged: number
			prioritized: number
			placeholder: number
			task_id: string
			phase: keyof typeof shownStep
		}>(
			`SELECT c.chapter_id, c.user_state, c.flagged, c.prioritized, c.placeholder, t.task_id, t.phase
			FROM chapter c JOIN task t ON t.work_id = c.work_id AND t.kind = 'chapter' AND t.ref_id = c.chapter_id
			WHERE c.work_id = ? ORDER BY c.ord`,
			workId,
		)
		let blockedChapterId: string | undefined
		const chapters = rows.map((row): ProductionChapter => {
			const issue = row.flagged ? this.chapterIssue(row) : undefined
			if (work.reason === 'chapter_failed' && this.failed(row.task_id)) {
				blockedChapterId = row.chapter_id
			}
			const base = {
				chapterId: row.chapter_id,
				priority: row.prioritized === 1,
				...(issue ? { issue } : {}),
			}
			if (row.user_state === 'producing') {
				return { ...base, status: 'producing', step: shownStep[row.phase] }
			}
			return { ...base, status: row.user_state }
		})
		const [phase, status] = this.phaseOf(workId, work)
		return {
			workId,
			phase,
			status,
			chapters,
			...(blockedChapterId ? { blockedChapterId } : {}),
			visual: null,
		}
	}

	runLog(workId: string): RunLogEntry[] {
		return this.all<{
			run_id: string
			kind: 'chapter' | 'image'
			ref: string
			status: string
			error_type: string | null
			error_message: string | null
			meta: string
		}>(
			`SELECT run_id, kind, ref, status, error_type, error_message, meta FROM run
			WHERE work_id = ? ORDER BY started_at, rowid`,
			workId,
		).map((run) => {
			const meta = JSON.parse(run.meta) as {
				errorKind?: IssueKind
				stepKinds?: Record<string, IssueKind>
			}
			return {
				runId: run.run_id,
				kind: run.kind,
				ref: run.ref,
				status: run.status,
				errorType: run.error_type,
				errorMessage: run.error_message,
				errorKind: meta.errorKind ?? null,
				steps: this.all<{
					role: string
					purpose: string
					status: string
					error_type: string | null
					error_message: string | null
				}>(
					'SELECT role, purpose, status, error_type, error_message FROM run_step WHERE run_id = ? ORDER BY seq',
					run.run_id,
				).map((step) => ({
					role: step.role,
					purpose: step.purpose,
					status: step.status,
					errorType: step.error_type,
					errorMessage: step.error_message,
					errorKind: meta.stepKinds?.[step.purpose] ?? null,
				})),
			}
		})
	}

	async idle(): Promise<void> {
		while (this.running.size > 0) await Promise.race(this.running)
	}

	get busy() {
		return this.running.size > 0
	}

	wake() {
		this.pump()
	}

	dispose() {
		this.disposed = true
		for (const { controller } of this.inflight.values()) controller.abort()
		this.inflight.clear()
	}

	private pump() {
		if (this.disposed) return
		if (this.slot && !this.slot.granted()) {
			this.onChange?.()
			return
		}
		this.acquireSlot()
		const workId = this.slot?.workId ?? null
		const active = this.get<{ work_id: string }>(
			"SELECT work_id FROM work WHERE status = 'active' AND (? IS NULL OR work_id = ?)",
			workId,
			workId,
		)
		if (
			active &&
			!this.get(
				"SELECT 1 FROM task WHERE work_id = ? AND kind = 'chapter' AND status = 'running'",
				active.work_id,
			)
		) {
			const next = this.nextChapter(active.work_id)
			if (next)
				this.launch(next.task, () => this.runChapter(next.task, next.link))
		}
		this.dispatchImages()
		this.onChange?.()
	}

	private acquireSlot() {
		if (this.get("SELECT 1 FROM work WHERE status = 'active'")) return
		const workId = this.slot?.workId ?? null
		const next = this.get<{ work_id: string }>(
			`SELECT work_id FROM work w WHERE status = 'queued'
			AND (? IS NULL OR work_id = ?)
			AND EXISTS (SELECT 1 FROM task t WHERE t.work_id = w.work_id AND t.kind = 'chapter')
			ORDER BY queue_pos LIMIT 1`,
			workId,
			workId,
		)
		if (!next) return
		this.transaction(() => {
			this.exec(
				"UPDATE work SET status = 'active', pause_reason = NULL WHERE work_id = ?",
				next.work_id,
			)
			this.exec(
				"UPDATE task SET status = 'queued' WHERE work_id = ? AND status IN ('interrupted', 'cancelled')",
				next.work_id,
			)
		})
	}

	private nextChapter(workId: string) {
		// Until the first chapter is published, nothing past it runs: the creator may stop at confirm point 2.
		const candidates = this.all<TaskRow & { prioritized: number }>(
			`SELECT t.*, c.prioritized FROM task t
			JOIN chapter c ON c.work_id = t.work_id AND c.chapter_id = t.ref_id
			WHERE t.work_id = ? AND t.kind = 'chapter' AND t.status = 'queued' AND t.phase <> 'await_draw'
			AND (c.ord = (SELECT MIN(ord) FROM chapter WHERE work_id = t.work_id)
				OR EXISTS (SELECT 1 FROM chapter f WHERE f.work_id = t.work_id AND f.user_state = 'published'
					AND f.ord = (SELECT MIN(ord) FROM chapter WHERE work_id = t.work_id)))
			ORDER BY t.priority DESC, c.ord`,
			workId,
		)
		for (const task of candidates) {
			const deps = this.all<{ soft: number; status: string; phase: string }>(
				`SELECT d.soft, t.status, t.phase FROM task_dep d JOIN task t ON t.task_id = d.depends_on
				WHERE d.task_id = ?`,
				task.task_id,
			)
			let link: ChapterLink = 'none'
			const ready = deps.every((dep) => {
				if (!dep.soft) return dep.status === 'done'
				if (!['queued', 'write'].includes(dep.phase)) {
					link = 'previous'
					return true
				}
				link = 'preview-summary'
				return task.prioritized === 1
			})
			if (ready) return { task, link }
		}
		return undefined
	}

	private dispatchImages() {
		const workId = this.slot?.workId ?? null
		// Base assets draw `baseWeight` candidates concurrently inside one task
		// (spec §4.6), so a running base draw occupies that many generation slots
		// while variants occupy one — the accounting below keeps the total number
		// of concurrent generations within imageConcurrency. The weight is capped
		// at the concurrency itself: a degenerate concurrency-1 configuration
		// must not starve base tasks forever — they draw one candidate instead.
		const baseWeight = Math.min(2, Math.max(1, this.imageConcurrency))
		const weight = `(SELECT CASE WHEN a2.base_key IS NULL THEN ${baseWeight} ELSE 1 END FROM asset a2
			WHERE a2.work_id = t.work_id AND a2.asset_key = t.ref_id)`
		let slots =
			this.imageConcurrency -
			Number(
				this.get<{ n: number }>(
					`SELECT COALESCE(SUM(${weight}), 0) AS n FROM task t
					WHERE t.kind = 'image' AND t.status = 'running' AND (? IS NULL OR t.work_id = ?)`,
					workId,
					workId,
				)?.n,
			)
		const queued = this.all<
			TaskRow & { base_status: string | null; weight: number }
		>(
			`SELECT t.*, b.status AS base_status,
				CASE WHEN a.base_key IS NULL THEN ${baseWeight} ELSE 1 END AS weight
			FROM task t
			JOIN work w ON w.work_id = t.work_id
			JOIN asset a ON a.work_id = t.work_id AND a.asset_key = t.ref_id
			LEFT JOIN asset b ON b.work_id = a.work_id AND b.asset_key = a.base_key
			WHERE t.kind = 'image' AND t.status = 'queued' AND w.status IN ('active', 'awaiting_confirm')
				AND (? IS NULL OR (t.work_id = ? AND w.status = 'active'))
				AND (a.base_key IS NULL OR b.status IN ('drawn', 'stale', 'placeholder'))
			ORDER BY t.priority DESC, t.seq`,
			workId,
			workId,
		)
		for (const task of queued) {
			if (slots < task.weight) break
			slots -= task.weight
			this.launch(task, () =>
				this.runImage(task, task.base_status === 'placeholder'),
			)
		}
	}

	private launch(task: TaskRow, body: () => Promise<void>) {
		const runId = randomUUID()
		const controller = new AbortController()
		const kind = task.kind
		if (kind === 'image' && task.run_id) {
			const prior = this.get<{
				error_type: string | null
				framingRecovery: string | null
			}>(
				"SELECT error_type, json_extract(meta, '$.framingRecovery') AS framingRecovery FROM run WHERE run_id = ?",
				task.run_id,
			)
			task.framingRecovery =
				task.error_type === 'portrait_framing' &&
				(prior?.error_type === 'portrait_framing' ||
					prior?.error_type === 'placeholder')
					? runId
					: (prior?.framingRecovery ?? undefined)
		}
		this.transaction(() => {
			this.exec(
				`INSERT INTO run (run_id, work_id, kind, ref, status, started_at, meta)
				VALUES (?, ?, ?, ?, 'running', ?, ?)`,
				runId,
				task.work_id,
				kind,
				task.ref_id,
				this.now(),
				JSON.stringify({
					taskId: task.task_id,
					phase: task.phase,
					framingRecovery: task.framingRecovery,
				}),
			)
			this.exec(
				`UPDATE task SET status = 'running', run_id = ?, starts = starts + 1,
				started_at = ? WHERE task_id = ?`,
				runId,
				this.now(),
				task.task_id,
			)
			if (kind === 'chapter') {
				this.exec(
					"UPDATE chapter SET user_state = 'producing' WHERE work_id = ? AND chapter_id = ?",
					task.work_id,
					task.ref_id,
				)
			} else {
				this.exec(
					"UPDATE asset SET status = 'drawing' WHERE work_id = ? AND asset_key = ?",
					task.work_id,
					task.ref_id,
				)
			}
		})
		task.run_id = runId
		this.inflight.set(task.task_id, { runId, controller })
		const done = body()
			.catch(() => undefined)
			.finally(() => {
				this.running.delete(done)
				if (this.inflight.get(task.task_id)?.runId === runId) {
					this.inflight.delete(task.task_id)
				}
				this.pump()
			})
		this.running.add(done)
	}

	private current(task: TaskRow) {
		return (
			!this.disposed && this.inflight.get(task.task_id)?.runId === task.run_id
		)
	}

	private async attempt<T>(
		task: TaskRow,
		purpose: string,
		call: (
			desensitized: boolean,
			signal: AbortSignal,
			execution: RunExecution,
			startedAt: number,
		) => Promise<T>,
	): Promise<{ ok: true; value: T } | { ok: false; error: Error } | null> {
		const signal = this.inflight.get(task.task_id)?.controller.signal
		if (!signal) return null
		const maxStageRetries = this.runPolicy?.maxRetries ?? transientRetries
		const execution = createRunExecution(
			{
				signal,
				...(this.runPolicy?.deadlineMs !== undefined
					? { deadlineMs: this.runPolicy.deadlineMs }
					: {}),
				maxRetries: maxStageRetries,
				retryOwner: this.runPolicy?.retryOwner ?? 'scheduler',
			},
			this.now,
		)
		try {
			for (;;) {
				const started = this.now()
				const retriesBeforeCall = execution.retriesUsed()
				try {
					const value = await withAgentWorkflow(
						() =>
							call(
								task.desensitized === 1,
								execution.signal,
								execution,
								started,
							),
						task.run_id ?? undefined,
					)
					if (!this.current(task)) return null
					if (!this.checkpointCommitted(task, purpose))
						this.step(task, purpose, started, 'completed')
					return { ok: true, value }
				} catch (cause) {
					if (!this.current(task)) return null
					const rawError =
						cause instanceof Error ? cause : new Error(String(cause))
					const error =
						execution.timedOut() && failureKind(rawError) !== 'timed_out'
							? new ProductionTaskError(
									'final',
									`Stage ${purpose} timed out`,
									'timed_out',
									{
										retriesUsed: execution.retriesUsed(),
										retryOwner: execution.retryOwner,
									},
								)
							: rawError
					if (
						this.runPolicy?.maxRetries !== undefined &&
						error instanceof ProductionTaskError &&
						error.retriesUsed
					) {
						const alreadyDebited = execution.retriesUsed() - retriesBeforeCall
						const unrecorded = Math.max(0, error.retriesUsed - alreadyDebited)
						if (unrecorded > 0) {
							execution.absorbRetries(
								unrecorded,
								error.retryOwner ?? 'transport',
								error.message,
							)
						}
					}
					const kind = budgetRefusal(error)
						? 'budget_paused'
						: error instanceof ProductionTaskError
							? error.kind
							: 'final'
					this.step(task, purpose, started, 'failed', kind, error.message)
					this.recordStepKind(task, purpose, failureKind(error))
					if (
						kind === 'transient' &&
						task.attempts < maxStageRetries &&
						execution.canRetry('scheduler', true) &&
						execution.consumeRetry('scheduler', {
							errorCode: failureKind(error),
							reason: error.message,
						}) !== null
					) {
						task.attempts++
						this.exec(
							'UPDATE task SET attempts = ? WHERE task_id = ?',
							task.attempts,
							task.task_id,
						)
						continue
					}
					if (
						kind === 'moderation' &&
						task.kind === 'image' &&
						task.desensitized === 0
					) {
						task.desensitized = 1
						this.exec(
							'UPDATE task SET desensitized = 1 WHERE task_id = ?',
							task.task_id,
						)
						continue
					}
					return { ok: false, error }
				}
			}
		} finally {
			execution.dispose()
		}
	}

	private checkpointCommitted(task: TaskRow, stage: string) {
		return (
			(stage === 'write' || stage === 'review') &&
			productionCheckpointCommitted(this.db, task.task_id, task.run_id, stage)
		)
	}

	private async runChapter(task: TaskRow, link: ChapterLink) {
		const start =
			task.phase === 'queued' ? 0 : steps.indexOf(task.phase as ChapterStep)
		for (const name of steps.slice(start)) {
			this.exec(
				'UPDATE task SET phase = ? WHERE task_id = ?',
				name,
				task.task_id,
			)
			task.phase = name
			this.onChange?.()
			const result = await this.attempt(
				task,
				name,
				(_desensitized, signal, execution, startedAt) => {
					const context: StepContext = {
						workId: task.work_id,
						chapterId: task.ref_id,
						link,
						resumingBudget: task.error_type === 'budget_paused',
						recordStepIssue: (detail: string) => {
							if (!this.current(task)) return
							this.recordStepIssue(task, name, detail)
						},
						signal,
						execution,
						...(name !== 'stage' &&
							task.run_id && {
								attempt: {
									taskId: task.task_id,
									runId: task.run_id,
									startedAt,
								},
							}),
					}
					return name === 'stage'
						? this.worker.stage({
								...context,
								recordStageTrim: (trimmed) => {
									if (!this.current(task)) return
									this.exec(
										"UPDATE run SET meta = json_set(meta, '$.stageTrim', json(?)) WHERE run_id = ?",
										JSON.stringify(trimmed),
										task.run_id,
									)
								},
							})
						: this.worker[name](context).then(() => [])
				},
			)
			if (!result) return
			if (!result.ok) {
				this.transaction(() => this.failChapter(task, result.error))
				return
			}
			if (this.checkpointCommitted(task, name)) {
				task.attempts = 0
				task.error_type = null
				continue
			}
			this.transaction(() => {
				task.attempts = 0
				task.error_type = null
				this.exec(
					'UPDATE task SET phase = ?, attempts = 0, error_type = NULL WHERE task_id = ?',
					nextPhase[name],
					task.task_id,
				)
				if (this.stepIssueReported(task, name)) {
					this.exec(
						'UPDATE chapter SET flagged = 1 WHERE work_id = ? AND chapter_id = ?',
						task.work_id,
						task.ref_id,
					)
				}
				if (name !== 'stage') return
				for (const item of result.value) {
					const imageTask = this.ensureImageTask(
						task.work_id,
						item,
						task.ref_id,
					)
					this.addDep(task.task_id, imageTask, false)
					const settled = this.get<{ status: string; asset: string }>(
						`SELECT t.status, a.status AS asset FROM task t
						JOIN asset a ON a.work_id = t.work_id AND a.asset_key = t.ref_id WHERE t.task_id = ?`,
						imageTask,
					)
					if (settled?.asset === 'placeholder') {
						this.flagFromImage(task.task_id, task.work_id, 'placeholder')
					} else if (settled?.status === 'needs_attention') {
						this.flagFromImage(task.task_id, task.work_id, 'unsupported')
					}
				}
				this.exec(
					"UPDATE task SET status = 'queued', run_id = NULL WHERE task_id = ?",
					task.task_id,
				)
				this.endRun(task, 'done')
				this.inflight.delete(task.task_id)
				this.maybePublish(task.task_id)
			})
		}
	}

	private async runImage(task: TaskRow, basePlaceholder: boolean) {
		const asset = this.get<{ kind: DrawJob['kind']; base_key: string | null }>(
			'SELECT kind, base_key FROM asset WHERE work_id = ? AND asset_key = ?',
			task.work_id,
			task.ref_id,
		)
		if (!asset) return
		const job: DrawJob = {
			assetId: task.ref_id,
			kind: asset.kind,
			...(asset.base_key ? { baseAssetId: asset.base_key } : {}),
		}
		const result = await this.attempt(
			task,
			'draw',
			async (desensitized, signal) =>
				basePlaceholder
					? this.worker.placeholder(job, basePlaceholderIssue, signal)
					: (await this.worker.isDrawn(task.work_id, job))
						? ({ status: 'drawn' } as const)
						: this.worker.draw(job, {
								workId: task.work_id,
								desensitized,
								resumingBudget: task.error_type === 'budget_paused',
								replacePlaceholder:
									task.error_type === 'placeholder' ||
									task.error_type === 'portrait_framing',
								framingRecovery: task.framingRecovery,
								signal,
							}),
		)
		if (!result) return
		let outcome: ImageJobResult
		let reason:
			| 'budget_paused'
			| 'reasoning_limit'
			| 'portrait_framing'
			| undefined
		// The creator-facing kind of the failure, when there is one.
		let errorKind: IssueKind | undefined
		if (result.ok) {
			outcome = result.value
			if (
				outcome.status === 'unsupported' &&
				outcome.issue === spriteFrameIssue
			) {
				reason = 'portrait_framing'
				errorKind = 'portrait_framing'
			}
		} else if (budgetRefusal(result.error)) {
			outcome = { status: 'unsupported', issue: result.error.message }
			reason = 'budget_paused'
			errorKind = 'budget_paused'
		} else if (
			result.error instanceof ProductionTaskError &&
			result.error.kind === 'reasoning_limit'
		) {
			outcome = { status: 'unsupported', issue: result.error.message }
			reason = 'reasoning_limit'
			errorKind = 'reasoning_limit'
		} else {
			errorKind = failureKind(result.error)
			const signal = this.inflight.get(task.task_id)?.controller.signal
			if (!signal) return
			try {
				outcome = await this.worker.placeholder(
					job,
					result.error.message,
					signal,
				)
			} catch (error) {
				outcome = {
					status: 'unsupported',
					issue: error instanceof Error ? error.message : String(error),
				}
			}
			if (!this.current(task)) return
		}
		this.transaction(() => {
			this.settleImage(
				task,
				outcome.status,
				'issue' in outcome ? outcome.issue : undefined,
				outcome.status === 'placeholder' ? outcome.reason : reason,
				errorKind,
			)
			if (outcome.status === 'needs_attention' && outcome.candidates?.length)
				this.exec(
					`UPDATE run SET meta = json_set(meta, '$.attentionCandidates', json(?)) WHERE run_id = ?`,
					JSON.stringify(outcome.candidates),
					task.run_id,
				)
			this.inflight.delete(task.task_id)
		})
	}

	private settleImage(
		task: TaskRow,
		outcome: ImageJobResult['status'],
		issue?: string,
		reason?:
			| 'matting_unavailable'
			| 'budget_paused'
			| 'reasoning_limit'
			| 'portrait_framing',
		errorKind?: IssueKind,
	) {
		const terminal = outcome === 'unsupported' || outcome === 'needs_attention'
		const assetStatus = outcome === 'unsupported' ? 'failed' : outcome
		this.exec(
			`UPDATE asset SET status = ?, draw_count = draw_count + ?
			WHERE work_id = ? AND asset_key = ?`,
			assetStatus,
			outcome === 'drawn' ? 1 : 0,
			task.work_id,
			task.ref_id,
		)
		this.exec(
			`UPDATE task SET status = ?, error_type = ?, ended_at = ?,
			done_once = CASE WHEN ? = 'done' THEN 1 ELSE done_once END WHERE task_id = ?`,
			terminal ? 'needs_attention' : 'done',
			outcome === 'drawn'
				? null
				: reason && reason !== 'matting_unavailable'
					? reason
					: outcome,
			this.now(),
			terminal ? 'needs_attention' : 'done',
			task.task_id,
		)
		this.endRun(
			task,
			terminal ? 'needs_attention' : 'done',
			outcome === 'drawn' ? undefined : (reason ?? outcome),
			issue,
		)
		if (outcome !== 'drawn')
			this.endRunKind(
				task,
				errorKind ??
					(outcome === 'needs_attention'
						? 'image_needs_pick'
						: outcome === 'placeholder' && reason === 'matting_unavailable'
							? 'matting_unavailable'
							: outcome === 'placeholder'
								? 'placeholder'
								: 'unknown'),
			)
		const dependents = this.all<{ task_id: string }>(
			"SELECT d.task_id FROM task_dep d JOIN task t ON t.task_id = d.task_id WHERE d.depends_on = ? AND t.kind = 'chapter'",
			task.task_id,
		)
		for (const { task_id } of dependents) {
			this.flagFromImage(task_id, task.work_id, outcome)
			this.maybePublish(task_id)
		}
		if (outcome === 'unsupported') {
			const work = this.work(task.work_id)
			if (
				['active', 'queued'].includes(work.status) ||
				(reason === 'budget_paused' && work.reason === 'image_unsupported')
			)
				this.setWork(
					task.work_id,
					'paused',
					reason === 'budget_paused' ? reason : 'image_unsupported',
				)
		}
	}

	private flagFromImage(
		chapterTaskId: string,
		workId: string,
		outcome: ImageJobResult['status'],
	) {
		if (outcome === 'drawn') return
		this.exec(
			`UPDATE chapter SET flagged = 1, placeholder = CASE WHEN ? = 'placeholder' THEN 1 ELSE placeholder END
			WHERE work_id = ? AND chapter_id = (SELECT ref_id FROM task WHERE task_id = ?)`,
			outcome,
			workId,
			chapterTaskId,
		)
	}

	private failChapter(task: TaskRow, error: Error) {
		const budget = budgetRefusal(error)
		const kind = budget
			? 'budget_paused'
			: error instanceof ProductionTaskError
				? error.kind
				: 'final'
		this.exec(
			"UPDATE task SET status = 'needs_attention', error_type = ?, ended_at = ? WHERE task_id = ?",
			kind,
			this.now(),
			task.task_id,
		)
		this.endRun(task, 'needs_attention', kind, error.message)
		this.endRunKind(task, failureKind(error))
		this.inflight.delete(task.task_id)
		this.exec(
			'UPDATE chapter SET flagged = 1 WHERE work_id = ? AND chapter_id = ?',
			task.work_id,
			task.ref_id,
		)
		this.setWork(
			task.work_id,
			'paused',
			budget ? 'budget_paused' : 'chapter_failed',
		)
	}

	private maybePublish(chapterTaskId: string) {
		const task = this.get<TaskRow>(
			"SELECT * FROM task WHERE task_id = ? AND kind = 'chapter' AND status = 'queued' AND phase = 'await_draw'",
			chapterTaskId,
		)
		if (
			!task ||
			this.get(
				`SELECT 1 FROM task_dep d JOIN task t ON t.task_id = d.depends_on
				WHERE d.task_id = ? AND d.soft = 0 AND t.status <> 'done'`,
				chapterTaskId,
			)
		) {
			return
		}
		this.exec(
			"UPDATE task SET status = 'done', phase = 'done', done_once = 1, ended_at = ? WHERE task_id = ?",
			this.now(),
			chapterTaskId,
		)
		const placeholder = this.get(
			`SELECT 1 FROM task_dep d JOIN task i ON i.task_id = d.depends_on
			JOIN asset a ON a.work_id = i.work_id AND a.asset_key = i.ref_id
			WHERE d.task_id = ? AND i.kind = 'image' AND a.status = 'placeholder'`,
			task.task_id,
		)
		this.exec(
			"UPDATE chapter SET user_state = 'published', placeholder = ?, flagged = CASE WHEN ? = 1 THEN 1 ELSE flagged END WHERE work_id = ? AND chapter_id = ?",
			Number(!!placeholder),
			Number(!!placeholder),
			task.work_id,
			task.ref_id,
		)
		const work = this.work(task.work_id)
		const first =
			this.get<{ ord: number }>(
				'SELECT MIN(ord) AS ord FROM chapter WHERE work_id = ?',
				task.work_id,
			)?.ord ===
			this.get<{ ord: number }>(
				'SELECT ord FROM chapter WHERE work_id = ? AND chapter_id = ?',
				task.work_id,
				task.ref_id,
			)?.ord
		if (first && work.status === 'active') {
			this.setWork(task.work_id, 'awaiting_confirm', 'confirm_first')
		} else if (
			!this.get(
				"SELECT 1 FROM task WHERE work_id = ? AND kind = 'chapter' AND status <> 'done'",
				task.work_id,
			)
		) {
			this.setWork(task.work_id, 'done', null)
		}
	}

	private interrupt(task: TaskRow) {
		this.inflight.get(task.task_id)?.controller.abort()
		this.inflight.delete(task.task_id)
		interruptTask(this.db, task, this.now())
	}

	private step(
		task: TaskRow,
		purpose: string,
		started: number,
		status: 'completed' | 'failed',
		errorType?: string,
		errorMessage?: string,
	) {
		this.exec(
			`INSERT INTO run_step (step_id, run_id, seq, operation_name, role, purpose, status,
			error_type, error_message, started_at, ended_at)
			SELECT ?, ?, COALESCE(MAX(seq), 0) + 1, ?, ?, ?, ?, ?, ?, ?, ? FROM run_step WHERE run_id = ?`,
			randomUUID(),
			task.run_id,
			purpose === 'draw' ? 'generate_content' : 'chat',
			roles[purpose as keyof typeof roles],
			purpose,
			status,
			errorType ?? null,
			errorMessage ?? null,
			started,
			this.now(),
			task.run_id,
		)
	}

	/**
	 * The structured issue kind rides in the run's JSON meta (keyed by step
	 * purpose) so the contract layer never re-parses formatted messages.
	 */
	private recordStepKind(task: TaskRow, purpose: string, kind: IssueKind) {
		if (!task.run_id) return
		this.exec(
			`UPDATE run SET meta = json_set(meta, '$.stepKinds.' || ?, ?) WHERE run_id = ?`,
			purpose,
			kind,
			task.run_id,
		)
	}

	/**
	 * Soft step issues accumulate in the run meta as a JSON array per step
	 * purpose. The step still completes; the flagging happens when the step
	 * transaction closes (see runChapter), and `chapterIssue` surfaces the
	 * details while the chapter waits on nothing.
	 */
	private recordStepIssue(task: TaskRow, purpose: string, detail: string) {
		if (!task.run_id) return
		const row = this.get<{ meta: string }>(
			'SELECT meta FROM run WHERE run_id = ?',
			task.run_id,
		)
		const meta = JSON.parse(row?.meta ?? '{}') as {
			stepIssues?: Record<string, string[]>
		}
		const issues = meta.stepIssues ?? {}
		issues[purpose] = [...(issues[purpose] ?? []), detail]
		meta.stepIssues = issues
		this.exec(
			'UPDATE run SET meta = ? WHERE run_id = ?',
			JSON.stringify(meta),
			task.run_id,
		)
	}

	private stepIssueReported(task: TaskRow, purpose: string) {
		if (!task.run_id) return false
		return !!this.get(
			`SELECT 1 FROM run WHERE run_id = ?
			AND json_type(meta, '$.stepIssues.' || ?) = 'array'
			AND json_array_length(json_extract(meta, '$.stepIssues.' || ?)) > 0`,
			task.run_id,
			purpose,
			purpose,
		)
	}

	private endRunKind(task: TaskRow, kind: IssueKind) {
		if (!task.run_id) return
		this.exec(
			`UPDATE run SET meta = json_set(meta, '$.errorKind', ?) WHERE run_id = ?`,
			kind,
			task.run_id,
		)
	}

	private endRun(
		task: TaskRow,
		status: 'done' | 'needs_attention' | 'interrupted',
		errorType?: string,
		errorMessage?: string,
	) {
		this.exec(
			`UPDATE run SET status = ?, ended_at = ?, error_type = ?, error_message = ?
			WHERE run_id = ? AND status = 'running'`,
			status,
			this.now(),
			errorType ?? null,
			errorMessage ?? null,
			task.run_id,
		)
	}

	private ensureImageTask(
		workId: string,
		item: ImageQueueItem,
		chapterId?: string,
	) {
		this.exec(
			`INSERT INTO asset (work_id, asset_key, kind, base_key, chapter_id)
			VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
			workId,
			item.assetId,
			assetKind[item.kind],
			'baseAssetId' in item ? item.baseAssetId : null,
			chapterId ?? null,
		)
		const existing = this.get<{ task_id: string }>(
			"SELECT task_id FROM task WHERE work_id = ? AND kind = 'image' AND ref_id = ?",
			workId,
			item.assetId,
		)
		if (existing) return existing.task_id
		const taskId = this.insertTask(workId, 'image', item.assetId)
		const previous = this.get<{ error_type: string | null }>(
			"SELECT error_type FROM run WHERE work_id = ? AND kind = 'image' AND ref = ? ORDER BY rowid DESC LIMIT 1",
			workId,
			item.assetId,
		)
		if (previous?.error_type === 'budget_paused')
			this.exec(
				"UPDATE task SET error_type = 'budget_paused' WHERE task_id = ?",
				taskId,
			)
		return taskId
	}

	private insertTask(
		workId: string,
		kind: 'chapter' | 'image',
		refId: string,
		priority = 0,
	) {
		const taskId = randomUUID()
		this.exec(
			`INSERT INTO task (task_id, work_id, kind, ref_id, priority, created_at, seq)
			SELECT ?, ?, ?, ?, ?, ?, COALESCE(MAX(seq), 0) + 1 FROM task`,
			taskId,
			workId,
			kind,
			refId,
			priority,
			this.now(),
		)
		return taskId
	}

	private addDep(taskId: string, dependsOn: string, soft: boolean) {
		this.exec(
			'INSERT INTO task_dep (task_id, depends_on, soft) VALUES (?, ?, ?) ON CONFLICT DO NOTHING',
			taskId,
			dependsOn,
			soft ? 1 : 0,
		)
	}

	private requeueRecoverablePlaceholders(workId: string) {
		const images = this.all<{
			task_id: string
			ref_id: string
			recovery: string
		}>(
			`WITH RECURSIVE placeholders AS (
				SELECT i.task_id, i.ref_id, a.base_key, r.error_message
				FROM task i JOIN run r ON r.run_id = i.run_id
				JOIN asset a ON a.work_id = i.work_id AND a.asset_key = i.ref_id
				WHERE i.work_id = ? AND i.kind = 'image' AND i.status = 'done'
					AND i.error_type = 'placeholder' AND r.error_type = 'placeholder' AND a.status = 'placeholder'
			), repair(task_id, ref_id, recovery) AS (
				SELECT i.task_id, i.ref_id,
					CASE WHEN i.error_message = ? THEN 'portrait_framing' ELSE 'placeholder' END
				FROM placeholders i
				WHERE (i.error_message LIKE '[reasoning_limit] %' OR i.error_message = ?)
					AND EXISTS (SELECT 1 FROM task_dep d JOIN task c ON c.task_id = d.task_id
						WHERE d.depends_on = i.task_id AND d.soft = 0 AND c.kind = 'chapter')
				UNION
				SELECT i.task_id, i.ref_id, 'placeholder' FROM placeholders i JOIN repair b ON i.base_key = b.ref_id
				WHERE i.error_message = ?
			)
			SELECT task_id, ref_id, recovery FROM repair`,
			workId,
			spriteFrameIssue,
			spriteFrameIssue,
			basePlaceholderIssue,
		)
		if (images.length === 0) return false
		for (const { task_id, ref_id, recovery } of images) {
			this.exec(
				"UPDATE task SET status = 'queued', attempts = 0, error_type = ? WHERE task_id = ?",
				recovery,
				task_id,
			)
			this.exec(
				"UPDATE asset SET status = 'pending' WHERE work_id = ? AND asset_key = ?",
				workId,
				ref_id,
			)
			this.exec(
				`UPDATE chapter SET user_state = 'producing' WHERE work_id = ? AND chapter_id IN
					(SELECT c.ref_id FROM task c JOIN task_dep d ON d.task_id = c.task_id
					WHERE d.depends_on = ? AND d.soft = 0 AND c.kind = 'chapter' AND c.status = 'done')`,
				workId,
				task_id,
			)
			this.exec(
				`UPDATE task SET status = 'queued', phase = 'await_draw' WHERE kind = 'chapter' AND status = 'done'
					AND task_id IN (SELECT task_id FROM task_dep WHERE depends_on = ? AND soft = 0)`,
				task_id,
			)
		}
		return true
	}

	private resumeWork(workId: string) {
		this.transaction(() => this.restageOversizedChapters(workId))
		if (
			!this.get(
				"SELECT 1 FROM task WHERE work_id = ? AND kind = 'chapter' AND status <> 'done'",
				workId,
			)
		) {
			this.setWork(workId, 'done', null)
		} else {
			const failure = this.get<{ error_type: string }>(
				`SELECT error_type FROM task WHERE work_id = ? AND kind = 'image'
				AND status = 'needs_attention' AND COALESCE(error_type, '') <> 'needs_attention'
				ORDER BY (error_type = 'budget_paused') DESC LIMIT 1`,
				workId,
			)
			if (failure)
				this.setWork(
					workId,
					'paused',
					failure.error_type === 'budget_paused'
						? 'budget_paused'
						: 'image_unsupported',
				)
			else this.requeueWork(workId)
		}
	}

	private restageOversizedChapters(workId: string) {
		const budget = this.imageBudget?.(workId)
		if (budget === undefined) return
		const pending = this.all<{
			task_id: string
			ref_id: string
			asset_key: string
			error_type: string | null
		}>(
			`SELECT c.task_id, c.ref_id, a.asset_key, i.error_type FROM task c
			JOIN task_dep d ON d.task_id = c.task_id AND d.soft = 0
			JOIN task i ON i.task_id = d.depends_on AND i.kind = 'image'
			JOIN asset a ON a.work_id = i.work_id AND a.asset_key = i.ref_id
			WHERE c.work_id = ? AND c.kind = 'chapter' AND c.phase = 'await_draw'
				AND c.status NOT IN ('done', 'running') AND a.status NOT IN ('drawn', 'placeholder')
			`,
			workId,
		)
		const byChapter = new Map<string, { ref_id: string; count: number }>()
		for (const image of pending) {
			const chapter = byChapter.get(image.task_id) ?? {
				ref_id: image.ref_id,
				count: 0,
			}
			chapter.count++
			byChapter.set(image.task_id, chapter)
		}
		for (const [taskId, chapter] of byChapter) {
			if (chapter.count <= budget) continue
			const oldImages = this.all<{ depends_on: string }>(
				'SELECT depends_on FROM task_dep WHERE task_id = ? AND soft = 0',
				taskId,
			)
			this.exec(`DELETE FROM task_dep WHERE task_id = ? AND soft = 0`, taskId)
			this.exec(
				`UPDATE task SET phase = 'stage', status = 'queued', attempts = 0, desensitized = 0,
					error_type = NULL, run_id = NULL WHERE task_id = ?`,
				taskId,
			)
			this.exec(
				'UPDATE chapter SET flagged = 0, placeholder = 0 WHERE work_id = ? AND chapter_id = ?',
				workId,
				chapter.ref_id,
			)
			for (const { depends_on } of oldImages)
				this.exec(
					`DELETE FROM task WHERE task_id = ? AND kind = 'image' AND status NOT IN ('running', 'done')
					AND NOT EXISTS (SELECT 1 FROM task_dep d WHERE d.depends_on = task.task_id OR d.task_id = task.task_id)
					AND EXISTS (SELECT 1 FROM asset a WHERE a.work_id = task.work_id AND a.asset_key = task.ref_id AND a.chapter_id IS NOT NULL)`,
					depends_on,
				)
		}
	}

	private requeueWork(workId: string) {
		this.exec(
			`UPDATE work SET status = 'queued', pause_reason = NULL,
			queue_pos = (SELECT MIN(queue_pos) - 1 FROM work) WHERE work_id = ?`,
			workId,
		)
		this.slot?.enqueueFirst()
	}

	private setWork(
		workId: string,
		status: 'active' | 'awaiting_confirm' | 'paused' | 'done',
		reason: PauseReason | null,
	) {
		this.exec(
			'UPDATE work SET status = ?, pause_reason = ? WHERE work_id = ?',
			status,
			reason,
			workId,
		)
	}

	private work(workId: string) {
		const row = this.get<{ status: string; pause_reason: PauseReason | null }>(
			'SELECT status, pause_reason FROM work WHERE work_id = ?',
			workId,
		)
		if (!row) throw new Error(`Unknown work ${workId}`)
		return { status: row.status, reason: row.pause_reason }
	}

	private pauseReason(workId: string) {
		return this.work(workId).reason
	}

	private phaseOf(
		workId: string,
		work: { status: string; reason: PauseReason | null },
	): [WorkPhase, ProductionSnapshot['status']] {
		if (work.reason === 'confirm_visual') return ['confirm-visual', 'confirm']
		if (work.reason === 'confirm_first') return ['confirm-first', 'confirm']
		if (work.status === 'done') return ['done', 'idle']
		if (work.reason === 'crashed') return ['producing', 'stopped']
		if (
			!this.get(
				"SELECT 1 FROM task WHERE work_id = ? AND kind = 'chapter'",
				workId,
			)
		) {
			return ['preview', 'idle']
		}
		return ['producing', work.status === 'paused' ? 'stopped' : 'producing']
	}

	private failed(taskId: string) {
		return !!this.get(
			"SELECT 1 FROM task WHERE task_id = ? AND status = 'needs_attention'",
			taskId,
		)
	}

	/**
	 * The chapter's creator-facing issue. The kind is machine-readable; the
	 * detail is the raw backend text for the details disclosure only.
	 */
	private chapterIssue(row: {
		task_id: string
		placeholder: number
	}): ProductionChapter['issue'] {
		const failure = this.get<{
			error_message: string | null
			error_type: string | null
			meta_kind: unknown
		}>(
			`SELECT r.error_message, r.error_type,
				json_extract(r.meta, '$.errorKind') AS meta_kind
			FROM run r
			JOIN task t ON t.task_id = json_extract(r.meta, '$.taskId')
			WHERE r.status = 'needs_attention' AND t.status = 'needs_attention'
				AND (t.task_id = ? OR t.task_id IN (SELECT depends_on FROM task_dep WHERE task_id = ?))
			ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1`,
			row.task_id,
			row.task_id,
		)
		if (failure?.error_message) {
			return {
				kind: issueKindOf(failure.meta_kind) ?? legacyFailureKind(failure),
				detail: failure.error_message,
			}
		}
		if (row.placeholder) {
			const count =
				this.get<{ n: number }>(
					`SELECT COUNT(*) AS n FROM task_dep d JOIN task t ON t.task_id = d.depends_on
					JOIN asset a ON a.work_id = t.work_id AND a.asset_key = t.ref_id
					WHERE d.task_id = ? AND a.status = 'placeholder'`,
					row.task_id,
				)?.n ?? 0
			const matting = this.get<{ error_message: string }>(
				`SELECT r.error_message FROM task_dep d JOIN task t ON t.task_id = d.depends_on
				JOIN asset a ON a.work_id = t.work_id AND a.asset_key = t.ref_id
				JOIN run r ON r.run_id = t.run_id
				WHERE d.task_id = ? AND a.status = 'placeholder' AND r.error_type = 'matting_unavailable'
				LIMIT 1`,
				row.task_id,
			)
			return {
				kind: matting ? 'matting_unavailable' : 'placeholder',
				count,
				...(matting ? { detail: matting.error_message } : {}),
			}
		}
		const soft = this.stepIssueDetails(row.task_id)
		if (soft) return soft
		return undefined
	}

	/**
	 * Soft issue fallback: the chapter is flagged but nothing failed hard —
	 * the write/review step finished with leftovers (partial scene, surviving
	 * review blockers, a missing ledger). The details ride the run meta of the
	 * chapter's most recent run.
	 */
	private stepIssueDetails(taskId: string): ProductionChapter['issue'] {
		const row = this.get<{ meta: string }>(
			`SELECT meta FROM run WHERE kind = 'chapter' AND json_extract(meta, '$.taskId') = ?
			AND json_type(meta, '$.stepIssues') = 'object'
			ORDER BY started_at DESC, rowid DESC LIMIT 1`,
			taskId,
		)
		if (!row) return undefined
		const meta = JSON.parse(row.meta) as {
			stepIssues?: Record<string, string[]>
		}
		const details = Object.entries(meta.stepIssues ?? {}).flatMap(
			([purpose, issues]) => issues.map((detail) => `${purpose}: ${detail}`),
		)
		if (!details.length) return undefined
		return { kind: 'unknown', detail: details.join('\n') }
	}

	private transaction(body: () => void) {
		transaction(this.db, body)
	}

	private exec(sql: string, ...params: SQLInputValue[]) {
		return this.db.prepare(sql).run(...params)
	}

	private get<T = unknown>(sql: string, ...params: SQLInputValue[]) {
		return this.db.prepare(sql).get(...params) as T | undefined
	}

	private all<T>(sql: string, ...params: SQLInputValue[]) {
		return this.db.prepare(sql).all(...params) as T[]
	}
}
