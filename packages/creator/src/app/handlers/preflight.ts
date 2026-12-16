import { crewToolDisplayLabel } from '../../agent-runtime'
import { type PreflightScope, toolProblems } from '../../config'
import type { CommandInput } from '../../contract'
import type { PreflightIssue } from '../../contract/config-preflight'
import type { RoleModelBinding } from '../../contract/config-schema'
import {
	collectPendingInitialVisualTasks,
	currentCompletion,
	evaluateWorkflowPlan,
	getRoleDefinition,
} from '../../crew'
import { listAssetCandidates, primaryStyle } from '../../domain/assets'
import { initialOutfits } from '../../domain/gates'
import {
	type CrewRole,
	type DomainProject,
	DomainProjectError,
} from '../../domain/project'
import {
	contracts,
	preferences,
	rolePreference,
	stepKind,
} from '../../domain/settings'
import type { CrewHandlerContext } from './types'

type Input = CommandInput<'config.preflight'> & { workId: string }
type Options = { wholeWork?: boolean }

// 已有可用样张只需确认，不应因缺少生图连接而阻塞一次纯文字续作。
function needsInitialPaint(
	project: DomainProject,
	workId: string,
	inspect: boolean,
) {
	if (currentCompletion(project, workId, 'first_chapter_visual')) return false
	const style = primaryStyle(project, workId)
	if (!style) return true
	const pending = (assetId: string) =>
		listAssetCandidates(project, workId, assetId).filter(
			(c) =>
				c.state === 'pending' &&
				c.targetRevision ===
					project.store.getAsset(workId, assetId)?.revision &&
				(!inspect || c.inspectionSummary),
		)
	if (
		!(style.currentContent && style.status === 'drawn') &&
		!pending(style.assetId).length
	)
		return true
	if (initialOutfits(project, workId).missing.length > 0) return true
	return collectPendingInitialVisualTasks(project, workId, !inspect).some(
		(task) =>
			task.kind !== 'style' &&
			task.kind !== 'illustration' &&
			!pending(task.assetId).some(
				(c) => c.styleRef?.contentId === style.currentContent?.contentId,
			),
	)
}

async function productionScope(
	ctx: CrewHandlerContext,
	project: DomainProject,
	input: Input,
	{ wholeWork }: Options = {},
): Promise<PreflightScope> {
	const { workId, chapterId } = input
	const work = project.store.getWork(workId)
	if (!work) throw new DomainProjectError('not_found', '找不到作品', workId)
	const chapter = chapterId
		? project.store.getChapter(workId, chapterId)
		: undefined
	if (chapterId && !chapter)
		throw new DomainProjectError('invalid_document', '目标章节不属于本作。')
	const config = await ctx.deps.readCrewConfig?.()
	const prefs = preferences(project, workId)
	const base = evaluateWorkflowPlan(project, {
		workId,
		volumeId: work.volumeId,
	})
	const target = chapter
		? evaluateWorkflowPlan(project, {
				workId,
				volumeId: chapter.volumeId,
				chapterId,
			})
		: base
	if (input.planRevision && input.planRevision !== target.planRevision)
		throw { code: 'stale_revision', message: '流程已更新，请按最新版本预检。' }
	// 未单独改过的同卷章节只解析一次。只作参考的章节没有制作职责。
	const singleChapter = chapterId && !wholeWork
	const plans = singleChapter
		? [target]
		: project.database
				.prepare(
					`SELECT c.volume_id, p.scope_id FROM chapter c
		 LEFT JOIN workflow_plan p ON p.work_id=c.work_id AND p.scope_kind='chapter' AND p.scope_id=c.chapter_id
		 LEFT JOIN chapter_publication current ON current.publication_id=c.publication_id
		 AND current.chapter_revision=c.revision AND c.published=1
		 WHERE c.work_id=? AND c.participates_in_adaptation=1 AND current.publication_id IS NULL
		 GROUP BY c.volume_id,p.scope_id ORDER BY MIN(c.seq)`,
				)
				.all(workId)
				.map((row) =>
					row.scope_id === null && row.volume_id === work.volumeId
						? base
						: evaluateWorkflowPlan(project, {
								workId,
								volumeId: String(row.volume_id),
								chapterId:
									row.scope_id === null ? undefined : String(row.scope_id),
							}),
				)
	const unique = new Map<string, NonNullable<PreflightScope['steps']>[number]>()
	const initial =
		base.stepMap.first_chapter_visual.enabled &&
		needsInitialPaint(project, workId, base.stepMap.chapter_inspect.enabled)
	const selected = [
		base.stepMap.outline,
		...(initial
			? [base.stepMap.first_chapter_visual, base.stepMap.chapter_inspect]
			: []),
		...plans.flatMap((plan) =>
			plan.steps.filter(
				(s) =>
					s.options?.kind === 'custom_check' ||
					(s.stepId.startsWith('chapter_') && s.stepId !== 'chapter_publish'),
			),
		),
	]
	let requireImage = false
	for (const step of selected) {
		if (!step.enabled) continue
		const { role, stepId } = step
		const modelBinding = step.options?.modelBinding as
			| RoleModelBinding
			| undefined
		const key = JSON.stringify([stepId, role, modelBinding])
		if (unique.has(key)) continue
		const permissions = rolePreference(
			config?.production?.roleSettings?.[role],
			prefs.roleOverrides?.[role],
		).toolPermissions
		const { capabilities } = contracts[stepKind(step)]
		if (capabilities.includes('art_paint')) requireImage = true
		unique.set(key, {
			role,
			stepId,
			modelBinding,
			missingTools: capabilities.filter((c) => permissions?.[c] === false),
		})
	}
	return {
		work: prefs.memberModelOverrides,
		workFast: prefs.memberFastModelOverrides,
		planRevision: target.planRevision,
		steps: [...unique.values()],
		requireImage,
	}
}

export async function readPreflight(
	ctx: CrewHandlerContext,
	input: CommandInput<'config.preflight'>,
) {
	const check = ctx.deps.resolveModel?.preflight
	if (!check)
		throw { code: 'invalid_config', message: '请先在设置中配置模型连接。' }
	if (!input.workId) {
		if (input.planRevision || input.chapterId)
			throw { code: 'validation', message: '请指定需要预检的作品。' }
		return check()
	}
	const project = await ctx.openProjectForWork(input.workId)
	return check(
		await productionScope(ctx, project, { ...input, workId: input.workId }),
	)
}

function guidance(issue: PreflightIssue) {
	if (issue.role === 'image')
		return '请前往设置中的模型连接，配置可用的图片模型。'
	const role = getRoleDefinition(issue.role as CrewRole).title
	if (issue.code === 'tool_disabled') {
		const tool = crewToolDisplayLabel(issue.capability)
		return `请在「${role}」的职务设置中启用${tool ? `「${tool}」` : '此步骤必需的交付工具'}。`
	}
	const model =
		issue.capability === 'vision' ? '支持识图的模型' : '可用的模型连接'
	return `请在「${role}」的职务设置中配置${model}。`
}

export async function requireProductionReady(
	ctx: CrewHandlerContext,
	project: DomainProject,
	input: Input,
	options?: Options,
) {
	const scope = await productionScope(ctx, project, input, options)
	const check = ctx.deps.resolveModel?.preflight
	// 直接注入的模型不使用配置仓库，但同样必须遵守本作工具许可。
	const issue = check
		? (await check(scope)).problems?.[0]
		: toolProblems(scope)[0]
	if (issue)
		throw { code: 'invalid_config', message: guidance(issue), preflight: issue }
}
