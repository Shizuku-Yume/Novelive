import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import type { DomainProject, SessionRecord } from '../domain/project'
import type { ChildRole, RunChildren } from './children-types'
import { createConcurrencyPool } from './core-runner'
import { type CrewTool, sanitizeUserFacingError } from './presentation'

// 父会话等待期间不占这个池的名额。作品内的并发批次共享队列，子助手不能再派发。
const pools = new WeakMap<
	DomainProject,
	ReturnType<typeof createConcurrencyPool>
>()

export function childRunner(
	project: DomainProject,
	parent: SessionRecord,
	parentSignal: AbortSignal,
	run: (
		input: ChildRole<CrewTool> & {
			sessionId: string
			prompt: { text: string; displaySummary: string }
			signal: AbortSignal
		},
	) => Promise<{ lastAssistantMessage?: AssistantMessage }>,
): RunChildren<CrewTool> {
	return async (parentSessionId, tasks, concurrency, prepare, toolSignal) => {
		if (parentSessionId !== parent.sessionId)
			throw new Error('委派与当前会话不符。')
		const signal = toolSignal
			? AbortSignal.any([parentSignal, toolSignal])
			: parentSignal
		signal.throwIfAborted()
		let pool = pools.get(project)
		if (pool) pool.setLimit(concurrency)
		else {
			pool = createConcurrencyPool(concurrency)
			pools.set(project, pool)
		}
		const pending = tasks.map(({ task, summary }, index) =>
			pool.run(
				AsyncLocalStorage.bind(async () => {
					const sessionId = `child:${randomUUID()}`
					const role = await prepare(sessionId, index)
					signal.throwIfAborted()
					const linkedSessionId = parent.sessionId
					project.store.createSession({
						sessionId,
						linkedSessionId,
						role: parent.role,
						workId: parent.workId,
						origin: parent.origin,
						anchorKind: 'rule_topic',
						anchorId: sessionId,
						title: summary,
					})
					const identity = { sessionId, linkedSessionId, summary }
					try {
						const result = await run({
							...role,
							sessionId,
							prompt: { text: task, displaySummary: summary },
							signal,
						})
						const conclusion = result.lastAssistantMessage?.content
							.filter((part) => part.type === 'text')
							.map((part) => part.text)
							.join('\n')
							.trim()
						if (!conclusion) return { ...identity, error: '子助手未返回结论。' }
						return { ...identity, conclusion }
					} catch (error) {
						signal.throwIfAborted()
						return {
							...identity,
							error: sanitizeUserFacingError(
								error,
								'子助手执行失败，请查看该会话。',
							),
						}
					}
				}),
				{ signal },
			),
		)
		// 关闭作品必须等待全部在途的 runSession 退出（包括取消及准备阶段出错）。
		const settled = await Promise.allSettled(pending)
		signal.throwIfAborted()
		return settled.map((item) => {
			if (item.status === 'rejected') throw item.reason
			return item.value
		})
	}
}
