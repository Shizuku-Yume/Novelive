import type { ProviderLimiter } from '../../agent/index.js'
import type { JobOutcome } from '../../chat/tools'
import type { createConfigStore } from '../../config'
import type { EventEnvelope } from '../../contract'
import type { ProductionQueue } from '../../contract/queue'
import type { ReplayOptions } from '../../replay'
import type { ChapterScheduler } from '../../scheduler/chapter'
import type { WorkQueue } from '../../scheduler/work-queue'
import type { RunBudget } from '../../usage/spend'
import type { Project } from '../index'
import type { Preparation } from './preparation'
import type { ProductionSession } from './session'

export const fail = (
	code: 'not_found' | 'invalid_config' | 'cancelled',
	message: string,
): never => {
	throw { code, message }
}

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
 * Owner object for the production service: every piece of mutable state shared
 * across the service lives here, created once per createProduction call and
 * passed explicitly to the domain modules — no module-level globals. It also
 * carries the service-wide dependencies (config, replay, limiter, budget) and
 * the few cross-domain operations the modules share; those are wired once
 * during assembly in index.ts.
 */
export interface ProductionHost {
	// Dependencies
	readonly dataDir: string
	readonly cacheDir: string
	readonly bindingsDir: string
	readonly config: ReturnType<typeof createConfigStore>
	readonly replay: ReplayOptions | undefined
	readonly resynthesisReplay: ReplayOptions | undefined
	readonly limiter: ProviderLimiter | undefined
	readonly budget: RunBudget | (() => RunBudget | undefined) | undefined
	readonly stages: readonly ProductionStage[] | undefined
	readonly publish: (event: EventEnvelope) => void
	readonly active: (busy: boolean) => void

	// Mutable state
	readonly sessions: Map<string, Promise<ProductionSession>>
	readonly settingsRefreshers: Set<() => Promise<void>>
	readonly schedulers: Set<ChapterScheduler>
	readonly jobs: Set<Promise<unknown>>
	readonly shutdown: AbortController
	readonly chapterRecords: Map<string, EventEnvelope[]>
	readonly recoveredProjects: Map<string, Promise<void>>
	readonly resyntheses: Map<string, Promise<JobOutcome>>
	readonly preparations: Map<string, Preparation>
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

export function publishBusy(host: ProductionHost) {
	host.active(
		!host.shutdown.signal.aborted &&
			(host.loading > host.awaitingVisual || host.workQueue.busy),
	)
}

export function checkOpen(host: ProductionHost) {
	if (host.shutdown.signal.aborted) fail('cancelled', '创作服务正在关闭')
}

export function runJob<T>(
	host: ProductionHost,
	operation: () => Promise<T>,
): Promise<T> {
	checkOpen(host)
	const job = operation().finally(() => host.jobs.delete(job))
	host.jobs.add(job)
	return job
}

export function crashPaused(project: Project, workId: string) {
	return !!project.database
		.prepare(
			"SELECT 1 FROM work WHERE work_id = ? AND status = 'paused' AND pause_reason = 'crashed'",
		)
		.get(workId)
}
