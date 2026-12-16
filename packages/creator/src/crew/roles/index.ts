import { isDeepStrictEqual } from 'node:util'
import type { CrewTool } from '../../agent-runtime'
import type { AnchorKind, CrewRole, MessageFocus } from '../../domain'
import { preferences, rolePreference } from '../../domain/settings'
import { type CrewToolsetContext, createAllCrewTools } from '../tools'
import { filterToolsForRole, RoleBoundaryError } from './boundaries'
import {
	type CrewConfigLike,
	type ResolvedCrewModelSlot,
	resolveCrewRoleModel,
	type WorkRoleModelOverrides,
} from './model-resolver'
import { renderRolePrompt } from './prompts'
import {
	formatMessageFocusContext,
	getRoleDefinition,
	isAnchorAllowedForRole,
	type RoleDefinition,
} from './registry'

export * from './boundaries'
export * from './model-resolver'
export * from './prompts'
export * from './registry'
export * from './writer-flow'

export interface AssembleRoleSessionInput {
	allowedTools?: readonly string[]
	role: CrewRole
	anchorKind: AnchorKind
	anchorId: string
	context: Omit<CrewToolsetContext, 'role'>
	promptVars?: Record<string, string | undefined>
	focus?: MessageFocus | null
	config?: CrewConfigLike
	workModelOverrides?: WorkRoleModelOverrides
	isPainterVariant?: boolean
}

export interface AssembledRoleSession {
	definition: RoleDefinition
	systemPrompt: string
	tools: CrewTool[]
	refresh: () => Promise<
		Pick<AssembledRoleSession, 'systemPrompt' | 'tools'> | undefined
	>
	modelResolution?: ResolvedCrewModelSlot
	focusContext?: string
}

export function assembleRoleTools(
	role: CrewRole,
	ctx: Omit<CrewToolsetContext, 'role'>,
): CrewTool[] {
	const allTools = createAllCrewTools({ ...ctx, role })
	return filterToolsForRole(role, allTools)
}

export function assembleRoleSession(
	input: AssembleRoleSessionInput,
): AssembledRoleSession {
	const definition = getRoleDefinition(input.role)
	if (!isAnchorAllowedForRole(input.role, input.anchorKind)) {
		const error = new RoleBoundaryError(
			input.role,
			'write_domain',
			`anchor:${input.anchorKind}`,
		)
		const anchorLabels: Record<string, string> = {
			work: '作品',
			import: '导入',
			volume: '分卷',
			chapter: '章节',
			style: '画风',
			character: '角色',
			location: '场景',
			cg: '插画',
		}
		const kindLabel = anchorLabels[input.anchorKind] ?? '会话对象'
		const allowed = definition.anchors
			.map((kind) => anchorLabels[kind] ?? '会话对象')
			.join('、')
		error.message = `角色「${definition.title}」不支持锚点类型「${kindLabel}」（允许：${allowed}）`
		throw error
	}
	if (input.anchorId.trim().length === 0) {
		const error = new RoleBoundaryError(
			input.role,
			'write_domain',
			`anchor:${input.anchorKind}`,
		)
		error.message = `角色「${definition.title}」的会话锚点标识不能为空`
		throw error
	}

	const { project, workId, readRoleSettings } = input.context
	const local = () => preferences(project, workId).roleOverrides?.[input.role]
	const global =
		input.context.roleSettings ?? input.config?.production?.roleSettings
	let prefs = rolePreference(global?.[input.role], local())
	const available = assembleRoleTools(input.role, input.context).filter(
		(tool) => !input.allowedTools || input.allowedTools.includes(tool.name),
	)
	const current = () => ({
		systemPrompt: renderRolePrompt(
			input.role,
			input.promptVars,
			prefs.systemPrompt,
		),
		tools: available.filter(
			(tool) => prefs.toolPermissions?.[tool.name] !== false,
		),
	})
	const modelResolution = input.config
		? resolveCrewRoleModel(input.config, input.role, {
				workOverrides: input.workModelOverrides,
				isPainterVariant: input.isPainterVariant,
			})
		: undefined
	const focusContext = input.focus
		? formatMessageFocusContext(input.focus)
		: undefined

	return {
		definition,
		...current(),
		async refresh() {
			const defaults = readRoleSettings ? await readRoleSettings() : global
			const next = rolePreference(defaults?.[input.role], local())
			if (
				prefs.systemPrompt === next.systemPrompt &&
				isDeepStrictEqual(prefs.toolPermissions, next.toolPermissions)
			)
				return
			prefs = next
			return current()
		},
		modelResolution,
		focusContext,
	}
}
