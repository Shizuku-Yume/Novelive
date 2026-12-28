import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import type { DomainProject, SessionRecord } from '../domain/project'
import type { ChildConclusion, ChildRole, RunChildren } from './children-types'
import { createConcurrencyPool } from './core-runner'
import { type CrewTool, sanitizeUserFacingError } from './presentation'
import { loadSessionMessages } from './session-store'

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
		const turn = project.database
			.prepare(`SELECT task_id FROM task_execution
			WHERE session_id=? AND status='running' AND task_kind IS NULL ORDER BY rowid DESC LIMIT 1`)
			.get(parent.sessionId)
		const previous = turn?.task_id
			? project.database
					.prepare(`SELECT session_id, json_extract(progress_json,'$.delegateInput') input
				FROM session WHERE work_id=? AND linked_session_id=? AND role=? AND status='done'
				AND session_id GLOB 'child:*' AND json_extract(progress_json,'$.delegateTaskId')=? ORDER BY rowid`)
					.all(parent.workId, parent.sessionId, parent.role, turn.task_id)
			: []
		const claimed = new Set<string>()
		const revisions = project.store
			.listChapters(parent.workId)
			.map(({ chapterId, revision }) => [chapterId, revision])
		const workRevision = project.store.getWork(parent.workId)?.revision
		let pool = pools.get(project)
		if (pool) pool.setLimit(concurrency)
		else {
			pool = createConcurrencyPool(concurrency)
			pools.set(project, pool)
		}
		const pending = tasks.map(({ task, summary }, index) =>
			pool.run(
				AsyncLocalStorage.bind(async (): Promise<ChildConclusion> => {
					const sessionId = `child:${randomUUID()}`
					const linkedSessionId = parent.sessionId
					let role: ChildRole<CrewTool>
					try {
						role = await prepare(sessionId, index)
					} catch (error) {
						signal.throwIfAborted()
						return {
							linkedSessionId,
							summary,
							error: sanitizeUserFacingError(
								error,
								'子助手准备失败，未建立会话。',
							),
						}
					}
					signal.throwIfAborted()
					const text = role.material ? `${task}\n\n${role.material}` : task
					const key = createHash('sha256')
						.update(
							JSON.stringify([
								text,
								summary,
								workRevision,
								revisions,
								role.systemPrompt,
								role.tools.map((tool) => tool.name).sort(),
							]),
						)
						.digest('hex')
					const saved = previous.find(
						(child) =>
							child.input === key && !claimed.has(String(child.session_id)),
					)
					if (saved) {
						const savedId = String(saved.session_id)
						claimed.add(savedId)
						const messages = await loadSessionMessages(project, savedId)
						signal.throwIfAborted()
						const last = messages.at(-1)
						if (last?.role === 'assistant' && last.stopReason === 'stop') {
							const conclusion = childText(last)
							if (conclusion && role.complete(messages))
								return {
									sessionId: savedId,
									linkedSessionId,
									summary,
									conclusion,
								}
						}
					}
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
							prompt: { text, displaySummary: summary },
							signal,
						})
						const conclusion = childText(result.lastAssistantMessage)
						if (!conclusion) return { ...identity, error: '子助手未返回结论。' }
						if (turn?.task_id && role.complete())
							project.store.updateSessionStatus(sessionId, 'done', {
								progress: { delegateTaskId: turn.task_id, delegateInput: key },
							})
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

function childText(message?: AssistantMessage) {
	return message?.content
		.filter((part) => part.type === 'text')
		.map((part) => part.text)
		.join('\n')
		.trim()
}
