import {
	arr,
	bool,
	int,
	lit,
	obj,
	oneOf,
	opt,
	type Static,
	str,
	union,
} from '@earendil-works/pi-schema'
import { assetId, entityId } from './metadata'

export const workPhaseSchema = oneOf([
	'preview',
	'confirm-visual',
	'confirm-first',
	'producing',
	'done',
	'imported',
])

export const productionStatusSchema = oneOf([
	'idle',
	'producing',
	'stopped',
	'confirm',
])
export const chapterStepSchema = oneOf(['write', 'review', 'stage', 'draw'])
/**
 * Preparation (previews → synthesis → screening → candidates) is a persisted
 * per-work state machine: idle never reaches the wire (the field is omitted
 * instead); a crash during preparation is recovered as stopped/crashed.
 */
export const preparationStatusSchema = oneOf([
	'idle',
	'running',
	'stopped',
	'failed',
	'blocked',
	'done',
])
export const preparationStageIdSchema = oneOf([
	'preview',
	'synthesis',
	'screening',
	'candidates',
])
export const preparationStopReasonSchema = oneOf(['user', 'crashed'])
/** What a blocked preparation waits for; `workId` is the deep-link target. */
export const preparationBlockedSchema = obj({
	kind: oneOf(['earlier-volume', 'visual-owner']),
	workId: entityId,
	volumeId: opt(entityId),
	label: opt(str()),
})
export type PreparationStatus = Static<typeof preparationStatusSchema>
export type PreparationStageId = Static<typeof preparationStageIdSchema>
export type PreparationBlocked = Static<typeof preparationBlockedSchema>

// Draw-step counters are real per-image counts; absent for single-run steps.
export const chapterDrawProgressSchema = {
	imagesDone: opt(int({ minimum: 0 })),
	imagesTotal: opt(int({ minimum: 0 })),
}

const chapterFields = {
	chapterId: entityId,
	issue: opt(str({ minLength: 1 })),
	priority: bool(),
}

export const chapterProductionSchema = union([
	obj({ ...chapterFields, status: lit('waiting') }),
	obj({
		...chapterFields,
		status: lit('producing'),
		step: chapterStepSchema,
		...chapterDrawProgressSchema,
	}),
	obj({ ...chapterFields, status: lit('published') }),
])

export const imageQueueItemSchema = union([
	obj({ assetId, kind: oneOf(['character', 'location', 'cg']) }),
	obj({
		assetId,
		kind: oneOf(['expression', 'variant']),
		baseAssetId: assetId,
	}),
])

export const imageJobResultSchema = union([
	obj({ status: lit('drawn') }),
	obj({
		status: lit('placeholder'),
		issue: str({ minLength: 1 }),
		reason: opt(lit('matting_unavailable')),
	}),
	obj({ status: lit('unsupported'), issue: str({ minLength: 1 }) }),
	obj({
		status: lit('needs_attention'),
		issue: str({ minLength: 1 }),
		// Best-first persisted candidates for the manual pick, project-relative.
		candidates: opt(
			arr(obj({ id: str({ minLength: 1 }), path: str({ minLength: 1 }) })),
		),
	}),
])

export type WorkPhase = Static<typeof workPhaseSchema>
export type ProductionStatus = Static<typeof productionStatusSchema>
export type ChapterProduction = Static<typeof chapterProductionSchema>
export type ImageQueueItem = Static<typeof imageQueueItemSchema>
export type ImageJobResult = Static<typeof imageJobResultSchema>
