import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { UsageOrigin } from '../contract/usage'
import { productionOwnerJoin } from '../domain/execution'
import {
	type CrewRole,
	type DomainProject,
	type RecordUsageInput,
	UsageStore,
} from '../domain/project'
import { usageStep } from '../domain/usage'

import {
	type UsagePhase,
	type UsageReceipt,
	type UsageScope,
	usageConnections,
	usageContext,
} from '../infra/usage'

const PHASE_TO_ROLE: Record<string, CrewRole> = {
	chat: 'producer',
	import: 'archivist',
	synthesize: 'archivist',
	write: 'writer',
	review: 'reviewer',
	stage: 'director',
	draw: 'painter',
	preview: 'art_supervisor',
}
function begin(
	store: Pick<UsageStore, 'recordUsage'>,
	identity: RecordUsageInput,
): UsageReceipt {
	const row = store.recordUsage({ ...identity, pending: true })
	notifyRecorded(row.workId, row.createdAt)
	return (counts) => {
		store.recordUsage({ ...identity, ...counts })
		notifyRecorded(row.workId, row.createdAt)
	}
}

// Each nested production call belongs to the originating task. In particular,
// do not infer a chapter from a list of references on a cross-chapter task.
export function beginCrewUsage(
	project: DomainProject,
	input: RecordUsageInput,
) {
	const owner = project.database
		.prepare(`SELECT owner.execution_id AS production_id, owner.task_kind, coalesce(owner.task_id,e.task_id) AS task_id,
		coalesce(json_extract(e.input_ref,'$.chapterId'),json_extract(owner.input_ref,'$.chapterId')) AS chapter_id
		FROM model_request r JOIN task_execution e ON e.execution_id=r.execution_id
		${productionOwnerJoin} WHERE r.request_key=? AND e.work_id=?`)
		.get(input.requestKey, input.workId)
	if (!owner) throw new Error('模型请求未关联到当前作品的执行。')
	const identity: RecordUsageInput = {
		...input,
		origin: owner.production_id
			? 'production'
			: (usageContext.getStore()?.origin ?? 'chat'),
		taskId: String(owner.task_id),
		chapterId: owner.chapter_id === null ? null : String(owner.chapter_id),
	}
	const step =
		owner.production_id &&
		(usageStep.getStore() ??
			(owner.task_kind === 'asset' || owner.task_kind === 'batch'
				? { stepId: owner.task_kind, customLabel: null }
				: undefined))
	if (!step) return begin(project.store, identity)
	return project.store.runInTransaction(() => {
		const receipt = begin(project.store, identity)
		project.database
			.prepare(`INSERT INTO usage_step(request_key,step_id,custom_label)
			VALUES (?,?,?) ON CONFLICT(request_key) DO NOTHING`)
			.run(input.requestKey, step.stepId, step.customLabel)
		return receipt
	})
}

export function scopedUsage(
	database: DatabaseSync,
	workId: string,
	taskId: string,
	phase: UsagePhase,
	origin: UsageOrigin,
): UsageScope {
	const store = new UsageStore(database)
	function identity(
		currentPhase: UsagePhase,
		model: string,
		kind: RecordUsageInput['kind'],
		source?: object,
		requestKey: string = randomUUID(),
	): RecordUsageInput {
		return {
			requestKey,
			origin,
			taskId,
			workId,
			kind,
			role: PHASE_TO_ROLE[currentPhase],
			model,
			connection: (source && usageConnections.get(source)?.connection) ?? '',
		}
	}

	return {
		phase,
		origin,
		begin(currentPhase, model, kind, source, requestKey) {
			return begin(
				store,
				identity(currentPhase, model, kind, source, requestKey),
			)
		},
		recordImage(currentPhase, model, imageCount, source) {
			const row = store.recordUsage({
				...identity(currentPhase, model, 'image', source),
				imageCount,
			})
			notifyRecorded(row.workId, row.createdAt)
		},
	}
}

/**
 * Subscribers notified synchronously after every recorded usage row. Each
 * live creator runtime installs its own (app-scoped, debounced downstream
 * into the `usage.recorded` event); recording itself never depends on them
 * — rows are the source of truth, the event is only the live-update signal.
 * `at` is the row's own timestamp so a coalescing publisher can carry the
 * newest one.
 */
type UsageRecordedListener = (row: { workId: string; at: number }) => void

// A set rather than a single slot: recording happens deep in the pipeline
// with no runtime handle, and overlapping runtimes in one process (eval
// harness, unit tests) must each decide for themselves whether to publish —
// a shutting-down runtime detaches only its own subscription and can never
// strip the subscription a still-live runtime relies on.
const usageRecordedListeners = new Set<UsageRecordedListener>()

export function setUsageRecordedListener(listener: UsageRecordedListener) {
	usageRecordedListeners.add(listener)
}

/** Detach exactly this runtime's own listener; every other subscriber fans on. */
export function clearUsageRecordedListener(listener: UsageRecordedListener) {
	usageRecordedListeners.delete(listener)
}

function notifyRecorded(workId: string, at: number) {
	for (const listener of usageRecordedListeners) {
		try {
			listener({ workId, at })
		} catch (error) {
			// The listener is a notification convenience; a failing subscriber
			// must never break the model call that just recorded its usage.
			console.error('usage.recorded listener failed', error)
		}
	}
}
