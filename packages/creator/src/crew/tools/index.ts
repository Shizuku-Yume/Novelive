import type { CrewTool } from '../../agent-runtime'
import { type ArtToolsContext, createArtTools } from './art'
import { type BibleToolsContext, createBibleTools } from './bible'
import { craftRead } from './craft'
import { type CrewSyncToolsContext, createCrewSyncTools } from './crew-sync'
import { createDelegateTool, type DelegateScope } from './delegate'
import { createTextReplaceTool } from './replace'
import { createReviewTools, type ReviewToolsContext } from './review'
import { createRulesTools, type RulesToolsContext } from './rules'
import { createScriptTools, type ScriptToolsContext } from './script'
import { createScriptSearchTool } from './script-search'
import { createShowCardTool } from './show-card'
import { createSourceTools, type SourceToolsContext } from './source'
import { createWorkflowTools, type WorkflowToolsContext } from './workflow'

export * from './art'
export { continuityText } from './art/continuity'
export {
	ASSET_KIND_LABELS,
	ASSET_STATUS_LABELS,
	SCOPE_LEVEL_LABELS,
} from './art/labels'
export { screenDraft } from './art/screening'
export { chapterStagingReview } from './art/staging'
export type { CrewStyleSummary } from './art/types'
export * from './bible'
export { COLLECTION_LABELS } from './bible/constants'
export { entryDisplayLabel, entrySummaryText } from './bible/labels'
export type { CraftReadDetails } from './craft'
export * from './crew-sync'
export * from './delegate'
export type { TextReplaceDetails } from './replace'
export * from './review'
export * from './rules'
export * from './script'
export { type SceneLineFix, saveLineFixes } from './script-edit'
export type { ScriptSearchDetails } from './script-search'
export * from './source'
export * from './workflow'
export { stepLabel, WORK_STATUS_LABELS } from './workflow/helpers'
export type {
	ReadPlanDetails,
	UpdatePlanDetails,
	UpdateWorkSettingsDetails,
	WorkflowControlDetails,
	WorkflowDispatchDetails,
} from './workflow/types'

export interface CrewToolsetContext
	extends SourceToolsContext,
		BibleToolsContext,
		ScriptToolsContext,
		ReviewToolsContext,
		ArtToolsContext,
		WorkflowToolsContext,
		RulesToolsContext,
		CrewSyncToolsContext {
	readTextConcurrency?: () => Promise<number>
}

export const ALL_CREW_TOOL_NAMES = [
	'source_read',
	'source_read_notes',
	'source_search',
	'source_edit_volumes',
	'source_screen_illustrations',
	'bible_read',
	'bible_search',
	'bible_write',
	'bible_resolve_conflict',
	'script_read_chapter',
	'script_read_context',
	'script_search',
	'edit_scene',
	'text_replace',
	'review_submit',
	'review_return_to_writer',
	'assets_read',
	'assets_adopt',
	'art_direct',
	'art_paint',
	'art_inspect',
	'workflow_read_plan',
	'workflow_update_plan',
	'workflow_update_work_settings',
	'workflow_control',
	'workflow_dispatch',
	'craft_read',
	'rules_list',
	'rules_write',
	'writer_config_read',
	'writer_config_write',
	'crew_delegate',
	'crew_show_card',
	'crew_sync_report',
	'crew_propose_downstream',
] as const

export function createAllCrewTools(
	ctx: CrewToolsetContext,
	delegate?: DelegateScope,
): CrewTool[] {
	return [
		...createSourceTools(ctx),
		...createBibleTools(ctx),
		...createScriptTools(ctx),
		createScriptSearchTool(ctx),
		createTextReplaceTool(ctx),
		...createReviewTools(ctx),
		...createArtTools(ctx),
		...createWorkflowTools(ctx),
		craftRead,
		...createRulesTools(ctx),
		createDelegateTool(delegate),
		createShowCardTool(ctx),
		...createCrewSyncTools(ctx),
	] as CrewTool[]
}
