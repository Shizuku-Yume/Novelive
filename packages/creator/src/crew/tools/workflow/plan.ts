import { projectFiles } from '@novelive/format/model'
import {
	defineCrewTool,
	recordExecutedAction,
	sanitizeCardText,
	type UiCardField,
} from '../../../agent-runtime'
import { chapterDisplayLabel, volumeDisplayLabel } from '../../../domain/assets'
import type { WorkflowScopeKind, WorkflowStep } from '../../../domain/project'
import {
	effectiveWork,
	evaluateWorkflowPlan,
	normalizePlanInput,
	preferences,
	presetStepsByName,
	saveCheckedPlan,
	validateScope,
} from '../../../domain/settings'
import { roleDisplayName } from '../crew-sync'
import {
	ADAPTATION_LABELS,
	DENSITY_LABELS,
	SCOPE_KIND_LABELS,
	stepLabel,
	WORK_STATUS_LABELS,
	workflowError,
} from './helpers'
import {
	type ReadPlanArgs,
	readPlanSchema,
	type UpdatePlanArgs,
	updatePlanSchema,
} from './params'
import type {
	ReadPlanDetails,
	UpdatePlanDetails,
	WorkflowToolDeps,
	WorkflowToolsContext,
	WorkSettingsSummary,
} from './types'

export function createWorkflowReadPlanTool(
	ctx: WorkflowToolsContext,
	deps: WorkflowToolDeps,
) {
	return defineCrewTool<
		typeof readPlanSchema,
		ReadPlanDetails | { errorMessage: string; target: string }
	>({
		name: 'workflow_read_plan',
		label: '读取工作流与作品配置',
		description:
			'读取本作生效的工作流计划、作品参数和运行状态。首次不传参数即可获取本卷和可查章节编号。查某章时只传返回的 chapterId，不要猜编号或把作品编号当作卷编号。',
		parameters: readPlanSchema,
		executionMode: 'parallel',
		replay: 'safe',
		async execute(_toolCallId, params: ReadPlanArgs) {
			const { project, workId, volumeId } = ctx
			validateScope(project, workId, 'volume', volumeId)
			const chapters = project.store
				.listChapters(workId)
				.filter((ch) => ch.volumeId === volumeId)
			// 工具正文给模型精确标识，展示卡只使用卷章类型，不回显传入值。
			const targets = `本卷 volumeId=${volumeId}（可省略），可查章节 chapterId：${chapters.map((ch) => `${ch.chapterId}「${ch.title}」`).join('、') || '无'}。`
			const invalidTarget = (target: string, errorMessage: string) =>
				workflowError(`${errorMessage}\n${targets}`, { target, errorMessage })
			if (params.volumeId !== undefined && params.volumeId !== volumeId)
				return invalidTarget(
					'分卷',
					params.volumeId === workId
						? '填写的是作品编号，不是卷编号。请省略卷编号读取本卷计划。'
						: '目标卷不属于本作。请使用本卷编号或省略卷编号。',
				)
			if (
				params.chapterId !== undefined &&
				!chapters.some((ch) => ch.chapterId === params.chapterId)
			)
				return invalidTarget(
					'章节',
					params.chapterId === workId
						? '填写的是作品编号，不是章节编号。请从本卷目录选择章节。'
						: '目标章节不属于本作当前卷。请从本卷目录选择章节。',
				)
			// 只问一章时不再附上全书目录，长篇的目录有几千字。
			const asked = chapters.find((ch) => ch.chapterId === params.chapterId)
			const { steps, planRevision } = evaluateWorkflowPlan(ctx.project, {
				workId: ctx.workId,
				volumeId,
				chapterId: params.chapterId,
			})
			const workRecord = ctx.project.store.getWork(ctx.workId)
			const sourceDoc = await ctx.project.readOptional(
				projectFiles.work(volumeId, ctx.workId),
			)
			const workDoc = sourceDoc
				? effectiveWork(
						sourceDoc,
						preferences(ctx.project, ctx.workId),
						ctx.creationDefaults,
					)
				: undefined
			const settings: WorkSettingsSummary | null = workDoc
				? {
						adaptation: workDoc.settings.adaptation,
						requirements: workDoc.settings.requirements,
						density: workDoc.settings.stagingDensity,
						targetLanguage: workDoc.language,
						resolution: workDoc.settings.outputResolution,
						...(workDoc.settings.accent
							? { accentColor: workDoc.settings.accent }
							: {}),
						customMarks: workDoc.settings.customMarks,
					}
				: null

			const statusLabel = workRecord
				? WORK_STATUS_LABELS[workRecord.status]
				: '未登记状态'
			const stepLines =
				steps.length === 0
					? '尚未配置自定义工作流步骤（使用默认预设流程）。'
					: steps
							.map(
								(step, index) =>
									`${index + 1}. ${stepLabel(step)}（${roleDisplayName(step.role)}｜${step.enabled ? '启用' : '跳过'}｜${step.gate === 'manual' ? '需人工确认' : '自动推进'}${step.pauseAfter ? '｜做完后停下等创作者' : ''}）${step.stepId === 'first_chapter_visual' ? '：先定主视觉，再定第一章主要角色可复用的立绘' : ''}`,
							)
							.join('\n')

			return {
				content: [
					{
						type: 'text',
						text: `${asked ? `「${asked.title}」的流程` : targets}\n作品状态：${statusLabel}\n${stepLines}`,
					},
				],
				details: {
					steps,
					planRevision,
					workStatus: workRecord?.status ?? null,
					settings,
					volumeId,
					...(params.chapterId ? { chapterId: params.chapterId } : {}),
				},
			}
		},
		present(_args, result, context) {
			const details = result?.details
			if (details && 'errorMessage' in details) {
				return {
					kind: 'tool_result',
					status: 'error',
					title: '读取工作流计划失败',
					summary: details.errorMessage,
					fields: [{ label: '目标', value: details.target }],
				}
			}
			if (context.status === 'error' || result?.isError) {
				return {
					kind: 'tool_result',
					status: 'error',
					title: '读取工作流计划失败',
					summary: deps.cardEcho(
						result?.content[0]?.type === 'text'
							? result.content[0].text
							: undefined,
						'无法读取当前工作流计划。',
					),
				}
			}
			if (!details) {
				return {
					kind: 'tool_result',
					status: 'running',
					title: '正在读取工作流计划',
					summary: '正在合并作品、卷与章节级工作流配置…',
				}
			}
			const manualCount = details.steps.filter(
				(step) => step.enabled && step.gate === 'manual',
			).length
			const autoCount = details.steps.filter(
				(step) => step.enabled && step.gate === 'auto',
			).length
			const fields: UiCardField[] = [
				{
					label: '作品状态',
					value: details.workStatus
						? WORK_STATUS_LABELS[details.workStatus]
						: '未登记',
				},
				{
					label: '流程节点',
					value:
						details.steps.length === 0
							? '未写入自定义节点'
							: `共 ${details.steps.length} 步（人工确认 ${manualCount} 步 / 自动 ${autoCount} 步）`,
				},
			]
			if (details.settings) {
				fields.push(
					{
						label: '改编与调度',
						value: `${ADAPTATION_LABELS[details.settings.adaptation]} / ${DENSITY_LABELS[details.settings.density]}`,
					},
					{
						label: '语言与分辨率',
						value: `${sanitizeCardText(details.settings.targetLanguage)} · ${details.settings.resolution}`,
					},
				)
			}
			return {
				kind: 'tool_result',
				status: 'success',
				title: '制作流程与作品配置',
				summary:
					details.steps.length === 0
						? '已读取作品配置，当前暂无覆盖步骤。'
						: `已加载 ${details.steps.length} 个制作步骤（${manualCount} 个需创作者确认）。`,
				fields,
			}
		},
	})
}

export function createWorkflowUpdatePlanTool(
	ctx: WorkflowToolsContext,
	deps: WorkflowToolDeps,
) {
	return defineCrewTool<typeof updatePlanSchema, UpdatePlanDetails>({
		name: 'workflow_update_plan',
		label: '更新工作流计划',
		description:
			'按默认/全自动预设或自定义步骤列表，更新作品级、卷级或章节级的工作流调度门禁配置。',
		parameters: updatePlanSchema,
		executionMode: 'sequential',
		replay: 'never',
		async execute(_toolCallId, params: UpdatePlanArgs, signal) {
			const blocked = deps.producerGuard<UpdatePlanDetails>({
				proposalId: '',
				scopeLabel: '',
			})
			if (blocked) {
				return blocked
			}

			const scopeKind: WorkflowScopeKind = params.scopeKind ?? 'work'
			const scopeId =
				params.scopeId ?? (scopeKind === 'volume' ? ctx.volumeId : ctx.workId)
			const scopeLabel =
				scopeKind === 'volume'
					? volumeDisplayLabel(scopeId)
					: scopeKind === 'chapter'
						? chapterDisplayLabel(ctx.project, ctx.workId, scopeId)
						: (() => {
								const work = ctx.project.store.getWork(ctx.workId)
								return work ? `「${work.title}」` : '当前作品'
							})()

			if (!params.preset && (!params.steps || params.steps.length === 0)) {
				return workflowError<UpdatePlanDetails>(
					'请指定工作流预设（default / full_auto）或提供明确的 steps 步骤列表。',
					{ proposalId: '', scopeLabel },
				)
			}

			const steps: WorkflowStep[] = params.preset
				? presetStepsByName(params.preset, ctx.workflowPresets)
				: normalizePlanInput(
						(params.steps ?? []).map(({ id, label, ...fields }) => ({
							stepId: id,
							...fields,
						})),
					)
			for (const [index, item] of (params.steps ?? []).entries())
				if (!params.preset && item.label)
					steps[index].options = { ...steps[index].options, label: item.label }
			const previousPlan = ctx.project.store.getWorkflowPlan(
				ctx.workId,
				scopeKind,
				scopeId,
			)
			signal?.throwIfAborted()
			const saved = saveCheckedPlan(ctx.project, {
				planRevision: params.planRevision,
				workId: ctx.workId,
				scopeKind,
				scopeId,
				steps,
				updatedBy: ctx.role,
			})

			const updated = evaluateWorkflowPlan(ctx.project, {
				workId: ctx.workId,
				volumeId: ctx.volumeId,
				chapterId: scopeKind === 'chapter' ? scopeId : undefined,
			})
			ctx.onPreferenceChange?.(
				ctx.workId,
				updated.planRevision,
				updated.planRevision,
				['workflow'],
			)
			ctx.controlHooks?.onPlanChange?.(ctx.workId)
			const title = params.preset
				? `应用「${params.preset === 'full_auto' ? '全自动' : params.preset === 'default' ? '默认' : params.preset === 'refined' ? '精修' : params.preset}」工作流预设`
				: `更新${SCOPE_KIND_LABELS[scopeKind]}工作流步骤`
			const summary = `已在${scopeLabel}写入 ${saved.steps.length} 个工作流节点。`
			const { proposal } = recordExecutedAction(ctx.project, {
				workId: ctx.workId,
				sessionId: ctx.sessionId,
				actionKind: 'workflow.update_plan',
				targetKind: 'workflow',
				targetId: `${scopeKind}:${scopeId}`,
				targetRevision: 1,
				title,
				summary,
				change: {
					kind: 'text',
					before: describeSteps(previousPlan?.steps ?? []),
					after: describeSteps(saved.steps),
				},
			})

			return {
				content: [{ type: 'text', text: `${title}：${summary}` }],
				details: {
					plan: saved,
					proposalId: proposal.proposalId,
					preset: params.preset,
					scopeLabel,
				},
			}
		},
		present(_args, result, context) {
			if (context.status === 'error' || result?.isError) {
				return {
					kind: 'tool_result',
					status: 'error',
					title: '更新工作流计划失败',
					summary: deps.cardEcho(
						result?.content[0]?.type === 'text'
							? result.content[0].text
							: undefined,
						'保存工作流计划时出现异常。',
					),
				}
			}
			if (!result?.details?.plan) {
				return {
					kind: 'tool_result',
					status: 'running',
					title: '正在更新工作流计划',
					summary: '正在校验步骤结构并保存工作流计划…',
				}
			}
			const { plan, preset, scopeLabel } = result.details
			const manualSteps = plan.steps.filter((step) => step.gate === 'manual')
			return {
				kind: 'tool_result',
				status: 'success',
				title: '工作流计划已更新',
				summary: `已更新${sanitizeCardText(scopeLabel)}的工作流计划，共 ${plan.steps.length} 个步骤。`,
				fields: [
					{ label: '生效范围', value: sanitizeCardText(scopeLabel) },
					{
						label: '调度模式',
						value:
							preset === 'full_auto'
								? '全自动预设'
								: preset === 'default'
									? '默认预设（关键节点确认）'
									: '自定义步骤配置',
					},
					{
						label: '需人工确认',
						value:
							manualSteps.length === 0
								? '无（全部自动推进）'
								: manualSteps
										.map((step) =>
											deps.resolveDisplayText(
												sanitizeCardText(stepLabel(step)),
											),
										)
										.join('、'),
					},
				],
			}
		},
	})
}

function describeSteps(steps: WorkflowStep[]) {
	return steps
		.map(
			(step) =>
				stepLabel(step) +
				'（' +
				roleDisplayName(step.role) +
				'，' +
				(step.enabled ? '启用' : '跳过') +
				'，' +
				(step.gate === 'manual' ? '确认' : '自动') +
				'）',
		)
		.join('\n')
}
