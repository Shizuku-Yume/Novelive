import {
	defineCrewTool,
	sanitizeCardText,
	type UiCardField,
} from '../../../agent-runtime'
import { chapterDisplayLabel } from '../../../domain/assets'
import { listItems } from '../../../domain/items'
import { evaluateWorkflowPlan } from '../../../domain/settings'
import { WORK_STATUS_LABELS, workflowError } from './helpers'
import { type WorkflowControlArgs, workflowControlSchema } from './params'
import type {
	WorkflowControlDetails,
	WorkflowToolDeps,
	WorkflowToolsContext,
} from './types'

export function createWorkflowControlTool(
	ctx: WorkflowToolsContext,
	deps: WorkflowToolDeps,
) {
	return defineCrewTool<typeof workflowControlSchema, WorkflowControlDetails>({
		name: 'workflow_control',
		label: '工作流硬控制',
		description:
			'直接暂停、恢复当前作品制作流程，或调整队列优先级（立即生效）。创作者说先做到某章为止，用 stop_after 填那一章：它发布后停下等他看过再继续；不想停了用 cancel_stop_after。创作者在对话里对一张待确认卡表了态（“没问题”“就第二张”“重做，眼睛太大”），用 approve 或 return 替他点卡，不让他再去点一次；没表态的卡不能点。',
		parameters: workflowControlSchema,
		executionMode: 'sequential',
		replay: 'never',
		async execute(_toolCallId, params: WorkflowControlArgs, signal) {
			const blocked = deps.producerGuard<WorkflowControlDetails>({
				action: params.action,
			})
			if (blocked) {
				return blocked
			}

			const existing = ctx.project.store.getWork(ctx.workId)
			if (!existing) {
				return workflowError<WorkflowControlDetails>(
					'未找到当前作品记录，无法执行调度控制。',
					{ action: params.action },
				)
			}

			if (params.action === 'pause') {
				signal?.throwIfAborted()
				const updated = ctx.project.store.updateWorkStatus(ctx.workId, 'paused')
				await ctx.controlHooks?.onPause?.(ctx.workId, params.reason)
				return {
					content: [
						{
							type: 'text',
							text: `已暂停作品制作${params.reason ? `：${params.reason}` : '。'}`,
						},
					],
					details: {
						action: 'pause',
						work: updated,
						reason: params.reason,
					},
				}
			}

			if (params.action === 'approve' || params.action === 'return') {
				const { action, proposalId, pick, reason } = params
				const proposal = proposalId
					? ctx.project.store.getProposal(proposalId)
					: undefined
				if (proposal?.actionKind === 'rules.write')
					return workflowError<WorkflowControlDetails>(
						'规则建议只能由创作者在卡片上决定，无须暂停制作。',
						{ action },
					)
				const card = proposal?.summary.title
				if (
					!proposalId ||
					typeof card !== 'string' ||
					!ctx.controlHooks?.onAnswer
				)
					return workflowError<WorkflowControlDetails>(
						'没有找到这张卡。先用 crew_show_card 的 list 查当前待办和编号。',
						{ action },
					)
				signal?.throwIfAborted()
				const { status, summary, history } = await ctx.controlHooks.onAnswer(
					ctx.workId,
					{
						proposalId,
						action,
						pick,
						reason,
					},
				)
				const candidate = history?.candidateNumber
				return {
					content: [
						{
							type: 'text',
							text:
								action === 'approve'
									? `已替创作者确认「${card}」${candidate ? `，选用第 ${candidate} 张` : ''}，${summary}。`
									: `已按创作者的意见退回「${card}」。${summary}。`,
						},
					],
					details: {
						action,
						progress: { status, summary },
						work: ctx.project.store.getWork(ctx.workId),
						reason: history?.reason,
						card,
					},
				}
			}

			if (
				params.action === 'stop_after' ||
				params.action === 'cancel_stop_after'
			) {
				const { action, chapterId } = params
				const stop = action === 'stop_after'
				const chapter =
					chapterId && ctx.project.store.getChapter(ctx.workId, chapterId)
				if (!chapter)
					return workflowError<WorkflowControlDetails>(
						'没有找到这一章，请填 <current-state> 目录里的章节编号。',
						{ action },
					)
				if (stop && chapter.published)
					return workflowError<WorkflowControlDetails>(
						'这一章已经发布了，要停在后面的章就填那一章，要现在停就用 pause。',
						{ action },
					)
				const scope = {
					workId: ctx.workId,
					scopeKind: 'chapter' as const,
					scopeId: chapter.chapterId,
				}
				const { stepMap, planRevision } = evaluateWorkflowPlan(ctx.project, {
					workId: ctx.workId,
					volumeId: chapter.volumeId,
					chapterId: chapter.chapterId,
				})
				// 默认流程发布后不停，没有单列这一步。
				const {
					stepId,
					role,
					enabled,
					label = '章末复核',
				} = stepMap.chapter_publish ?? {
					stepId: 'chapter_publish',
					role: 'producer',
					enabled: true,
				}
				signal?.throwIfAborted()
				ctx.project.store.upsertWorkflowPlan({
					...scope,
					steps: [
						...(
							ctx.project.store.getWorkflowPlan(
								scope.workId,
								scope.scopeKind,
								scope.scopeId,
							)?.steps ?? []
						).filter((step) => step.stepId !== stepId),
						{
							stepId,
							role,
							enabled,
							gate: stop ? 'manual' : 'auto',
							options: { label, pauseAfter: stop },
						},
					],
					updatedBy: ctx.role,
				})
				ctx.onPreferenceChange?.(ctx.workId, planRevision, planRevision, [
					'workflow',
				])
				ctx.controlHooks?.onPlanChange?.(ctx.workId)
				const place = chapterDisplayLabel(
					ctx.project,
					ctx.workId,
					chapter.chapterId,
				)
				return {
					content: [
						{
							type: 'text',
							text: stop
								? `已设好：${place}发布后停下，等创作者看过再继续。制作现在照常进行。`
								: `已取消：${place}做完不再停下。`,
						},
					],
					details: { action, work: existing, card: place },
				}
			}

			if (params.action === 'resume') {
				signal?.throwIfAborted()
				ctx.project.store.updateWorkStatus(ctx.workId, 'running')
				await ctx.controlHooks?.onResume?.(ctx.workId, params.reason)
				const waiting = listItems(ctx.project, {
					workId: ctx.workId,
					status: 'open',
				}).items.filter(
					(i) =>
						i.proposalId &&
						i.decisionRef?.decisionKind !== 'rules.write' &&
						i.actions.includes('approve'),
				)
				return {
					content: [
						{
							type: 'text',
							text: waiting.length
								? `制作停在创作者的确认上。创作者这句话已经表态的，直接用 approve 或 return 点卡：\n${waiting.map((i) => `${deps.resolveDisplayText(i.reason)} proposalId=${i.proposalId}`).join('\n')}`
								: `已恢复作品制作${params.reason ? `：${params.reason}` : '。'}`,
						},
					],
					details: {
						action: 'resume',
						work: ctx.project.store.getWork(ctx.workId),
						progress: waiting.length
							? {
									status: 'waiting',
									summary: `等待创作者确认 ${waiting.length} 项`,
								}
							: undefined,
						reason: params.reason,
					},
				}
			}

			if (params.priority === undefined) {
				return workflowError<WorkflowControlDetails>(
					'调整调度优先级时必须提供 0 到 100 之间的 priority 数值。',
					{ action: 'set_priority' },
				)
			}

			signal?.throwIfAborted()
			const updated = ctx.project.store.upsertWork({
				workId: existing.workId,
				volumeId: existing.volumeId,
				title: existing.title,
				status: existing.status,
				revision: existing.revision,
				metadata: {
					...existing.metadata,
					priority: params.priority,
					...(params.reason ? { priorityReason: params.reason } : {}),
				},
			})
			await ctx.controlHooks?.onPriorityChange?.(
				ctx.workId,
				params.priority,
				params.reason,
			)

			return {
				content: [
					{
						type: 'text',
						text: `已将作品队列优先级调整为 ${params.priority}${params.reason ? `（${params.reason}）` : ''}。`,
					},
				],
				details: {
					action: 'set_priority',
					work: updated,
					priority: params.priority,
					reason: params.reason,
				},
			}
		},
		present(_args, result, context) {
			if (context.status === 'error' || result?.isError) {
				return {
					kind: 'tool_result',
					status: 'error',
					title: '调度控制失败',
					summary: deps.cardEcho(
						result?.content[0]?.type === 'text'
							? result.content[0].text
							: undefined,
						'执行制作队列控制时出现异常。',
					),
				}
			}
			if (!result?.details?.work) {
				return {
					kind: 'tool_result',
					status: 'running',
					title: '正在执行调度控制',
					summary: '正在更新作品制作状态…',
				}
			}
			const { action, work, priority, reason, card, progress } = result.details
			const state = progress?.summary ?? WORK_STATUS_LABELS[work.status]
			const title = {
				pause: '已暂停制作',
				resume: progress ? '等待创作者确认' : '已恢复制作',
				set_priority: '已调整调度优先级',
				approve: '已替你确认',
				return: '已替你退回',
				stop_after: '做完这章停下',
				cancel_stop_after: '做完这章不再停',
			}[action]
			const fields: UiCardField[] = [{ label: '当前状态', value: state }]
			if (priority !== undefined) {
				fields.push({ label: '优先级', value: String(priority) })
			}
			if (reason) {
				fields.push({
					label: '说明',
					value: deps.resolveDisplayText(sanitizeCardText(reason)),
				})
			}
			return {
				kind: 'tool_result',
				status:
					progress?.status === 'unknown' || (action === 'resume' && progress)
						? 'warning'
						: 'success',
				title,
				summary: card
					? deps.resolveDisplayText(sanitizeCardText(card))
					: action === 'set_priority' && priority !== undefined
						? `当前队列优先级已调整为 ${priority}。`
						: (progress?.summary ?? `作品状态已切换为「${state}」。`),
				fields,
			}
		},
	})
}
