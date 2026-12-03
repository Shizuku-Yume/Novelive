import { randomUUID } from 'node:crypto'
import type { CommandInput } from '../contract'
import { emitJob } from './background'
import { type ChatServiceState, display, requireIdle } from './service-state'
import {
	type ChatMessage,
	type ChatStore,
	chatError,
	lineage,
	type Part,
	type Snapshot,
} from './store'
import { launchTurn } from './turn'

function headOf(rows: ReturnType<ChatStore['entries']>) {
	return rows.findLast((row) => row.kind === 'message')?.id ?? null
}

export function listSessions(state: ChatServiceState) {
	return { sessions: state.store.list() }
}

export function createSession(state: ChatServiceState, title = '新会话') {
	return getSession(state, state.store.create(title).sessionId)
}

export function getSession(
	state: ChatServiceState,
	sessionId: string,
	selection?: string,
): Snapshot {
	const session = state.store.session(sessionId)
	const rows = state.store.entries(sessionId)
	const headId = selection ?? headOf(rows)
	const parents = new Set(
		rows.filter((row) => row.kind === 'message').map((row) => row.parentId),
	)
	if (selection) lineage(rows, selection)
	const run = state.active.get(sessionId)
	return {
		session,
		headId,
		headIds: rows
			.filter((row) => row.kind === 'message' && !parents.has(row.id))
			.map((row) => row.id),
		entries: rows.map((row) =>
			row.id === run?.message.id
				? display(state, run)
				: state.store.project(row),
		),
		status: run?.message.id === headId ? 'streaming' : 'idle',
	}
}

export function renameSession(
	state: ChatServiceState,
	sessionId: string,
	title: string,
) {
	return state.store.rename(sessionId, title)
}

export async function deleteSession(
	state: ChatServiceState,
	sessionId: string,
) {
	state.store.session(sessionId)
	requireIdle(state, sessionId)
	const attachments = state.store.attachments(sessionId)
	// Deleting a session orphans its running workflow watchers: abort them so
	// a late outcome is never written into a deleted session, and mark the
	// rows stopped first so the projection reads honestly if the abort races.
	state.store.stopSessionJobs(sessionId)
	for (const [proposalId, controller] of state.jobControllers)
		if (state.store.sessionJob(proposalId, sessionId)) controller.abort()
	state.store.delete(sessionId)
	state.readyJobs.delete(sessionId)
	// The session rows are already gone; the attachment files are orphaned
	// cleanup. Each removal failure is surfaced through the error channel
	// instead of failing the deletion — the session itself no longer exists.
	await Promise.all(
		attachments.map((attachment) =>
			state.attachments.remove(attachment).catch((error: unknown) => {
				state.options.onError(error)
			}),
		),
	)
	return { deleted: true }
}

export async function attachToSession(
	state: ChatServiceState,
	input: CommandInput<'chat.attach'>,
	signal: AbortSignal,
) {
	state.store.session(input.sessionId)
	const attachment = await state.attachments.create(input)
	try {
		signal.throwIfAborted()
		state.store.session(input.sessionId)
		state.store.attach(input.sessionId, attachment)
		return attachment
	} catch (error) {
		// The store write failed, so the attachment file is orphaned; remove it
		// best-effort. The main error propagates through the rethrow below.
		try {
			await state.attachments.remove(attachment)
		} catch (cleanupError) {
			state.options.onError(cleanupError)
		}
		throw error
	}
}

export function sendMessage(
	state: ChatServiceState,
	input: CommandInput<'chat.send'>,
	signal: AbortSignal,
) {
	signal.throwIfAborted()
	const { sessionId, expectedHeadId, parentId, position, content } = input
	state.store.session(sessionId)
	requireIdle(state, sessionId)
	const rows = state.store.entries(sessionId)
	const path = lineage(rows, parentId)
	if (path.at(-1)?.data.role === 'user')
		throw chatError('invalid_config', '新消息须接在助手消息或会话起点之后')
	const attachments = new Map(
		state.store
			.attachments(sessionId)
			.map((attachment) => [attachment.id, attachment]),
	)
	const parts: Part[] = content.text
		? [{ type: 'text', text: content.text }]
		: []
	for (const id of content.attachmentIds) {
		const attachment = attachments.get(id)
		if (!attachment) throw chatError('not_found', '会话附件不存在')
		parts.push({ type: 'image', attachment })
	}
	const at = Date.now()
	const userId = randomUUID()
	const message: ChatMessage = {
		id: randomUUID(),
		parentId: userId,
		at: new Date(at).toISOString(),
		kind: 'message',
		role: 'assistant',
		parts: [],
	}
	state.store.start(
		sessionId,
		{
			id: userId,
			parentId,
			at,
			kind: 'message',
			data: { role: 'user', parts, position },
		},
		message,
		expectedHeadId,
	)
	launchTurn(state, sessionId, message, [], parentId, position, { parts, at })
	return { headId: message.id }
}

export function stopStreaming(
	state: ChatServiceState,
	sessionId: string,
	headId: string,
) {
	state.store.session(sessionId)
	const run = state.active.get(sessionId)
	if (!run || run.message.id !== headId || run.controller.signal.aborted)
		return { stopped: false }
	run.controller.abort()
	return { stopped: true }
}

export function listSessionJobs(state: ChatServiceState, sessionId: string) {
	state.store.session(sessionId)
	return { jobs: state.store.sessionJobs(sessionId) }
}

/**
 * Abort one workflow-job watcher: the outcome write is suppressed (the job
 * row is marked `stopped` first, which wins over any late outcome), so the
 * proposal card shows the honest stopped state. Production-side work the
 * proposal already queued is not cancelled here — the card links the creator
 * to the production stop for that.
 */
export function abortSessionJob(
	state: ChatServiceState,
	sessionId: string,
	proposalId: string,
) {
	state.store.session(sessionId)
	const job = state.store.sessionJob(proposalId, sessionId)
	if (job?.status !== 'pending') return { stopped: false }
	if (!state.store.abortJob(proposalId)) return { stopped: false }
	state.jobControllers.get(proposalId)?.abort()
	// 面板只靠 chat.job 事件或整会话重开更新任务卡：停止成功后立刻广播
	// stopped 投影，否则卡片在重开会话前一直渲染「进行中」（AG-2）。
	emitJob(state, sessionId, proposalId)
	return { stopped: true }
}

export async function closeService(state: ChatServiceState) {
	state.closing = true
	for (const run of state.active.values()) run.controller.abort()
	await Promise.allSettled([...state.resolving.values()].map((run) => run.task))
	for (const controller of state.jobs.values()) controller.abort()
	for (const controller of state.jobControllers.values()) controller.abort()
	await Promise.allSettled([
		...[...state.active.values()].map((run) => run.task),
		...state.jobs.keys(),
	])
}
