import type { DatabaseSync } from 'node:sqlite'
import type { ImageQueueItem } from '@novelive/format/model'
import type { ProductionSnapshot } from '../../contract/production'
import {
	confirmVisual,
	continueWork,
	pickAssetCandidate,
	prioritizeChapter,
	redoChapter,
	retryChapter,
	start,
	stop,
	unprioritizeChapter,
} from './commands'
import { SchedulerHost } from './host'
import { pump } from './pump'
import { recoverChapterWork } from './recovery'
import { runLog, snapshot } from './snapshot'
import type {
	ProductionWorker as ProductionWorkerType,
	RunLogEntry,
	SchedulerOptions,
} from './types'

export { failureKind } from './failure-kind'
export { recoverChapterWork } from './recovery'
export type {
	ChapterLink,
	DrawContext,
	DrawJob,
	ProductionWorker,
	StepContext,
} from './types'
export {
	defaultImageConcurrency,
	ProductionTaskError,
	transientRetries,
} from './types'

export class ChapterScheduler {
	private readonly host: SchedulerHost

	constructor(
		db: DatabaseSync,
		worker: ProductionWorkerType,
		options: SchedulerOptions = {},
	) {
		this.host = new SchedulerHost(db, worker, options)
		recoverChapterWork(db, this.host.slot?.workId, this.host.now)
	}

	setImageConcurrency(limit: number) {
		const previous = this.host.imageConcurrency
		this.host.imageConcurrency = limit
		if (limit > previous) pump(this.host)
	}

	start(
		workId: string,
		chapterIds: readonly string[],
		visual: readonly ImageQueueItem[] = [],
	): ProductionSnapshot {
		return start(this.host, workId, chapterIds, visual)
	}

	confirmVisual(workId: string): ProductionSnapshot {
		return confirmVisual(this.host, workId)
	}

	continue(workId: string): ProductionSnapshot {
		return continueWork(this.host, workId)
	}

	stop(workId: string) {
		return stop(this.host, workId)
	}

	prioritizeChapter(workId: string, chapterId: string): ProductionSnapshot {
		return prioritizeChapter(this.host, workId, chapterId)
	}

	unprioritizeChapter(workId: string, chapterId: string): ProductionSnapshot {
		return unprioritizeChapter(this.host, workId, chapterId)
	}

	retryChapter(workId: string, chapterId: string): ProductionSnapshot {
		return retryChapter(this.host, workId, chapterId)
	}

	async pickAssetCandidate(
		workId: string,
		assetId: string,
		candidateId: string,
	): Promise<ProductionSnapshot> {
		return pickAssetCandidate(this.host, workId, assetId, candidateId)
	}

	redoChapter(
		workId: string,
		chapterId: string,
		commitApproval?: (db: DatabaseSync) => void,
	): ProductionSnapshot {
		return redoChapter(this.host, workId, chapterId, commitApproval)
	}

	snapshot(workId: string): ProductionSnapshot {
		return snapshot(this.host, workId)
	}

	runLog(workId: string): RunLogEntry[] {
		return runLog(this.host, workId)
	}

	async idle(): Promise<void> {
		while (this.host.running.size > 0) await Promise.race(this.host.running)
	}

	get busy() {
		return this.host.running.size > 0
	}

	wake() {
		pump(this.host)
	}

	dispose() {
		this.host.disposed = true
		for (const { controller } of this.host.inflight.values()) controller.abort()
		this.host.inflight.clear()
	}
}
