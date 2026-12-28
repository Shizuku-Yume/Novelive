import type { DecisionReceipt, ResolutionInput } from '../../contract/decisions'
import type { DecisionRef, ObjectRef } from '../../contract/refs'
import type { ProductionDemand } from '../execution'
import type { CrewRole, RoleRuleRecord } from '../project'

export type RuleChange = {
	action: 'add' | 'update' | 'toggle' | 'remove'
	requestedByRole: CrewRole
	before: RoleRuleRecord | null
	after: Pick<
		RoleRuleRecord,
		'role' | 'scopeChapterId' | 'text' | 'enabled'
	> | null
}

export type QueueEffect = {
	demand?: ProductionDemand
	additional?: ProductionDemand[]
	front: boolean
	returnedContent?: string
	abortSessionIds?: string[]
}
export type Decision = {
	input: ResolutionInput
	ref: DecisionRef
	state: 'claimed' | 'written' | 'scheduled' | 'complete'
	writes: ObjectRef[]
	effect: QueueEffect
	executionIds: string[]
	receipt: DecisionReceipt | null
}
