import {
	defineCrewTool,
	sanitizeCardText,
	type UiCardField,
} from '../../../agent-runtime'
import { listItems } from '../../../domain/items'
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
			'直接暂停、恢复当前作品制作流程，或调整队列优先级（立即生效）。创作者在对话里对一张待确认卡表了态（“没问题”“就第二张”“重做，眼睛太大”），用 approve 或 return 替他点卡，不让他再去点一次；没表态的卡不能点。',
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
				const card =
					proposalId && ctx.project.store.getProposal(proposalId)?.summary.title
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
				await ctx.controlHooks.onAnswer(ctx.workId, {
					proposalId,
					action,
					pick,
					reason,
				})
				return {
					content: [
						{
							type: 'text',
							text:
								action === 'approve'
									? `已替创作者确认「${card}」，制作接着往下走。`
									: `已按创作者的意见退回「${card}」重做。`,
						},
					],
					details: {
						action,
						work: ctx.project.store.getWork(ctx.workId),
						reason,
						card,
					},
				}
			}

			if (params.action === 'resume') {
				signal?.throwIfAborted()
				const updated = ctx.project.store.updateWorkStatus(
					ctx.workId,
					'running',
				)
				await ctx.controlHooks?.onResume?.(ctx.workId, params.reason)
				const waiting = listItems(ctx.project, {
					workId: ctx.workId,
					status: 'open',
				}).items.filter((i) => i.proposalId && i.actions.includes('approve'))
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
						work: updated,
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
			const { action, work, priority, reason, card } = result.details
			const title = {
				pause: '已暂停制作',
				resume: '已恢复制作',
				set_priority: '已调整调度优先级',
				approve: '已替你确认',
				return: '已替你退回',
			}[action]
			const fields: UiCardField[] = [
				{ label: '当前状态', value: WORK_STATUS_LABELS[work.status] },
			]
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
				status: 'success',
				title,
				summary: card
					? deps.resolveDisplayText(sanitizeCardText(card))
					: action === 'set_priority' && priority !== undefined
						? `当前队列优先级已调整为 ${priority}。`
						: `作品状态已切换为「${WORK_STATUS_LABELS[work.status]}」。`,
				fields,
			}
		},
	})
}
