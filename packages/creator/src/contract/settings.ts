import {
	arr,
	bool,
	int,
	lit,
	map,
	nullable,
	num,
	obj,
	oneOf,
	opt,
	type Static,
	str,
	union,
} from '@earendil-works/pi-schema'
import { customMarksSchema, workId } from '@novelive/format/model'
import { crewRoleSchema, crewRoles, nonEmptyId } from './refs'

export const thinkingLevels = [
	'minimal',
	'low',
	'medium',
	'high',
	'xhigh',
	'max',
] as const
export const thinkingLevelsSchema = arr(oneOf(thinkingLevels), {
	uniqueItems: true,
})
export const thinkingLevelSchema = oneOf(['off', ...thinkingLevels])
const textSlotSchema = oneOf(['fast', 'main', 'writing', 'visual'])

export const modelRefSchema = obj({
	providerId: str({ minLength: 1 }),
	modelId: str({ minLength: 1 }),
	thinkingLevel: opt(thinkingLevelSchema),
})

export const roleModelBindingSchema = union([
	textSlotSchema,
	obj({ slot: textSlotSchema, thinkingLevel: thinkingLevelSchema }),
	modelRefSchema,
])
export type RoleModelBinding = Static<typeof roleModelBindingSchema>

export const writerReplacement = obj({
	name: opt(str()),
	find: str({ minLength: 1 }),
	flags: opt(str()),
	replace: str(),
	enabled: opt(bool()),
	scope: opt(oneOf(['body', 'full_script'])),
})
export const writerSampling = obj({
	temperature: opt(nullable(num({ minimum: 0, maximum: 2 }))),
	topP: opt(nullable(num({ minimum: 0, maximum: 1 }))),
	maxOutputTokens: opt(
		nullable(int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
	),
})
export const writerSettings = obj({
	style: str(),
	constraints: str(),
	sampling: opt(writerSampling),
	replacements: arr(writerReplacement),
})

export const stepKindSchema = oneOf([
	'outline',
	'first_chapter_visual',
	'ch1_playtest',
	'chapter_write',
	'chapter_review',
	'chapter_direct',
	'chapter_paint',
	'chapter_inspect',
	'chapter_publish',
	'custom_check',
])
export const failurePolicySchema = oneOf([
	'stop_and_wait',
	'keep_valid',
	'use_placeholder',
])
export const workflowStepSchema = obj({
	kind: opt(stepKindSchema),
	dependsOn: opt(arr(nonEmptyId, { uniqueItems: true })),
	modelBinding: opt(nullable(roleModelBindingSchema)),
	failurePolicy: opt(failurePolicySchema),
	autoAccept: opt(bool()),
	requirement: opt(nonEmptyId),
	pauseAfter: opt(bool()),
	pauseNote: opt(str()),
	confirmIllustrations: opt(bool()),
	confirmCharacters: opt(bool()),
	stepId: nonEmptyId,
	role: crewRoleSchema,
	enabled: bool(),
	gate: oneOf(['manual', 'auto']),
	maxRetries: opt(int({ minimum: 0 })),
	maxReviewRounds: opt(int({ minimum: 1 })),
	batchingMode: opt(oneOf(['chapter_by_chapter', 'write_volume_then_paint'])),
})
export type WorkflowStepDto = Static<typeof workflowStepSchema>

export const presetSchema = obj({
	name: nonEmptyId,
	steps: arr(workflowStepSchema, { minItems: 1 }),
})
export const responsibilitiesSchema = arr(
	obj({
		stepId: nonEmptyId,
		enabled: opt(bool()),
		maxReviewRounds: opt(int({ minimum: 1 })),
		autoAccept: opt(bool()),
	}),
	{ uniqueItems: true },
)
export const rolePreferenceSchema = obj({
	toolPermissions: opt(map(bool())),
	systemPrompt: opt(str()),
	responsibilities: opt(responsibilitiesSchema),
})
export type RolePreference = Static<typeof rolePreferenceSchema>
const rolePref = opt(rolePreferenceSchema)
export const rolePreferencesSchema = obj({
	producer: rolePref,
	archivist: rolePref,
	writer: rolePref,
	reviewer: rolePref,
	director: rolePref,
	painter: rolePref,
	art_supervisor: rolePref,
})
export const creationDefaultsSchema = obj({
	adaptation: opt(oneOf(['faithful', 'balanced', 'condensed'])),
	stagingDensity: opt(oneOf(['loose', 'standard', 'aggressive'])),
	language: opt(nonEmptyId),
	requirements: opt(str()),
	outputResolution: opt(oneOf(['2K', '4K'])),
	fidelityReview: opt(bool()),
	styleReview: opt(bool()),
	customMarks: opt(customMarksSchema),
	workflowPreset: opt(nonEmptyId),
	batchingMode: opt(oneOf(['chapter_by_chapter', 'write_volume_then_paint'])),
})
export type CreationDefaults = Static<typeof creationDefaultsSchema>
export const appPreferences = {
	purpose: opt(oneOf(['create', 'play'])),
	closeAction: opt(oneOf(['ask', 'tray', 'quit'])),
	creationDefaults: opt(creationDefaultsSchema),
	workflowPresets: opt(arr(presetSchema)),
	notifications: opt(
		obj({
			confirm: opt(bool()),
			attention: opt(bool()),
			chapterReady: opt(bool()),
			workDone: opt(bool()),
			sound: opt(bool()),
		}),
	),
	playerDefaults: opt(
		obj({
			textMillisecondsPerCharacter: opt(num({ minimum: 0 })),
			autoPlaySpeedMultiplier: opt(num({ exclusiveMinimum: 0 })),
			fontSize: opt(num({ exclusiveMinimum: 0 })),
			dialogueOpacity: opt(num({ minimum: 0, maximum: 1 })),
			dialogueStyle: opt(nonEmptyId),
			skipRead: opt(bool()),
			fullscreen: opt(bool()),
		}),
	),
}
export const memberRole = oneOf([...crewRoles, 'painterVariant'])
const bindingSource = oneOf(['step', 'work', 'global', 'default', 'regular'])
const resolvedBinding = obj({
	binding: roleModelBindingSchema,
	source: bindingSource,
	actualModel: nullable(str()),
	providerId: opt(str()),
	slot: textSlotSchema,
	capabilities: arr(oneOf(['text', 'vision'])),
	fallbackReason: nullable(str()),
})
const rolePatchSchema = obj({
	binding: opt(nullable(roleModelBindingSchema)),
	fastBinding: opt(nullable(roleModelBindingSchema)),
	toolPermissions: opt(nullable(map(nullable(bool())))),
	systemPrompt: opt(nullable(str())),
	responsibilities: opt(nullable(responsibilitiesSchema)),
	writer: opt(nullable(writerSettings)),
})
export type RoleSettingsPatch = Static<typeof rolePatchSchema>
const roleView = obj({
	workId: opt(workId),
	role: memberRole,
	revision: nonEmptyId,
	planRevision: nonEmptyId,
	binding: nullable(roleModelBindingSchema),
	fastBinding: nullable(roleModelBindingSchema),
	effectiveBinding: resolvedBinding,
	effectiveFastBinding: resolvedBinding,
	builtInPrompt: str(),
	systemPrompt: str(),
	promptSource: bindingSource,
	tools: arr(
		obj({
			name: nonEmptyId,
			description: str(),
			enabled: bool(),
			source: bindingSource,
		}),
	),
	responsibilities: responsibilitiesSchema,
	writer: opt(writerSettings),
	writerSource: opt(bindingSource),
	overrides: rolePatchSchema,
	effectiveFrom: lit('next_request'),
})
export const settingsCommands = {
	'crew.roleSettings.get': {
		input: obj({
			workId: opt(workId),
			role: memberRole,
			stepId: opt(nonEmptyId),
			chapterId: opt(nonEmptyId),
		}),
		output: roleView,
	},
	'crew.roleSettings.save': {
		input: obj({
			workId,
			role: memberRole,
			revision: nonEmptyId,
			patch: rolePatchSchema,
		}),
		output: roleView,
	},
}
export const settingsChangedSchema = obj({
	type: lit('crew.settingsChanged'),
	payload: obj({
		workId,
		revision: nonEmptyId,
		planRevision: nonEmptyId,
		roles: arr(memberRole),
		changedFields: arr(nonEmptyId),
	}),
})
