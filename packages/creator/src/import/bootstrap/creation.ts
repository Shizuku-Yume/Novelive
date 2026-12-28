import type { DatabaseSync } from 'node:sqlite'
import { defaultWorkSettings } from '@novelive/format/model'
import { plannedPictureRange } from '../../contract/import'
import { createPresetWorkflowSteps } from '../../crew'
import type { WorkflowStep } from '../../domain/project'
import { normalizePlanInput } from '../../domain/settings'
import { originalPictureRange } from '../../domain/usage'
import type { ImportProjectOptions, VisualIdea } from './types'
import { stageVisualIdeaUploads } from './visual-idea'

export function creationPlan(options: ImportProjectOptions) {
	const {
		language,
		workflowPreset = 'default',
		batchingMode,
		...fields
	} = { ...options.defaults, ...options.creation }
	const preset = options.presets?.find((p) => p.name === workflowPreset)
	const steps = preset
		? normalizePlanInput(preset.steps)
		: createPresetWorkflowSteps(workflowPreset, { batchingMode })
	const settings = { ...defaultWorkSettings(), ...fields }
	const review = steps.find((step) => step.stepId === 'chapter_review')
	if (
		review &&
		(options.creation?.fidelityReview !== undefined ||
			options.creation?.styleReview !== undefined ||
			!settings.fidelityReview ||
			settings.styleReview)
	) {
		review.enabled = settings.fidelityReview || settings.styleReview
		review.options = {
			...review.options,
			fidelityReview: settings.fidelityReview,
			styleReview: settings.styleReview,
		}
	}
	return {
		language: options.language ?? language,
		settings,
		steps,
		workflowPreset,
	}
}
export async function stageImportIdea(root: string, idea?: VisualIdea) {
	if (!idea) return
	const { ideaReferences, uploads } = await stageVisualIdeaUploads(root, idea)
	return { visualIdea: { ...idea, references: ideaReferences }, uploads }
}
export function seedPreferences(
	database: DatabaseSync,
	workId: string,
	options: ImportProjectOptions,
	steps: readonly WorkflowStep[],
	visualIdea?: VisualIdea,
) {
	const initialPictures =
		options.participatesInAdaptation === false
			? { min: 0, max: 0 }
			: plannedPictureRange(originalPictureRange(database, workId), steps)
	const overrides = {
		...options.creation,
		...(options.language ? { language: options.language } : {}),
	}
	database
		.prepare(
			'UPDATE work SET metadata_json=json_patch(metadata_json,?) WHERE work_id=?',
		)
		.run(
			JSON.stringify({
				settingsRevision: 1,
				initialPictures,
				initialDrawn: 0,
				settingOverrides: overrides,
				visualIdea,
				participatesInAdaptation: options.participatesInAdaptation,
			}),
			workId,
		)
	if (options.participatesInAdaptation === false)
		database
			.prepare(
				'UPDATE chapter SET participates_in_adaptation=0 WHERE work_id=?',
			)
			.run(workId)
}
