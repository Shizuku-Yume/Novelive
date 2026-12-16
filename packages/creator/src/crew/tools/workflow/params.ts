import {
	arr,
	bool,
	int,
	map,
	obj,
	oneOf,
	opt,
	type Static,
	str,
} from '@earendil-works/pi-schema'
import {
	failurePolicySchema,
	roleModelBindingSchema,
	stepKindSchema,
} from '../../../contract/settings'
import {
	CREW_ROLES,
	PROPOSAL_TARGET_KINDS,
	WORKFLOW_GATES,
	WORKFLOW_SCOPE_KINDS,
} from '../../../domain/project'

export const readPlanSchema = obj({
	volumeId: opt(str({ minLength: 1 })),
	chapterId: opt(str({ minLength: 1 })),
})

export type ReadPlanArgs = Static<typeof readPlanSchema>

const workflowStepInputSchema = obj({
	kind: opt(stepKindSchema),
	dependsOn: opt(arr(str({ minLength: 1 }), { uniqueItems: true })),
	modelBinding: opt(roleModelBindingSchema),
	failurePolicy: opt(failurePolicySchema),
	autoAccept: opt(bool()),
	pauseAfter: opt(bool()),
	pauseNote: opt(str()),
	requirement: opt(str({ minLength: 1 })),
	confirmCharacters: opt(bool()),
	confirmIllustrations: opt(bool()),
	id: str({ minLength: 1 }),
	label: opt(str({ minLength: 1 })),
	role: oneOf(CREW_ROLES),
	enabled: bool(),
	gate: oneOf(WORKFLOW_GATES),
	maxRetries: opt(int({ minimum: 0 })),
	maxReviewRounds: opt(int({ minimum: 1 })),
})

export const updatePlanSchema = obj({
	scopeKind: opt(oneOf(WORKFLOW_SCOPE_KINDS)),
	scopeId: opt(str({ minLength: 1 })),
	preset: opt(str({ minLength: 1 })),
	planRevision: opt(str({ minLength: 1 })),
	steps: opt(arr(workflowStepInputSchema, { minItems: 1 })),
})

export type UpdatePlanArgs = Static<typeof updatePlanSchema>

const customMarkInputSchema = obj({
	css: str(),
	perChar: bool(),
})

export const updateWorkSettingsSchema = obj({
	requirements: opt(str()),
	adaptation: opt(oneOf(['faithful', 'balanced', 'condensed'] as const)),
	density: opt(oneOf(['loose', 'standard', 'aggressive'] as const)),
	targetLanguage: opt(str({ minLength: 1 })),
	resolution: opt(oneOf(['2K', '4K'] as const)),
	accentColor: opt(str({ minLength: 1 })),
	customMarks: opt(map(customMarkInputSchema)),
})

export type UpdateWorkSettingsArgs = Static<typeof updateWorkSettingsSchema>

export const workflowControlSchema = obj({
	action: oneOf(['pause', 'resume', 'set_priority'] as const),
	priority: opt(int({ minimum: 0, maximum: 100 })),
	reason: opt(str()),
})

export type WorkflowControlArgs = Static<typeof workflowControlSchema>

export const workflowDispatchSchema = obj({
	actionKind: oneOf([
		'redo_chapter',
		'resynthesize_volume',
		'batch_redraw',
		'finalize_canvas',
	] as const),
	targetKind: opt(oneOf(PROPOSAL_TARGET_KINDS)),
	targetId: str({ minLength: 1 }),
	reason: opt(str()),
	scopeLabel: opt(str()),
	affectedCount: opt(int({ minimum: 1 })),
})

export type WorkflowDispatchArgs = Static<typeof workflowDispatchSchema>
