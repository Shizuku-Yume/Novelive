import { dropLegacyWriterSampling } from '../../config'
import type { CommandInput, CommandOutput } from '../../contract'
import type {
	ProductionRole,
	RoleModelBinding,
} from '../../contract/config-schema'
import type { RoleSettingsPatch } from '../../contract/settings'
import {
	type CrewConfigLike,
	canRoleUseTool,
	evaluateWorkflowPlan,
	getRoleDefinition,
	hasCrewModelVision,
	loadRolePromptTemplate,
	resolveCrewRoleModel,
	saveCheckedPlan,
} from '../../crew'
import type { DomainProject, WorkflowStep } from '../../domain/project'
import { DomainProjectError } from '../../domain/project'
import {
	editableStep,
	ensureRevision,
	normalizePlanInput,
	type Preferences,
	preferences,
	rolePreference,
	settingsRevision,
	writePreferences,
} from '../../domain/settings'
import { defaultBindingForMemberRole } from './dto'
import type { CapabilityHandlerModule, CrewHandlerContext } from './types'

const toolDescriptions: Record<string, string> = {
	crew_delegate: '让同职务的子助手并行查阅资料，只返回结论。',
	crew_show_card: '展示重要成果，查找或重显已有待办卡。',
	source_read: '按章节和段落核对原作。',
	source_search: '按词句定位原作中的出处。',
	source_read_notes: '查看已整理的原文笔记。',
	source_edit_volumes: '调整分卷结构与章节归属。',
	source_screen_illustrations: '筛选原作插图并决定取舍。',
	bible_read: '查看角色、地点与术语设定。',
	bible_search: '按名称或关键词检索设定。',
	bible_write: '新增或更新角色与世界设定。',
	bible_resolve_conflict: '合并或裁定冲突的设定条目。',
	script_read_chapter: '查看当前章已交付的剧本。',
	script_read_context: '读取上一章结尾与下一章开头。',
	script_search: '在全书剧本里查找台词、角色或素材。',
	assets_read: '查看已生成的立绘与场景素材。',
	art_direct: '安排分镜、构图与演出调度。',
	assets_adopt: '把候选图换成正在使用的图。',
	art_paint: '生成立绘、背景与剧情插图。',
	art_inspect: '对照设定与画风验收画面。',
	edit_scene: '修改单场台词、动作与调度。',
	text_replace: '在剧本和设定里统一换掉一个称呼或用词。',
	review_submit: '提交本轮审稿意见与结论。',
	review_return_to_writer: '将未通过的剧本退回编剧返修。',
	rules_list: '读取当前适用的创作规则。',
	rules_write: '新增或更新作品创作规则。',
	crew_sync_report: '向制作组同步当前进展摘要。',
	crew_propose_downstream: '发起影响后续章节的修改提案。',
	writer_config_read: '查看当前编剧预设与约束。',
	writer_config_write: '更新编剧预设与文风配置。',
	workflow_read_plan: '查看当前制作流程与步骤状态。',
	workflow_update_plan: '调整流程步骤与门禁配置。',
	workflow_update_work_settings: '修改作品级创作参数。',
	workflow_control: '启动、暂停或推进制作流程。',
	workflow_dispatch: '向其他制作组职务分派任务。',
}

type Request = CommandInput<'crew.roleSettings.get'>
type View = CommandOutput<'crew.roleSettings.get'>
type Binding = View['effectiveBinding']
function resolveBinding(
	input: Request,
	config: CrewConfigLike,
	prefs: ReturnType<typeof preferences>,
	stepBinding?: RoleModelBinding,
	fast = false,
): Binding {
	const key = input.role
	const local = fast
		? prefs.memberFastModelOverrides?.[key]
		: prefs.memberModelOverrides?.[key]
	const global = fast
		? config.production?.roleFastModels?.[key]
		: config.production?.roleModels?.[key]
	if (fast && !local && !global)
		return {
			...resolveBinding(input, config, prefs, stepBinding),
			source: 'regular',
			fallbackReason: 'fast_unset',
		}
	const binding =
		stepBinding ?? local ?? global ?? defaultBindingForMemberRole(key)
	const role = key === 'painterVariant' ? 'painter' : key
	const model = resolveCrewRoleModel(config, role, {
		isPainterVariant: key === 'painterVariant',
		stepBinding,
		workOverrides: prefs.memberModelOverrides,
		workFastOverrides: prefs.memberFastModelOverrides,
		fast,
	})
	const source = stepBinding
		? 'step'
		: local
			? 'work'
			: global
				? 'global'
				: 'default'
	if (!model.ok)
		return {
			source,
			binding,
			slot: model.slot,
			actualModel: null,
			capabilities: [],
			fallbackReason: model.reason,
		}
	const name = model.resolved.model.trim()
	return {
		source,
		binding,
		slot: model.slot,
		actualModel: name || null,
		providerId: model.provider?.id,
		capabilities: name
			? hasCrewModelVision(model.resolved)
				? ['text', 'vision']
				: ['text']
			: [],
		fallbackReason: !name
			? 'missing_model'
			: model.fallbackFrom
				? 'slot_unavailable'
				: typeof binding === 'object' &&
						'providerId' in binding &&
						!model.directRef
					? 'binding_unavailable'
					: null,
	}
}
function roleView(
	project: DomainProject | undefined,
	input: Request,
	config: CrewConfigLike,
): View {
	const { workId, role: key } = input
	const role = key === 'painterVariant' ? 'painter' : key
	let prefs: Preferences = {}
	let plan: ReturnType<typeof evaluateWorkflowPlan> | undefined
	if (project && workId) {
		const work = project.store.getWork(workId)
		if (!work) throw new DomainProjectError('not_found', '找不到作品。', workId)
		prefs = work.metadata
		dropLegacyWriterSampling(prefs.writerOverride)
		plan = evaluateWorkflowPlan(project, {
			workId,
			volumeId: work.volumeId,
			chapterId: input.chapterId,
		})
	}
	const global = config.production?.roleSettings?.[role]
	const local = prefs.roleOverrides?.[role]
	const effective = rolePreference(global, local)
	const builtInPrompt = loadRolePromptTemplate(role)
	const systemPrompt = effective.systemPrompt || builtInPrompt
	const planRevision =
		plan?.planRevision ??
		settingsRevision(
			{},
			config.creationDefaults?.workflowPreset ?? 'default',
			config.workflowPresets,
		)
	const step = input.stepId ? plan?.stepMap[input.stepId] : undefined
	if (input.stepId && step?.role !== role)
		throw { code: 'validation', message: '目标步骤不属于所选职务。' }
	const stepBinding =
		key === 'painterVariant'
			? undefined
			: (step?.options?.modelBinding as RoleModelBinding | undefined)
	const own = Object.hasOwn
	const binding = prefs.memberModelOverrides?.[key] ?? null
	const fastBinding = prefs.memberFastModelOverrides?.[key] ?? null
	const writer = prefs.writerOverride ?? config.production?.writer
	return {
		workId,
		role: key,
		revision: settingsRevision(prefs, planRevision, config.production),
		planRevision,
		binding,
		fastBinding,
		effectiveBinding: resolveBinding(input, config, prefs, stepBinding),
		effectiveFastBinding: resolveBinding(
			input,
			config,
			prefs,
			stepBinding,
			true,
		),
		builtInPrompt,
		systemPrompt,
		promptSource:
			systemPrompt === builtInPrompt
				? 'default'
				: local?.systemPrompt !== undefined
					? 'work'
					: 'global',
		tools: getRoleDefinition(role).toolNames.map((name) => ({
			name,
			description: toolDescriptions[name],
			enabled:
				effective.toolPermissions?.[name] !== false &&
				((name !== 'crew_delegate' && name !== 'crew_show_card') ||
					global?.toolPermissions?.[name] !== false),
			source: own(local?.toolPermissions ?? {}, name)
				? 'work'
				: own(global?.toolPermissions ?? {}, name)
					? 'global'
					: 'default',
		})),
		responsibilities: plan
			? plan.steps
					.filter((s) => s.role === role)
					.map((s) => ({
						stepId: s.stepId,
						enabled: s.enabled,
						maxReviewRounds: s.maxReviewRounds,
						autoAccept:
							s.options?.autoAccept === undefined
								? s.gate === 'auto'
								: s.options.autoAccept === true,
					}))
			: (global?.responsibilities ?? []),
		...(role === 'writer' && writer
			? {
					writer,
					writerSource: prefs.writerOverride
						? ('work' as const)
						: ('global' as const),
				}
			: {}),
		overrides: {
			...local,
			...(binding ? { binding } : {}),
			...(fastBinding ? { fastBinding } : {}),
			...(role === 'writer' && prefs.writerOverride
				? { writer: prefs.writerOverride }
				: {}),
		},
		effectiveFrom: 'next_request',
	}
}
function modifiedBindings(
	before: Partial<Record<ProductionRole, RoleModelBinding>> | undefined,
	role: ProductionRole,
	binding: RoleModelBinding | null | undefined,
) {
	const result = { ...before }
	if (binding === null) delete result[role]
	else if (binding) result[role] = binding
	return Object.keys(result).length ? result : undefined
}
function applyRolePatch(
	project: DomainProject,
	input: CommandInput<'crew.roleSettings.save'>,
	patch: RoleSettingsPatch,
) {
	const { workId, role: key } = input
	const role = key === 'painterVariant' ? 'painter' : key
	const prefs = preferences(project, workId)
	const roles = { ...prefs.roleOverrides }
	const next = { ...roles[role] }
	if (patch.writer !== undefined && role !== 'writer')
		throw { code: 'validation', message: '只有编剧可设置编剧预设。' }
	if (
		key === 'painterVariant' &&
		Object.keys(patch).some((key) => key !== 'binding' && key !== 'fastBinding')
	)
		throw { code: 'validation', message: '画师差分是独立模型绑定。' }
	if (patch.toolPermissions === null) delete next.toolPermissions
	else if (patch.toolPermissions) {
		const permissions = { ...next.toolPermissions }
		for (const [name, enabled] of Object.entries(patch.toolPermissions)) {
			if (!canRoleUseTool(role, name))
				throw {
					code: 'validation',
					message: '不能启用职务法定领域之外的工具：' + name,
				}
			if (enabled === null) delete permissions[name]
			else permissions[name] = enabled
		}
		if (Object.keys(permissions).length) next.toolPermissions = permissions
		else delete next.toolPermissions
	}
	if (patch.systemPrompt === null) delete next.systemPrompt
	else if (patch.systemPrompt !== undefined)
		next.systemPrompt = patch.systemPrompt
	let steps: WorkflowStep[] | undefined
	if (patch.responsibilities !== undefined) {
		const plan = evaluateWorkflowPlan(project, { workId })
		const saved =
			project.store.getWorkflowPlan(workId, 'work', workId)?.steps ?? []
		steps = saved.map((s) => ({ ...s, options: { ...s.options } }))
		const duties = patch.responsibilities ?? []
		for (const previous of next.responsibilities ?? []) {
			const index = steps.findIndex((s) => s.stepId === previous.stepId)
			const original = steps[index]?.options?.beforeDuty
			if (original === null) steps.splice(index, 1)
			else if (original && typeof original === 'object')
				steps[index] = original as WorkflowStep
		}
		if (patch.responsibilities === null) delete next.responsibilities
		else next.responsibilities = duties
		for (const duty of duties) {
			const old = plan.stepMap[duty.stepId]
			if (!old || old.role !== role)
				throw { code: 'validation', message: '只能编辑本职务的步骤。' }
			const index = steps.findIndex((s) => s.stepId === old.stepId)
			const base = editableStep(steps[index] ?? old)
			if (duty.maxReviewRounds !== undefined) delete base.maxRetries
			const [item] = normalizePlanInput([{ ...base, ...duty }])
			item.options = {
				...item.options,
				explicitDuty: true,
				beforeDuty: steps[index] ?? null,
			}
			if (index === -1) steps.push(item)
			else steps[index] = item
		}
	}
	if (Object.keys(next).length) roles[role] = next
	else delete roles[role]
	project.store.runInTransaction(() => {
		if (steps)
			saveCheckedPlan(project, {
				workId,
				scopeKind: 'work',
				scopeId: workId,
				steps,
				updatedBy: 'user',
			})
		writePreferences(project, workId, {
			memberModelOverrides: modifiedBindings(
				prefs.memberModelOverrides,
				key,
				patch.binding,
			),
			memberFastModelOverrides: modifiedBindings(
				prefs.memberFastModelOverrides,
				key,
				patch.fastBinding,
			),
			roleOverrides: Object.keys(roles).length ? roles : undefined,
			...(patch.writer !== undefined
				? { writerOverride: patch.writer ?? undefined }
				: {}),
		})
	})
}
export const settingsHandlerModule: CapabilityHandlerModule<CrewHandlerContext> =
	{
		capability: 'roleSettings',
		register(registry, ctx) {
			registry.register('crew.roleSettings.get', (input) =>
				ctx.runWrapped(async () => {
					const project = input.workId
						? await ctx.openProjectForWork(input.workId)
						: undefined
					return roleView(
						project,
						input,
						(await ctx.deps.readCrewConfig?.()) ?? {},
					)
				}),
			)
			registry.register('crew.roleSettings.save', (input) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(input.workId)
					return project.locks.withLock(
						'settings:' + input.workId,
						async () => {
							const config = (await ctx.deps.readCrewConfig?.()) ?? {}
							const before = roleView(project, input, config)
							ensureRevision(input.revision, before.revision)
							applyRolePatch(project, input, input.patch)
							const view = roleView(project, input, config)
							ctx.publishWorkEvent(input.workId, {
								type: 'crew.settingsChanged',
								payload: {
									workId: input.workId,
									roles: [input.role],
									revision: view.revision,
									planRevision: view.planRevision,
									changedFields: Object.keys(input.patch),
								},
							})
							return view
						},
					)
				}),
			)
		},
	}
