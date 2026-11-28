/**
 * Public surface of the writing pipeline (spec §4.3/§4.4).
 *
 * The two-step writer — `chapter.plan` then per-scene `scene.write` — lives in
 * `plan.ts` / `scene-write.ts` / `chapter.ts`; the review-revise-verify loop
 * lives in `review.ts` (slice B); the chapter-end continuity ledger lives in
 * `ledger.ts` (slice C). Shared contracts live in `types.ts`.
 */

export { writeChapterScript, writeOneScene } from './chapter.js'
export { readLedger, updateLedger } from './ledger.js'
export type { ProposedMark } from './marks.js'
export { adaptationExamples, nvsReference } from './nvs.js'
export { chapterPlanOutputSchema, planChapter } from './plan.js'
export type {
	ReviewInput,
	ReviewIssue,
	ReviewOptions,
	ReviewOutcome,
} from './review.js'
export { reviewChapter } from './review.js'
export {
	sceneWriteOutputSchema,
	writeScene,
} from './scene-write.js'
export type {
	ChapterPlan,
	PlanScene,
	SceneWriteOutcome,
	WriteChapterInput,
	WriteChapterResult,
	WriteOptions,
	WriterPresetConfig,
	WriteSceneInput,
} from './types.js'
