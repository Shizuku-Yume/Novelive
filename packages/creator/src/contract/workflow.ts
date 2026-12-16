import {
	arr,
	bool,
	int,
	nullable,
	num,
	obj,
	oneOf,
	opt,
	type Static,
	str,
} from '@earendil-works/pi-schema'
import { customMarksSchema, entityId, workId } from '@novelive/format/model'
import { boardStepSchema } from './board'
import { crewRoleSchema, nonEmptyId, ruleRoleSchema } from './refs'
import { sessionSummarySchema } from './sessions'
import {
	creationDefaultsSchema,
	failurePolicySchema,
	presetSchema,
	roleModelBindingSchema,
	stepKindSchema,
	workflowStepSchema,
} from './settings'

// 工作流分片：步骤/计划/作用域、角色规则、作品设置 v2 的 DTO 与命令。

const writerReplacementDtoSchema = obj({
	scope: opt(oneOf(['body', 'full_script'])),
	name: opt(str()),
	find: str({ minLength: 1 }),
	flags: opt(str()),
	replace: str(),
	enabled: opt(bool()),
})

const writerSamplingDtoSchema = obj({
	temperature: opt(nullable(num({ minimum: 0, maximum: 2 }))),
	topP: opt(nullable(num({ minimum: 0, maximum: 1 }))),
	maxOutputTokens: opt(
		nullable(int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
	),
})

export const workflowScopeKinds = ['work', 'volume', 'chapter'] as const
export const workflowScopeKindSchema = oneOf(workflowScopeKinds)
export type WorkflowScopeKindDto = Static<typeof workflowScopeKindSchema>

export const workflowGates = ['manual', 'auto'] as const
export const workflowGateSchema = oneOf(workflowGates)
export type WorkflowGateDto = Static<typeof workflowGateSchema>

export const roleRuleSchema = obj({
	ruleId: nonEmptyId,
	workId,
	role: ruleRoleSchema,
	scopeChapterId: nullable(str()),
	text: nonEmptyId,
	enabled: bool(),
	sourceSessionId: nullable(str()),
	firstChapterEdit: opt(
		obj({
			chapterId: nonEmptyId,
			revision: int({ minimum: 1 }),
			sessionId: nonEmptyId,
			entryId: nonEmptyId,
		}),
	),
	createdAt: int({ minimum: 0 }),
})
export type RoleRuleDto = Static<typeof roleRuleSchema>

export const manualChecksSchema = obj({
	outline: bool(),
	illustrations: bool(),
	style: bool(),
	characters: bool(),
	firstChapter: bool(),
})
export { type WorkflowStepDto, workflowStepSchema } from './settings'
export const resolvedWorkflowStepSchema = obj({
	check: opt(
		obj({
			stepId: nonEmptyId,
			chapterId: nonEmptyId,
			revision: int({ minimum: 0 }),
			requirement: nonEmptyId,
			inputHash: nonEmptyId,
			inputs: arr(nonEmptyId),
			verdict: oneOf(['pass', 'revise', 'missing']),
			summary: nonEmptyId,
		}),
	),
	kind: stepKindSchema,
	dependsOn: arr(nonEmptyId),
	order: int({ minimum: 0 }),
	modelBinding: nullable(roleModelBindingSchema),
	failurePolicy: failurePolicySchema,
	allowedFailurePolicies: arr(failurePolicySchema),
	autoAccept: bool(),
	requirement: opt(nonEmptyId),
	requiredInputs: arr(nonEmptyId),
	capabilities: arr(nonEmptyId),
	outputs: arr(nonEmptyId),
	completion: nonEmptyId,
	confirmIllustrations: opt(bool()),
	confirmCharacters: opt(bool()),
	pauseAfter: bool(),
	pauseNote: opt(str()),
	stepId: nonEmptyId,
	role: crewRoleSchema,
	enabled: bool(),
	gate: workflowGateSchema,
	maxRetries: int({ minimum: 0 }),
	maxReviewRounds: int({ minimum: 1 }),
	batchingMode: oneOf(['chapter_by_chapter', 'write_volume_then_paint']),
	sourceScope: oneOf(['preset', 'work', 'volume', 'chapter']),
})
export type ResolvedWorkflowStepDto = Static<typeof resolvedWorkflowStepSchema>

export const workflowPlanSchema = obj({
	presetName: opt(nonEmptyId),
	modified: opt(bool()),
	planRevision: nonEmptyId,
	sourceRevisions: arr(obj({ scope: nonEmptyId, revision: nonEmptyId })),
	manualChecks: manualChecksSchema,
	workId,
	volumeId: entityId,
	chapterId: opt(entityId),
	preset: oneOf(['default', 'full_auto', 'custom']),
	batchingMode: oneOf(['chapter_by_chapter', 'write_volume_then_paint']),
	steps: arr(resolvedWorkflowStepSchema),
	clearedGates: arr(str()),
})
export type WorkflowPlanDto = Static<typeof workflowPlanSchema>

export const workSettingsV2Schema = obj({
	adaptation: oneOf(['faithful', 'balanced', 'condensed']),
	stagingDensity: oneOf(['loose', 'standard', 'aggressive']),
	requirements: str(),
	language: str({ minLength: 1 }),
	outputResolution: oneOf(['2K', '4K']),
	accent: opt(
		str({ pattern: '^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$' }),
	),
	accentSource: opt(oneOf(['main-visual', 'manual'])),
	customMarks: customMarksSchema,
	workflowPreset: oneOf(['default', 'full_auto', 'custom']),
	batchingMode: oneOf(['chapter_by_chapter', 'write_volume_then_paint']),
	fidelityReview: bool(),
	styleReview: bool(),
})
export type WorkSettingsV2 = Static<typeof workSettingsV2Schema>

export const workSettingsV2PatchSchema = obj({
	followGlobal: opt(
		arr(
			oneOf([
				'adaptation',
				'stagingDensity',
				'requirements',
				'language',
				'outputResolution',
				'customMarks',
				'fidelityReview',
				'styleReview',
				'workflowPreset',
				'batchingMode',
			]),
			{ uniqueItems: true },
		),
	),
	adaptation: opt(oneOf(['faithful', 'balanced', 'condensed'])),
	stagingDensity: opt(oneOf(['loose', 'standard', 'aggressive'])),
	requirements: opt(str()),
	language: opt(str({ minLength: 1 })),
	outputResolution: opt(oneOf(['2K', '4K'])),
	accent: opt(
		nullable(
			str({ pattern: '^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$' }),
		),
	),
	customMarks: opt(customMarksSchema),
	workflowPreset: opt(nonEmptyId),
	batchingMode: opt(oneOf(['chapter_by_chapter', 'write_volume_then_paint'])),
	fidelityReview: opt(bool()),
	styleReview: opt(bool()),
})
export type WorkSettingsV2Patch = Static<typeof workSettingsV2PatchSchema>

// --- Workflow / Rules / WorkSettings Commands ---

export const crewRulesCommands = {
	'crew.rules.list': {
		input: obj({
			workId,
			role: opt(crewRoleSchema),
			chapterId: opt(entityId),
			enabledOnly: opt(bool()),
		}),
		output: obj({
			rules: arr(roleRuleSchema),
			writerConfig: opt(
				obj({
					style: str(),
					constraints: str(),
					sampling: opt(writerSamplingDtoSchema),
					replacements: arr(writerReplacementDtoSchema),
				}),
			),
		}),
	},
	'crew.rules.add': {
		input: obj({
			workId,
			role: ruleRoleSchema,
			scopeChapterId: opt(nullable(entityId)),
			text: str({ minLength: 1 }),
			enabled: opt(bool()),
		}),
		output: obj({ rule: roleRuleSchema }),
	},
	'crew.rules.update': {
		input: obj({
			workId,
			ruleId: nonEmptyId,
			role: opt(ruleRoleSchema),
			scopeChapterId: opt(nullable(entityId)),
			text: opt(str({ minLength: 1 })),
			enabled: opt(bool()),
		}),
		output: obj({ rule: roleRuleSchema }),
	},
	'crew.rules.remove': {
		input: obj({
			workId,
			ruleId: nonEmptyId,
		}),
		output: obj({ removed: bool() }),
	},
}

export const workflowCommands = {
	'workflow.presets.list': {
		input: obj({ workId: opt(workId) }),
		output: obj({
			presets: arr(presetSchema),
			current: opt(nonEmptyId),
			modified: opt(bool()),
			differences: opt(arr(nonEmptyId)),
		}),
	},
	'workflow.presets.save': {
		input: obj({
			workId,
			name: nonEmptyId,
			planRevision: opt(nonEmptyId),
			steps: opt(arr(workflowStepSchema, { minItems: 1 })),
		}),
		output: presetSchema,
	},
	'workflow.get': {
		input: obj({
			workId,
			volumeId: opt(entityId),
			chapterId: opt(entityId),
		}),
		output: workflowPlanSchema,
	},
	'workflow.update': {
		input: obj({
			workId,
			scopeKind: workflowScopeKindSchema,
			planRevision: opt(nonEmptyId),
			manualChecks: opt(manualChecksSchema),
			scopeId: opt(nonEmptyId),
			steps: arr(workflowStepSchema, { minItems: 1 }),
		}),
		output: workflowPlanSchema,
	},
	'workflow.applyPreset': {
		input: obj({
			workId,
			preset: nonEmptyId,
			planRevision: opt(nonEmptyId),
			scopeKind: opt(workflowScopeKindSchema),
			scopeId: opt(nonEmptyId),
			batchingMode: opt(
				oneOf(['chapter_by_chapter', 'write_volume_then_paint']),
			),
		}),
		output: workflowPlanSchema,
	},
	'workflow.chapter.retry': {
		input: obj({
			workId,
			chapterId: entityId,
			startProduction: opt(bool()),
		}),
		output: obj({
			workId,
			chapterId: entityId,
			status: oneOf([
				'pending',
				'writing',
				'reviewing',
				'directing',
				'illustrating',
				'ready',
				'published',
				'needs_attention',
			]),
			queued: bool(),
		}),
	},
	'workflow.chapter.chain': {
		input: obj({
			workId,
			chapterId: entityId,
		}),
		output: obj({
			workId,
			chapterId: entityId,
			steps: arr(boardStepSchema),
			scenes: arr(obj({ sceneId: nonEmptyId, assetIds: arr(nonEmptyId) })),
			resumeRefs: arr(nonEmptyId),
			writer: nullable(sessionSummarySchema),
			reviewer: nullable(sessionSummarySchema),
			director: nullable(sessionSummarySchema),
			assets: arr(
				obj({
					assetId: nonEmptyId,
					kind: str(),
					status: str(),
					painter: nullable(sessionSummarySchema),
					artSupervisor: nullable(sessionSummarySchema),
				}),
			),
		}),
	},
}

export const workSettingsCommands = {
	'workSettings.get': {
		input: obj({ workId }),
		output: obj({
			revision: nonEmptyId,
			settings: workSettingsV2Schema,
			planRevision: nonEmptyId,
			overrides: creationDefaultsSchema,
		}),
	},
	'workSettings.save': {
		input: obj({
			workId,
			revision: nonEmptyId,
			patch: workSettingsV2PatchSchema,
		}),
		output: obj({
			revision: nonEmptyId,
			settings: workSettingsV2Schema,
			planRevision: nonEmptyId,
			overrides: creationDefaultsSchema,
		}),
	},
}
