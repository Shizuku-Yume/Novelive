import type { WorkSettings } from '@novelive/format/model'
import type { UiCardField } from '../../../agent-runtime'
import type { DecisionReceipt } from '../../../contract/decisions'
import type { CardAnswer } from '../../../domain/decisions'
import type {
	CrewRole,
	DomainProject,
	WorkflowPlanRecord,
	WorkflowStep,
	WorkRecord,
	WorkStatus,
} from '../../../domain/project'
import type { WorkflowControlArgs, WorkflowDispatchArgs } from './params'

export interface WorkflowControlHooks {
	onPause?: (workId: string, reason?: string) => Promise<void> | void
	onResume?: (workId: string, reason?: string) => Promise<void> | void
	/** 流程改过之后，等着的确认卡按新流程重来：不用停了就接着做。 */
	onPlanChange?: (workId: string) => void
	onAnswer?: (workId: string, answer: CardAnswer) => Promise<DecisionReceipt>
	onPriorityChange?: (
		workId: string,
		priority: number,
		reason?: string,
	) => Promise<void> | void
}

export interface WorkflowToolsContext {
	workflowPresets?: {
		name: string
		steps: import('../../../contract/settings').WorkflowStepDto[]
	}[]
	roleSettings?: import('../../../contract/config-schema').ProductionSettings['roleSettings']
	readRoleSettings?: () => Promise<WorkflowToolsContext['roleSettings']>
	creationDefaults?: import('../../../contract/settings').CreationDefaults
	onPreferenceChange?: (
		workId: string,
		revision: string,
		planRevision: string,
		changedFields: string[],
	) => void
	project: DomainProject
	workId: string
	volumeId: string
	role: CrewRole
	sessionId: string
	controlHooks?: WorkflowControlHooks
}

export type {
	WorkflowPresetName,
	WorkflowPresetStepDefinition,
} from '../../../domain/settings'
export interface WorkflowToolError<T> {
	content: { type: 'text'; text: string }[]
	details: T
	isError: boolean
}

export interface WorkflowToolDeps {
	resolveDisplayText: (text: string) => string
	cardEcho: (text: string | undefined, fallback: string) => string
	producerGuard: <T>(details: T) => WorkflowToolError<T> | null
}

export interface WorkSettingsSummary {
	requirements?: string
	adaptation: WorkSettings['adaptation']
	density: WorkSettings['stagingDensity']
	targetLanguage: string
	resolution: WorkSettings['outputResolution']
	accentColor?: string
	customMarks: WorkSettings['customMarks']
}

export interface ReadPlanDetails {
	planRevision?: string
	steps: WorkflowStep[]
	workStatus: WorkStatus | null
	settings: WorkSettingsSummary | null
	volumeId: string
	chapterId?: string
}

export interface UpdatePlanDetails {
	plan?: WorkflowPlanRecord
	proposalId: string
	preset?: string
	scopeLabel: string
}

export interface UpdateWorkSettingsDetails {
	settings: WorkSettingsSummary | null
	changedFields: string[]
	proposalId: string
}

export interface WorkflowControlDetails {
	action: WorkflowControlArgs['action']
	progress?: Pick<DecisionReceipt, 'status' | 'summary'>
	work?: WorkRecord
	priority?: number
	reason?: string
	/** 点了哪张卡。 */
	card?: string
}

export interface WorkflowDispatchDetails {
	mode: 'confirm_proposal' | DecisionReceipt['status']
	actionKind: WorkflowDispatchArgs['actionKind']
	targetId: string
	proposalId: string
	title: string
	summary: string
	fields: UiCardField[]
}
