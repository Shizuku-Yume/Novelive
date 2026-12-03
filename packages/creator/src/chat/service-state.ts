import type { AgentTool } from '@earendil-works/pi-agent-core'
import { AgentRunJournal, liveAgentRunIds } from '../agent/index.js'
import { ChatAttachments } from './attachments'
import { ChatModels } from './model'
import {
	type Active,
	type ChatOptions,
	mainPromptAsset,
	type Resolution,
	type Status,
} from './service-deps'
import {
	type ChatMessage,
	ChatStore,
	chatError,
	type Part,
	type Position,
	type Turn,
} from './store'

/**
 * Owner object for every piece of mutable state a chat service instance keeps:
 * in-flight runs, pending resolutions, background jobs and the shutdown flag.
 * Nothing module-level is ever mutated; one state per ChatService.
 */
export interface ChatServiceState {
	readonly options: ChatOptions
	readonly store: ChatStore
	readonly attachments: ChatAttachments
	readonly models: ChatModels
	readonly active: Map<string, Active>
	readonly resolving: Map<
		string,
		{ sessionId: string | null; task: Promise<Resolution> }
	>
	readonly jobs: Map<Promise<void>, AbortController>
	/** Live job watchers keyed by proposal id, for `chat.abortJob`. */
	readonly jobControllers: Map<string, AbortController>
	readonly readyJobs: Set<string>
	closing: boolean
	readonly reads: AgentTool[]
}

/** Launch one assistant turn; implemented in turn.ts, threaded as a parameter. */
export type LaunchTurn = (
	sessionId: string,
	message: ChatMessage,
	turn: Turn,
	historyHead: string | null,
	position: Position,
	user?: { parts: Part[]; at: number },
) => void

export function createChatServiceState(options: ChatOptions): ChatServiceState {
	const state: ChatServiceState = {
		options,
		store: new ChatStore(options.database, options.workId),
		attachments: new ChatAttachments(options.cacheDir),
		models: new ChatModels(options.replay),
		active: new Map(),
		resolving: new Map(),
		jobs: new Map(),
		jobControllers: new Map(),
		readyJobs: new Set(),
		closing: false,
		reads: options.readTools ?? [],
	}
	new AgentRunJournal(options.database).interruptRunning(
		options.workId,
		'chat',
		mainPromptAsset.ref.id,
		{ excludeRunIds: liveAgentRunIds() },
	)
	return state
}

export function busy(state: ChatServiceState, sessionId: string) {
	return (
		state.closing ||
		state.active.has(sessionId) ||
		[...state.resolving.values()].some((run) => run.sessionId === sessionId)
	)
}

export function requireIdle(state: ChatServiceState, sessionId: string) {
	if (busy(state, sessionId))
		throw chatError('stale_revision', '会话正在处理，请等待当前请求结束')
}

export function display(state: ChatServiceState, run: Active): ChatMessage {
	return {
		...run.message,
		parts: state.store.hydrate([...run.message.parts, ...run.preview], true),
	}
}

export function emit(
	state: ChatServiceState,
	sessionId: string,
	run: Active,
	status: Status,
	title?: string,
) {
	state.options.emit({
		type: 'chat.message',
		payload: {
			workId: state.options.workId,
			sessionId,
			headId: run.message.id,
			message: display(state, run),
			status,
			...(title ? { title } : {}),
			...(run.user ? { user: run.user } : {}),
		},
	})
}
