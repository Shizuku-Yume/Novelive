import { projectFiles } from '@novelive/format/model'
import type { RoleSummaryDto } from '../../contract'
import {
	CREW_ROLES,
	createDisplayTextResolver,
	type DomainProject,
	DomainProjectError,
} from '../../domain'
import {
	boardOverview,
	readingProgress,
	runningAction,
} from '../../domain/board'
import { expireStalePendingProposals } from '../../domain/items'
import { writePreferences } from '../../domain/settings'
import {
	ALL_MEMBER_MODEL_ROLES,
	CREW_TOOL_DISPLAY_OPTIONS,
	readWorkMemberOverrides,
	toCrewQueueSnapshotDto,
	toMemberModelBindingDto,
	toRoleRuleDto,
	toSessionSummaryDto,
} from './dto'
import type { CapabilityHandlerModule, CrewHandlerContext } from './types'
import { continueMovedPictures } from './workflow'
import { writerSettingsOf } from './writer'

function computeRoleSummaries(
	ctx: CrewHandlerContext,
	project: DomainProject,
	workId: string,
): RoleSummaryDto[] {
	const roles = ctx.getRoleRuntime(workId, project).readRoleSummaries(workId)
	const resolve = createDisplayTextResolver(
		project,
		workId,
		CREW_TOOL_DISPLAY_OPTIONS,
	)
	return CREW_ROLES.map((role) => {
		const { status, activeSessionId } = roles[role]
		const latest = activeSessionId
			? project.store.getSession(activeSessionId)
			: project.store.sessions.page({ workId, role, limit: 1 }).sessions[0]
		const action =
			status === 'running' &&
			activeSessionId &&
			runningAction(project, workId, activeSessionId)
		const reading =
			role === 'archivist' && status === 'running' && activeSessionId
				? readingProgress(project, workId, activeSessionId)
				: undefined
		return {
			...roles[role],
			...(action ? { detail: resolve(action) } : {}),
			...(reading ? { reading } : {}),
			activities: latest ? [toSessionSummaryDto(project, latest)] : [],
		}
	})
}

export const crewHandlerModule: CapabilityHandlerModule<CrewHandlerContext> = {
	capability: 'crew',
	register(registry, ctx) {
		registry.register('crew.overview', async (input) =>
			ctx.runWrapped(async () => {
				const project = await ctx.openProjectForWork(input.workId)
				const work = project.store.getWork(input.workId)
				if (!work) {
					throw new DomainProjectError('not_found', '找不到作品', input.workId)
				}
				const scheduler = ctx.ensureScheduler(input.workId, project)
				continueMovedPictures(ctx, project, input.workId)
				expireStalePendingProposals(project, input.workId)
				const roles = computeRoleSummaries(ctx, project, input.workId)
				const { seriesId } = await project.read(projectFiles.series)
				const runtime = ctx.getRoleRuntime(input.workId, project)
				return {
					workId: work.workId,
					volumeId: work.volumeId,
					title: work.title,
					status: work.status,
					revision: work.revision,
					roles,
					seriesId,
					...boardOverview(project, work.workId),
					activeSessionsCount: runtime.registry.listActive(input.workId).length,
					queue: toCrewQueueSnapshotDto(scheduler.getQueueSnapshot()),
					updatedAt: work.updatedAt,
				}
			}),
		)

		registry.register('crew.rules.list', async (input) =>
			ctx.runWrapped(async () => {
				const project = await ctx.openProjectForWork(input.workId)
				const rules = project.store
					.listRoleRules(input.workId, {
						...(input.role ? { role: input.role } : {}),
						...(input.chapterId ? { chapterId: input.chapterId } : {}),
						...(input.enabledOnly ? { enabledOnly: input.enabledOnly } : {}),
					})
					.map(toRoleRuleDto)
				return {
					rules,
					writerConfig: await writerSettingsOf(ctx.deps, project, input.workId),
				}
			}),
		)

		registry.register('crew.rules.add', async (input) =>
			ctx.runWrapped(async () => {
				const project = await ctx.openProjectForWork(input.workId)
				const rule = project.store.addRoleRule({
					workId: input.workId,
					role: input.role,
					...(input.scopeChapterId
						? { scopeChapterId: input.scopeChapterId }
						: {}),
					text: input.text,
					...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
				})
				return { rule: toRoleRuleDto(rule) }
			}),
		)

		registry.register('crew.rules.update', async (input) =>
			ctx.runWrapped(async () => {
				const project = await ctx.openProjectForWork(input.workId)
				const allRules = project.store.listRoleRules(input.workId)
				const existing = allRules.find((r) => r.ruleId === input.ruleId)
				if (!existing) {
					throw new DomainProjectError('not_found', '找不到规则', input.ruleId)
				}
				const rule = project.store.updateRoleRule(input.ruleId, input)
				return { rule: toRoleRuleDto(rule) }
			}),
		)

		registry.register('crew.rules.remove', async (input) =>
			ctx.runWrapped(async () => {
				const project = await ctx.openProjectForWork(input.workId)
				const removed =
					project.store
						.listRoleRules(input.workId)
						.some((r) => r.ruleId === input.ruleId) &&
					project.store.deleteRoleRule(input.ruleId)
				return { removed }
			}),
		)

		registry.register('crew.memberModel.list', async (input) =>
			ctx.runWrapped(async () => {
				const project = await ctx.openProjectForWork(input.workId)
				const work = project.store.getWork(input.workId)
				if (!work) {
					throw new DomainProjectError('not_found', '找不到作品', input.workId)
				}
				const workOverrides = readWorkMemberOverrides(work.metadata)
				const config = ctx.deps.readCrewConfig
					? await ctx.deps.readCrewConfig()
					: undefined
				const bindings = ALL_MEMBER_MODEL_ROLES.map((role) =>
					toMemberModelBindingDto(
						role,
						workOverrides,
						config?.production?.roleModels,
					),
				)
				return { bindings }
			}),
		)

		registry.register('crew.memberModel.set', async (input) =>
			ctx.runWrapped(async () => {
				const project = await ctx.openProjectForWork(input.workId)
				const work = project.store.getWork(input.workId)
				if (!work) {
					throw new DomainProjectError('not_found', '找不到作品', input.workId)
				}
				const currentOverrides = readWorkMemberOverrides(work.metadata)
				const nextOverrides: Record<string, unknown> = { ...currentOverrides }
				if (input.binding === null) {
					delete nextOverrides[input.role]
				} else {
					nextOverrides[input.role] = input.binding
				}
				writePreferences(project, input.workId, {
					memberModelOverrides: readWorkMemberOverrides({
						memberModelOverrides: nextOverrides,
					}),
				})
				const parsedOverrides = readWorkMemberOverrides({
					memberModelOverrides: nextOverrides,
				})
				const config = ctx.deps.readCrewConfig
					? await ctx.deps.readCrewConfig()
					: undefined
				const bindings = ALL_MEMBER_MODEL_ROLES.map((role) =>
					toMemberModelBindingDto(
						role,
						parsedOverrides,
						config?.production?.roleModels,
					),
				)
				const updatedBinding = bindings.find((b) => b.role === input.role)
				if (!updatedBinding) {
					throw new DomainProjectError('not_found', '找不到指定角色模型配置')
				}
				return { binding: updatedBinding, bindings }
			}),
		)
	},
}
