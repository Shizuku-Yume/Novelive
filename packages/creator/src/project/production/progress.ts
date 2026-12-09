import type { PreparationStageId } from '@novelive/format/model'
import type {
	PreparationSnapshot,
	PreparationStage,
} from '../../contract/production'
import type { Project } from '../index'

/**
 * Live preparation progress reporter. One instance per running preparation
 * (per project root, shared across works of the series); sessions read it
 * when building their snapshot. Units are counted against deterministic
 * totals (chapters for preview, synthesis runs for synthesis, illustrations
 * for screening, image jobs for candidates); journal-reused units count as
 * done the moment their reuse is known, because the pipeline only invokes a
 * unit callback when the unit settles — reused or freshly run.
 *
 * The reporter is plain in-memory mutable state: the pipeline threads it
 * through options. The DB persistence of the state machine AND of every
 * stage's counters/window bounds (done/total/failures/startedAt/endedAt)
 * lives in `state.ts` (`preparation_state.stages` JSON, mirrored on every
 * mutation): a failed or stopped preparation keeps its per-stage detail
 * across restarts, and stage time windows survive too.
 */

export type StageCounter = {
	total: number
	done: number
	failures: number
	currentLabel?: string
}

export interface PreparationProgress {
	/** Mark a stage running; first call fixes its total. */
	begin(stage: PreparationStageId, total: number): void
	/** Set or correct the total once it becomes known exactly. */
	setTotal(stage: PreparationStageId, total: number): void
	/** One unit settled. `label` is the *next* item in flight, if known. */
	advance(
		stage: PreparationStageId,
		options?: { failed?: boolean; label?: string },
	): void
	/** A unit started; shown as the current label. */
	current(stage: PreparationStageId, label: string): void
	finish(stage: PreparationStageId): void
	failStage(stage: PreparationStageId): void
	skip(stage: PreparationStageId): void
	/** Ordered snapshot rows, all four stages once any work began. */
	stages(): PreparationStage[]
	/** Aggregate done/total across non-skipped stages (queue summary). */
	aggregate(): { done: number; total: number }
	/** The running stage as structured data — the UI formats it localized;
	 * never a pre-built string, because the reporter cannot know the locale. */
	activeStage():
		| { id: PreparationStageId; done: number; total: number }
		| undefined
	/** Subscribe to counter mutations (unit settles, stage transitions).
	 * Returns the unsubscribe. Listeners are the throttled session emitters. */
	subscribe: (listener: () => void) => () => void
}

const order: PreparationStageId[] = [
	'preview',
	'synthesis',
	'screening',
	'candidates',
]

export function createPreparationProgress(): PreparationProgress {
	const listeners = new Set<() => void>()
	const notify = () => {
		for (const listener of [...listeners]) listener()
	}
	const rows = new Map<
		PreparationStageId,
		PreparationStage & { status: PreparationStage['status'] }
	>()
	const blank = (): PreparationStage['spend'] => ({
		inputTokens: 0,
		outputTokens: 0,
		images: 0,
		referenceCostUsd: null,
	})
	const row = (id: PreparationStageId) => {
		let existing = rows.get(id)
		if (!existing) {
			existing = {
				id,
				status: 'pending',
				done: 0,
				total: 0,
				failures: 0,
				spend: blank(),
			}
			rows.set(id, existing)
		}
		return existing
	}
	return {
		begin(stage, total) {
			const r = row(stage)
			if (r.status === 'pending') {
				r.status = 'running'
				r.startedAt = Date.now()
			}
			if (total > r.total) r.total = total
			notify()
		},
		setTotal(stage, total) {
			row(stage).total = total
			notify()
		},
		advance(stage, options) {
			const r = row(stage)
			r.done += 1
			// Synthesis totals are unknowable before the units are scheduled;
			// the total tracks the settled count so done never exceeds it.
			if (r.total < r.done) r.total = r.done
			if (options?.failed) r.failures += 1
			if (options?.label !== undefined) r.currentLabel = options.label
			else delete r.currentLabel
			notify()
		},
		current(stage, label) {
			row(stage).currentLabel = label
			notify()
		},
		finish(stage) {
			const r = row(stage)
			if (r.status === 'running' || r.status === 'pending') {
				r.status = 'done'
				r.done = Math.max(r.done, r.total)
				r.total = r.done
				r.endedAt = Date.now()
				delete r.currentLabel
				notify()
			}
		},
		failStage(stage) {
			const r = row(stage)
			if (r.status === 'running' || r.status === 'pending') {
				r.status = 'failed'
				r.endedAt = Date.now()
				delete r.currentLabel
				notify()
			}
		},
		skip(stage) {
			const r = row(stage)
			if (r.status === 'pending') {
				r.status = 'skipped'
				notify()
			}
		},
		stages() {
			return order.flatMap((id) => {
				const r = rows.get(id)
				return r ? [{ ...r, spend: { ...r.spend } }] : []
			})
		},
		aggregate() {
			let done = 0
			let total = 0
			for (const r of rows.values()) {
				if (r.status === 'skipped') continue
				done += r.done
				total += r.total
			}
			return { done, total }
		},
		activeStage() {
			const active = order
				.map((id) => rows.get(id))
				.find((r) => r?.status === 'running')
			if (!active) return undefined
			return { id: active.id, done: active.done, total: active.total }
		},
		subscribe(listener) {
			listeners.add(listener)
			return () => {
				listeners.delete(listener)
			}
		},
	}
}

/**
 * Per-stage cumulative spend for one work, summed out of the `usage` table.
 * Purpose mapping: preview → 'preview', synthesis → 'synthesize'; screening
 * and candidates share 'draw', split by row kind (text rows are the
 * screening classifications, image rows the painted candidates).
 */
export function stageSpend(
	project: Project,
	workId: string,
	stages: PreparationStage[],
): void {
	// The usage purpose alone cannot split preparation draw spend from later
	// chapter-production draw spend (both 'draw'), so every sum is bounded by
	// the stage's own time window: preparation stages are contiguous and end
	// before the first chapter task exists, making the window honest. An
	// unfinished stage sums up to now; a never-started stage sums nothing.
	const sums = (
		purpose: string,
		kind: 'text' | 'image' | 'all',
		since: number | undefined,
		until: number | undefined,
	) => {
		if (since === undefined)
			return {
				inputTokens: 0,
				outputTokens: 0,
				images: 0,
				referenceCostUsd: null,
			}
		const row = project.database
			.prepare(
				`SELECT COALESCE(SUM(usage_input),0) AS input,
					COALESCE(SUM(usage_output),0) AS output,
					COALESCE(SUM(image_count),0) AS images,
					SUM(CASE WHEN cost_priced = 1 THEN cost_usd ELSE 0 END) AS cost,
					COUNT(CASE WHEN cost_priced = 1 THEN 1 END) AS priced
				FROM usage WHERE work_id = ? AND purpose = ? AND at >= ? AND at < ?
				${kind === 'text' ? 'AND image_count IS NULL' : kind === 'image' ? 'AND image_count IS NOT NULL' : ''}`,
			)
			.get(workId, purpose, since, until ?? Date.now() + 1) as {
			input: number
			output: number
			images: number
			cost: number | null
			priced: number
		}
		return {
			inputTokens: row.input,
			outputTokens: row.output,
			images: row.images,
			referenceCostUsd: row.priced ? (row.cost ?? 0) : null,
		}
	}
	for (const stage of stages) {
		const since = stage.startedAt
		const until = stage.endedAt
		if (stage.id === 'preview')
			stage.spend = sums('preview', 'all', since, until)
		else if (stage.id === 'synthesis')
			stage.spend = sums('synthesize', 'all', since, until)
		else if (stage.id === 'screening')
			stage.spend = sums('draw', 'text', since, until)
		else {
			// Candidates: the painted images AND the text-model passes inside the
			// same window (paint review/moderation/rewrite are recorded as text
			// rows in 'draw'; no chapter production can run while preparation
			// is still drawing candidates, so nothing else can own them).
			const images = sums('draw', 'image', since, until)
			const text = sums('draw', 'text', since, until)
			stage.spend = {
				inputTokens: images.inputTokens + text.inputTokens,
				outputTokens: images.outputTokens + text.outputTokens,
				images: images.images,
				referenceCostUsd:
					images.referenceCostUsd !== null || text.referenceCostUsd !== null
						? (images.referenceCostUsd ?? 0) + (text.referenceCostUsd ?? 0)
						: null,
			}
		}
	}
}

/**
 * Work-level cumulative spend (COST-1): every usage row of the work summed
 * without any time window — preparation, chapter write/review/stage/draw and
 * anything else the work ever ran. Recomputed per emission; never under-
 * reports after a restart because nothing is windowed away.
 */
export function workSpend(
	project: Project,
	workId: string,
): PreparationStage['spend'] {
	const row = project.database
		.prepare(
			`SELECT COALESCE(SUM(usage_input),0) AS input,
				COALESCE(SUM(usage_output),0) AS output,
				COALESCE(SUM(image_count),0) AS images,
				SUM(CASE WHEN cost_priced = 1 THEN cost_usd ELSE 0 END) AS cost,
				COUNT(CASE WHEN cost_priced = 1 THEN 1 END) AS priced
			FROM usage WHERE work_id = ?`,
		)
		.get(workId) as {
		input: number
		output: number
		images: number
		cost: number | null
		priced: number
	}
	return {
		inputTokens: row.input,
		outputTokens: row.output,
		images: row.images,
		referenceCostUsd: row.priced ? (row.cost ?? 0) : null,
	}
}

/** The mutable preparation-state fields a snapshot carries besides stages. */
export type PreparationStateFields = Pick<
	PreparationSnapshot,
	'status' | 'stopReason' | 'failedStage' | 'error' | 'blocked' | 'updatedAt'
>
