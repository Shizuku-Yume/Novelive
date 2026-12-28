import type { CrewRole } from '../../domain/project'

export type RoleWriteDomain =
	| 'volumes'
	| 'illustrations'
	| 'bible'
	| 'script'
	| 'review'
	| 'staging'
	| 'assets'
	| 'inspection'
	| 'workflow'
	| 'work_settings'
	| 'own_rules'
	| 'all_rules'
	| 'writer_config'
	| 'sync'
	| 'proposals'

export const ROLE_TOOL_NAMES: Readonly<Record<CrewRole, readonly string[]>> = {
	producer: [
		'source_read',
		'source_read_notes',
		'source_search',
		'source_edit_volumes',
		'bible_read',
		'bible_search',
		'bible_write',
		'bible_resolve_conflict',
		'script_read_chapter',
		'script_read_context',
		'script_search',
		'edit_scene',
		'text_replace',
		'assets_read',
		'assets_adopt',
		'art_paint',
		'workflow_read_plan',
		'workflow_update_plan',
		'workflow_update_work_settings',
		'workflow_control',
		'workflow_dispatch',
		'craft_read',
		'rules_list',
		'crew_delegate',
		'crew_show_card',
		'rules_write',
		'writer_config_read',
		'writer_config_write',
	],
	archivist: [
		'source_read',
		'source_read_notes',
		'source_search',
		'source_edit_volumes',
		'source_screen_illustrations',
		'bible_read',
		'bible_search',
		'bible_write',
		'bible_resolve_conflict',
		'craft_read',
		'rules_list',
		'crew_delegate',
		'crew_show_card',
		'rules_write',
		'crew_sync_report',
		'crew_propose_downstream',
	],
	writer: [
		'source_read',
		'source_search',
		'bible_read',
		'bible_search',
		'script_read_chapter',
		'script_read_context',
		'script_search',
		'edit_scene',
		'craft_read',
		'rules_list',
		'crew_delegate',
		'crew_show_card',
		'rules_write',
		'writer_config_read',
		'writer_config_write',
		'crew_sync_report',
		'crew_propose_downstream',
	],
	reviewer: [
		'source_read',
		'source_search',
		'bible_read',
		'bible_search',
		'script_read_chapter',
		'script_read_context',
		'script_search',
		'review_submit',
		'review_return_to_writer',
		'craft_read',
		'rules_list',
		'crew_delegate',
		'crew_show_card',
		'rules_write',
		'crew_sync_report',
		'crew_propose_downstream',
	],
	director: [
		'script_read_chapter',
		'script_read_context',
		'script_search',
		'bible_read',
		'bible_search',
		'assets_read',
		'art_direct',
		'craft_read',
		'rules_list',
		'crew_delegate',
		'crew_show_card',
		'rules_write',
		'crew_sync_report',
		'crew_propose_downstream',
	],
	painter: [
		'assets_read',
		'assets_adopt',
		'art_paint',
		'bible_read',
		'craft_read',
		'rules_list',
		'crew_delegate',
		'crew_show_card',
		'rules_write',
		'crew_sync_report',
	],
	art_supervisor: [
		'assets_read',
		'art_inspect',
		'bible_read',
		'craft_read',
		'rules_list',
		'crew_delegate',
		'crew_show_card',
		'rules_write',
		'crew_sync_report',
	],
} as const

export const ROLE_WRITE_DOMAINS: Readonly<
	Record<CrewRole, readonly RoleWriteDomain[]>
> = {
	producer: [
		'bible',
		'script',
		'assets',
		'workflow',
		'work_settings',
		'own_rules',
		'all_rules',
		'writer_config',
		'proposals',
	],
	archivist: [
		'volumes',
		'illustrations',
		'bible',
		'own_rules',
		'sync',
		'proposals',
	],
	writer: ['script', 'own_rules', 'writer_config', 'sync', 'proposals'],
	reviewer: ['review', 'own_rules', 'sync'],
	director: ['staging', 'own_rules', 'sync', 'proposals'],
	painter: ['assets', 'own_rules', 'sync'],
	art_supervisor: ['inspection', 'own_rules', 'sync'],
} as const

const ROLE_TOOL_SET: Readonly<Record<CrewRole, ReadonlySet<string>>> = {
	producer: new Set(ROLE_TOOL_NAMES.producer),
	archivist: new Set(ROLE_TOOL_NAMES.archivist),
	writer: new Set(ROLE_TOOL_NAMES.writer),
	reviewer: new Set(ROLE_TOOL_NAMES.reviewer),
	director: new Set(ROLE_TOOL_NAMES.director),
	painter: new Set(ROLE_TOOL_NAMES.painter),
	art_supervisor: new Set(ROLE_TOOL_NAMES.art_supervisor),
}

const ROLE_WRITE_SET: Readonly<Record<CrewRole, ReadonlySet<RoleWriteDomain>>> =
	{
		producer: new Set(ROLE_WRITE_DOMAINS.producer),
		archivist: new Set(ROLE_WRITE_DOMAINS.archivist),
		writer: new Set(ROLE_WRITE_DOMAINS.writer),
		reviewer: new Set(ROLE_WRITE_DOMAINS.reviewer),
		director: new Set(ROLE_WRITE_DOMAINS.director),
		painter: new Set(ROLE_WRITE_DOMAINS.painter),
		art_supervisor: new Set(ROLE_WRITE_DOMAINS.art_supervisor),
	}

export class RoleBoundaryError extends Error {
	constructor(
		readonly role: CrewRole,
		readonly kind: 'tool' | 'write_domain',
		readonly target: string,
	) {
		super(
			kind === 'tool'
				? `角色「${role}」无权调用工具「${target}」`
				: `角色「${role}」无权写入领域「${target}」`,
		)
		this.name = 'RoleBoundaryError'
	}
}

export function canRoleUseTool(role: CrewRole, toolName: string): boolean {
	return ROLE_TOOL_SET[role].has(toolName)
}

function canRoleWriteDomain(role: CrewRole, domain: RoleWriteDomain): boolean {
	return ROLE_WRITE_SET[role].has(domain)
}

export function assertRoleToolAllowed(role: CrewRole, toolName: string): void {
	if (!canRoleUseTool(role, toolName)) {
		throw new RoleBoundaryError(role, 'tool', toolName)
	}
}

export function assertRoleWriteAllowed(
	role: CrewRole,
	domain: RoleWriteDomain,
): void {
	if (!canRoleWriteDomain(role, domain)) {
		throw new RoleBoundaryError(role, 'write_domain', domain)
	}
}

export function filterToolsForRole<T extends { readonly name: string }>(
	role: CrewRole,
	tools: readonly T[],
): T[] {
	const allowed = ROLE_TOOL_SET[role]
	return tools.filter((tool) => allowed.has(tool.name))
}
