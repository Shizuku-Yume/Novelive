import { isDeepStrictEqual } from 'node:util'
import type { CrewTool } from '../../agent-runtime'
import type { AnchorKind, CrewRole, MessageFocus } from '../../domain'
import { isManualSession } from '../../domain/sessions'
import { preferences, rolePreference } from '../../domain/settings'
import {
	type CrewToolsetContext,
	createAllCrewTools,
	type DelegateScope,
} from '../tools'
import { authorityPrompt } from './authority'
import { filterToolsForRole, RoleBoundaryError } from './boundaries'
import {
	type CrewConfigLike,
	type ResolvedCrewModelSlot,
	resolveCrewRoleModel,
	type WorkRoleModelOverrides,
} from './model-resolver'
import {
	delegationPrompt,
	renderRolePrompt,
	requirementsPrompt,
	showCardPrompt,
} from './prompts'
import {
	formatMessageFocusContext,
	getRoleDefinition,
	isAnchorAllowedForRole,
	type RoleDefinition,
} from './registry'

export { bindTurnAuthority } from './authority'
export * from './boundaries'
export * from './model-resolver'
export * from './prompts'
export * from './registry'
export * from './writer-flow'

export interface AssembleRoleSessionInput {
	onChildStarted?: DelegateScope['onChildStarted']
	allowedTools?: readonly string[]
	role: CrewRole
	anchorKind: AnchorKind
	anchorId: string
	context: Omit<CrewToolsetContext, 'role'>
	promptVars?: Record<string, string | undefined>
	/** 创作者写给整部作品的改编要求。 */
	requirements?: string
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
	delegate?: DelegateScope,
): CrewTool[] {
	const allTools = createAllCrewTools({ ...ctx, role }, delegate)
	return filterToolsForRole(role, allTools)
}

export function assembleRoleSession(
	input: AssembleRoleSessionInput,
): AssembledRoleSession {
	const definition = getRoleDefinition(input.role)
	const manualWork =
		isManualSession(input.context.sessionId) &&
		input.anchorKind === 'work' &&
		input.anchorId === input.context.workId
	if (!manualWork && !isAnchorAllowedForRole(input.role, input.anchorKind)) {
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
	const settings = (defaults: typeof global, child = false) => {
		const inherited = defaults?.[input.role]
		const pref = rolePreference(inherited, local())
		// 委派、成员发卡和子助手查阅均须全局与作品同时允许。
		for (const [name, allowed] of Object.entries(
			inherited?.toolPermissions ?? {},
		)) {
			if (
				allowed === false &&
				(child || name === 'crew_delegate' || name === 'crew_show_card')
			)
				pref.toolPermissions = { ...pref.toolPermissions, [name]: false }
		}
		return pref
	}
	const latest = async () =>
		readRoleSettings ? await readRoleSettings() : global
	const inStep = (tool: CrewTool) =>
		!input.allowedTools || input.allowedTools.includes(tool.name)
	const available = assembleRoleTools(input.role, input.context, {
		project,
		sessionId: input.context.sessionId,
		title: definition.title,
		onChildStarted: input.onChildStarted,
		readTextConcurrency: input.context.readTextConcurrency,
		forChild(sessionId) {
			const candidates = assembleRoleTools(input.role, {
				...input.context,
				sessionId,
			}).filter(inStep)
			return async () => {
				const permissions = settings(await latest(), true).toolPermissions
				return candidates.filter((tool) => permissions?.[tool.name] !== false)
			}
		},
	}).filter(inStep)
	let prefs = settings(global)
	let scope = input.context.manualTurn?.current
	const current = () => {
		const tools = available.filter(
			(tool) => prefs.toolPermissions?.[tool.name] !== false,
		)
		const prompt = renderRolePrompt(
			input.role,
			input.promptVars,
			prefs.systemPrompt,
		)
		return {
			systemPrompt:
				prompt +
				requirementsPrompt(input.requirements) +
				delegationPrompt(input.role, tools) +
				showCardPrompt(tools) +
				authorityPrompt(scope),
			tools,
		}
	}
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
			const next = settings(await latest())
			if (
				scope === input.context.manualTurn?.current &&
				prefs.systemPrompt === next.systemPrompt &&
				isDeepStrictEqual(prefs.toolPermissions, next.toolPermissions)
			)
				return
			prefs = next
			scope = input.context.manualTurn?.current
			return current()
		},
		modelResolution,
		focusContext,
	}
}
