import {
	defineCrewTool,
	sanitizeCardText,
	type UiCardField,
} from '../../../agent-runtime'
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
			'直接暂停、恢复当前作品制作流程，或调整队列优先级（立即生效，无需等待模型响应）。',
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

			if (params.action === 'resume') {
				signal?.throwIfAborted()
				const updated = ctx.project.store.updateWorkStatus(
					ctx.workId,
					'running',
				)
				await ctx.controlHooks?.onResume?.(ctx.workId, params.reason)
				return {
					content: [
						{
							type: 'text',
							text: `已恢复作品制作${params.reason ? `：${params.reason}` : '。'}`,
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
			const { action, work, priority, reason } = result.details
			const title =
				action === 'pause'
					? '已暂停制作'
					: action === 'resume'
						? '已恢复制作'
						: '已调整调度优先级'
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
				summary:
					action === 'set_priority' && priority !== undefined
						? `当前队列优先级已调整为 ${priority}。`
						: `作品状态已切换为「${WORK_STATUS_LABELS[work.status]}」。`,
				fields,
			}
		},
	})
}
