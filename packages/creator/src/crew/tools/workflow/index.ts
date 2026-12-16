import type { CrewTool } from '../../../agent-runtime'
import { createWorkflowControlTool } from './control'
import { createWorkflowToolDeps } from './deps'
import { createWorkflowDispatchTool } from './dispatch'
import {
	createWorkflowReadPlanTool,
	createWorkflowUpdatePlanTool,
} from './plan'
import { createWorkflowUpdateWorkSettingsTool } from './settings'
import type { WorkflowToolsContext } from './types'

export { WORKFLOW_PRESETS } from './presets'
export type {
	WorkflowControlHooks,
	WorkflowPresetName,
	WorkflowPresetStepDefinition,
	WorkflowToolsContext,
} from './types'

export function createWorkflowTools(ctx: WorkflowToolsContext): CrewTool[] {
	const deps = createWorkflowToolDeps(ctx)
	return [
		createWorkflowReadPlanTool(ctx, deps),
		createWorkflowUpdatePlanTool(ctx, deps),
		createWorkflowUpdateWorkSettingsTool(ctx, deps),
		createWorkflowControlTool(ctx, deps),
		createWorkflowDispatchTool(ctx, deps),
	] as CrewTool[]
}
