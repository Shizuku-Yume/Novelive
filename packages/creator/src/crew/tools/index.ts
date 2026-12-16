import type { CrewTool } from '../../agent-runtime'
import { type ArtToolsContext, createArtTools } from './art'
import { type BibleToolsContext, createBibleTools } from './bible'
import { type CrewSyncToolsContext, createCrewSyncTools } from './crew-sync'
import { createReviewTools, type ReviewToolsContext } from './review'
import { createRulesTools, type RulesToolsContext } from './rules'
import { createScriptTools, type ScriptToolsContext } from './script'
import { createSourceTools, type SourceToolsContext } from './source'
import { createWorkflowTools, type WorkflowToolsContext } from './workflow'

export * from './art'
export * from './bible'
export * from './crew-sync'
export * from './review'
export * from './rules'
export * from './script'
export * from './source'
export * from './workflow'

export interface CrewToolsetContext
	extends SourceToolsContext,
		BibleToolsContext,
		ScriptToolsContext,
		ReviewToolsContext,
		ArtToolsContext,
		WorkflowToolsContext,
		RulesToolsContext,
		CrewSyncToolsContext {}

export const ALL_CREW_TOOL_NAMES: readonly string[] = [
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
	'edit_scene',
	'review_submit',
	'review_return_to_writer',
	'assets_read',
	'art_direct',
	'art_paint',
	'art_inspect',
	'workflow_read_plan',
	'workflow_update_plan',
	'workflow_update_work_settings',
	'workflow_control',
	'workflow_dispatch',
	'rules_list',
	'rules_write',
	'writer_config_read',
	'writer_config_write',
	'crew_sync_report',
	'crew_propose_downstream',
] as const

export function createAllCrewTools(ctx: CrewToolsetContext): CrewTool[] {
	return [
		...createSourceTools(ctx),
		...createBibleTools(ctx),
		...createScriptTools(ctx),
		...createReviewTools(ctx),
		...createArtTools(ctx),
		...createWorkflowTools(ctx),
		...createRulesTools(ctx),
		...createCrewSyncTools(ctx),
	] as CrewTool[]
}
