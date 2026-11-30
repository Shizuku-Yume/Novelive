import type { Work } from '@novelive/format/model'
import type { CapturedChapterRules } from '../../editor/rules'
import type { ArtProduction } from '../../pipeline/art'
import type { createReplayFetch, ReplayOptions } from '../../replay'
import type { RunBudget } from '../../usage/spend'
import type { Project } from '../index'
import type { ProductionModels } from './models'

/**
 * Owner object for the mutable state shared across a chapter worker: the live
 * model set (hot-swapped by setModels on settings refresh) and the per-chapter
 * frozen rules captured when a chapter task starts. Everything else is derived
 * through the accessor closures. Created once per chapterWorker call and
 * passed explicitly to the extracted step modules — no module-level globals.
 */
export interface WorkerState {
	project: Project
	volumeId: string
	work: Work
	replay: ReplayOptions | undefined
	models: ProductionModels
	readonly frozenRules: Map<string, CapturedChapterRules | undefined>
	readonly fetch: ReturnType<typeof createReplayFetch>
	currentBudget(): RunBudget | undefined
	art(
		signal?: AbortSignal,
		imageGenerationReplay?: ReplayOptions,
		drawingReplay?: ReplayOptions,
		desensitized?: boolean,
	): ArtProduction
	ref(chapterId: string): {
		volumeId: string
		workId: string
		chapterId: string
	}
}
