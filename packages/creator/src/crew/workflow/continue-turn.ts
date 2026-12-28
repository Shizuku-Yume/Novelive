import { isDeepStrictEqual } from 'node:util'
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import {
	continuationExecutionIds,
	loadContinuationTranscript,
	loadSessionMessages,
	queuedInputId,
	recoverInterruptedSession,
} from '../../agent-runtime'
import { currentProductionExecutionId } from '../../domain/execution'
import { lastDirectRevision } from './plan/dispatch'
import type { StepRunRoleTurnInput } from './steps/types'

function userText(message?: AgentMessage) {
	if (message?.role !== 'user') return
	return typeof message.content === 'string'
		? message.content
		: message.content
				.filter((part) => part.type === 'text')
				.map((part) => part.text)
				.join('')
}

/** Follow actual production ancestry, including old role turns created without a resume link. */
export async function continuationFor(
	input: StepRunRoleTurnInput,
	recoveryKey: string,
) {
	const { project, workId, session, chapterId, prompt } = input
	const productionId = currentProductionExecutionId(project, workId)
	if (
		!productionId ||
		session.role === 'painter' ||
		session.role === 'art_supervisor'
	)
		return
	const revision = chapterId
		? project.store.getChapter(workId, chapterId)?.revision
		: undefined
	const candidates = project.database
		.prepare(`WITH RECURSIVE lineage(id) AS (
			SELECT resumes_execution_id FROM task_execution WHERE execution_id=? AND work_id=?
			UNION ALL SELECT e.resumes_execution_id FROM task_execution e JOIN lineage l ON e.execution_id=l.id
			WHERE e.work_id=?
		)
		SELECT e.execution_id id,e.status,e.input_ref ref,
			EXISTS (SELECT 1 FROM model_request r WHERE r.execution_id=e.execution_id
				AND r.target_id=e.session_id AND r.retry_approved_at IS NOT NULL) approved
		FROM task_execution e JOIN lineage l ON l.id=json_extract(e.input_ref,'$.productionExecutionId')
		WHERE e.work_id=? AND e.session_id=? AND e.task_kind IS NULL AND (e.status='interrupted' OR (e.status='superseded' AND json_extract(e.input_ref,'$.workflowRecoveryKey') IS NULL))
		AND json_extract(e.input_ref,'$.chapterId') IS ?
		AND (json_extract(e.input_ref,'$.inputChapterRevision') IS ? OR json_extract(e.input_ref,'$.workflowRecoveryKey') = ?
			OR (e.task_id=? AND json_extract(e.input_ref,'$.workflowRecoveryKey') = ?))
		AND NOT EXISTS (SELECT 1 FROM model_request r WHERE r.execution_id=e.execution_id
			AND r.state IN ('unknown','accepted','requested') AND r.retry_approved_at IS NULL)
		ORDER BY e.rowid DESC`)
		.all(
			productionId,
			workId,
			workId,
			workId,
			session.sessionId,
			chapterId ?? null,
			revision ?? null,
			session.role === 'director' ? recoveryKey : null,
			input.writing && session.progress?.writingRevision === revision
				? (input.taskId ?? null)
				: null,
			recoveryKey,
		)
	if (!candidates.length) return
	// 逐场保存的中断回执先归入原执行，才能用最后一次写回的版本校验接续。
	if (session.role === 'director')
		await recoverInterruptedSession(project, session.sessionId)
	const text = typeof prompt === 'string' ? prompt : prompt.text
	const sessionEntries = project.store.listSessionEntries(session.sessionId)
	const inputOf = (raw: unknown) => {
		const {
			productionExecutionId: _production,
			workflowRecoveryKey,
			modelInputIds: _modelInputs,
			...refs
		} = JSON.parse(String(raw))
		return { key: workflowRecoveryKey, refs }
	}
	const matches: {
		executionId: string
		scope: Set<string>
		initialSeq: number
		replaced: boolean
	}[] = []
	let identity: ReturnType<typeof inputOf> | undefined
	for (const row of candidates) {
		if (matches.some(({ scope }) => scope.has(String(row.id)))) continue
		// A detached historical turn is evidence only after an explicit retry of that turn.
		if (!matches.length && row.status !== 'interrupted') continue
		if (matches.length && !row.approved) continue
		const candidate = inputOf(row.ref)
		if (candidate.key && candidate.key !== recoveryKey) break
		if (identity && !isDeepStrictEqual(candidate.refs, identity.refs)) continue
		const scope = continuationExecutionIds(
			project,
			session.sessionId,
			String(row.id),
		)
		const history = sessionEntries.filter(
			(e) => e.executionId && scope.has(e.executionId),
		)
		const initial = history.find(
			(entry) => entry.kind === 'message' && entry.actor === 'user',
		)
		if (!initial) continue
		// 导演自己的交付会改变剧本、素材清单和章节版本。只接受匹配任务最后一次写回的版本。
		if (
			session.role === 'director' &&
			candidate.key === recoveryKey &&
			chapterId
		) {
			const written = lastDirectRevision(
				history.map((entry) => entry.content.message),
				chapterId,
			)
			if ((written ?? candidate.refs.inputChapterRevision) !== revision) return
		} else {
			const [first] = await loadSessionMessages(project, [initial])
			if (userText(first) !== text) {
				if (!matches.length) return
				continue
			}
		}
		identity ??= candidate
		matches.push({
			executionId: String(row.id),
			scope,
			initialSeq: initial.seq,
			replaced: row.status === 'superseded',
		})
	}
	if (!matches.length) return
	const oldestSeq = Math.min(...matches.map((turn) => turn.initialSeq))
	const duplicates = new Set(
		matches
			.filter((turn) => turn.initialSeq !== oldestSeq)
			.map((turn) => turn.initialSeq),
	)
	if (session.role !== 'director')
		await recoverInterruptedSession(project, session.sessionId)
	const scope = new Set(matches.flatMap((turn) => [...turn.scope]))
	const entries = project.store
		.listSessionEntries(session.sessionId)
		.filter(
			(entry) =>
				entry.executionId &&
				scope.has(entry.executionId) &&
				!duplicates.has(entry.seq),
		)
	const { messages, pending, replayFirst } = await loadContinuationTranscript(
		project,
		entries,
		scope,
		matches[0].executionId,
	)

	return {
		executionId: matches[0].executionId,
		pending,
		replayFirst,
		replaced: matches
			.slice(1)
			.filter((turn) => !turn.replaced)
			.map((turn) => turn.executionId),
		messages: [
			...(input.initialMessages ?? []).filter(
				(message) =>
					!messages.some(
						(prior) =>
							queuedInputId(message) !== undefined &&
							queuedInputId(prior) === queuedInputId(message),
					),
			),
			...messages,
		],
	}
}
