import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { DomainProject, SessionEntryRecord } from '../domain/project'
import { queuedInputId } from './session'
import { loadSessionMessages } from './session-store'

export function continuationExecutionIds(
	project: DomainProject,
	sessionId: string,
	executionId: string,
) {
	return new Set(
		project.database
			.prepare(`WITH RECURSIVE turns(id) AS (
			SELECT ? UNION SELECT e.resumes_execution_id FROM task_execution e
			JOIN turns t ON t.id=e.execution_id WHERE e.session_id=?
		) SELECT id FROM turns WHERE id IS NOT NULL`)
			.all(executionId, sessionId)
			.map((row) => String(row.id)),
	)
}

/** Storage order is the timeline, not Pi's conversation order. */
export function continuationEntries(
	entries: readonly SessionEntryRecord[],
	resumeIds?: ReadonlySet<string>,
) {
	// 0.3.2 只记录生效时机。仅恢复中断链内的旧插话，不重派历史会话。
	const legacy = (entry: SessionEntryRecord) =>
		entry.kind === 'message' &&
		entry.actor === 'user' &&
		(entry.effectiveAt === 'next_turn' || entry.effectiveAt === 'after_turn') &&
		entry.executionId &&
		resumeIds?.has(entry.executionId) &&
		!entry.content.queuedForModel
	const queued = new Map(
		entries
			.filter((entry) => entry.content.queuedForModel === true || legacy(entry))
			.map((entry) => [entry.entryId, entry]),
	)
	type StoredMessage = {
		role?: string
		stopReason?: string
		toolCallId?: string
		content?: { type: string; id?: string }[]
	}
	const messageOf = (entry: SessionEntryRecord) =>
		entry.content.message as StoredMessage | undefined
	const results = new Map<string, SessionEntryRecord[]>()
	for (const entry of entries) {
		const message = messageOf(entry)
		if (message?.role !== 'toolResult' || !message.toolCallId) continue
		const list = results.get(message.toolCallId) ?? []
		list.push(entry)
		results.set(message.toolCallId, list)
	}

	const ordered: SessionEntryRecord[] = []
	const paired = new Set<string>()
	const completedTurns = new Set<string>()
	for (const entry of entries) {
		if (
			entry.content.queuedForModel === true ||
			legacy(entry) ||
			paired.has(entry.entryId)
		)
			continue
		const message = messageOf(entry)
		if (message?.role === 'assistant') {
			if (message.stopReason === 'error' || message.stopReason === 'aborted')
				continue
			const ids = entry.content.modelInputIds
			if (Array.isArray(ids)) {
				for (const id of ids) {
					const input = queued.get(id)
					if (!input) continue
					ordered.push(input)
					queued.delete(id)
				}
			} else if (
				queued.size &&
				entry.executionId &&
				completedTurns.has(entry.executionId)
			) {
				for (const input of queued.values()) {
					if (
						!legacy(input) ||
						input.executionId !== entry.executionId ||
						input.seq >= entry.seq
					)
						continue
					ordered.push(input)
					queued.delete(input.entryId)
					break
				}
			}
			if (entry.executionId && message.stopReason === 'stop')
				completedTurns.add(entry.executionId)
			ordered.push(entry)
			for (const block of message.content ?? []) {
				if (block.type !== 'toolCall' || !block.id) continue
				const result = results
					.get(block.id)
					?.find(
						(e) =>
							e.seq > entry.seq &&
							e.executionId === entry.executionId &&
							!paired.has(e.entryId),
					)
				if (result) {
					ordered.push(result)
					paired.add(result.entryId)
				}
			}
		} else {
			ordered.push(entry)
		}
	}
	return { ordered, unconsumed: [...queued.values()] }
}

export async function loadContinuationTranscript(
	project: DomainProject,
	entries: readonly SessionEntryRecord[],
	resumeExecutionIds?: ReadonlySet<string>,
	latestExecutionId?: string,
) {
	const { ordered, unconsumed } = continuationEntries(
		entries,
		resumeExecutionIds,
	)
	const pending: {
		mode: SessionEntryRecord['effectiveAt']
		message: AgentMessage
	}[] = []
	for (const entry of unconsumed) {
		if (!entry.executionId || !resumeExecutionIds?.has(entry.executionId))
			continue
		const [message] = await loadSessionMessages(project, [entry])
		if (message?.role === 'user')
			pending.push({ mode: entry.effectiveAt, message })
	}
	const latest =
		latestExecutionId &&
		project.database
			.prepare(
				"SELECT json_extract(input_ref,'$.modelInputIds') AS ids FROM task_execution WHERE execution_id=?",
			)
			.get(latestExecutionId)?.ids
	const dispatched: string[] =
		typeof latest === 'string' ? JSON.parse(latest) : []
	const firstDispatched = dispatched.find((id) =>
		pending.some(({ message }) => queuedInputId(message) === id),
	)
	const index = pending.findIndex(
		({ message }) => queuedInputId(message) === firstDispatched,
	)
	// 中断以后制片主动通报的话不属于这一轮，留在末尾会让人以为已经答完、没有可继续的。
	const tail = ordered.findLastIndex(
		(e) => e.executionId && resumeExecutionIds?.has(e.executionId),
	)
	const history = ordered.filter(
		(e, i) => tail < 0 || i <= tail || e.executionId || e.actor !== 'assistant',
	)
	return {
		messages: await loadSessionMessages(project, history),
		pending,
		replayFirst: index < 0 ? undefined : pending[index].message,
	}
}
