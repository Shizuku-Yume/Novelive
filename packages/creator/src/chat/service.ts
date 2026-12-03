import type { CommandInput } from '../contract'
import { getProposal, resolveProposal } from './approvals'
import { restoreJobs } from './background'
import { resumePendingTurn } from './recovery'
import type { ChatOptions } from './service-deps'
import {
	type ChatServiceState,
	createChatServiceState,
	type LaunchTurn,
} from './service-state'
import {
	abortSessionJob,
	attachToSession,
	closeService,
	createSession,
	deleteSession,
	getSession,
	listSessionJobs,
	listSessions,
	renameSession,
	sendMessage,
	stopStreaming,
} from './session'
import { launchTurn } from './turn'

/**
 * Facade over the split chat-service modules: owns the single state object
 * and delegates every command to the module responsible for it.
 */
export class ChatService {
	private readonly state: ChatServiceState
	private readonly launch: LaunchTurn

	constructor(options: ChatOptions) {
		this.state = createChatServiceState(options)
		this.launch = (sessionId, message, turn, historyHead, position, user) =>
			launchTurn(
				this.state,
				sessionId,
				message,
				turn,
				historyHead,
				position,
				user,
			)
		this.state.store.interruptUnfinished()
		for (const { sessionId } of this.state.store.list())
			resumePendingTurn(this.state, this.launch, sessionId)
		restoreJobs(this.state, this.launch)
	}

	list() {
		return listSessions(this.state)
	}

	create(title = '新会话') {
		return createSession(this.state, title)
	}

	get(sessionId: string, selection?: string) {
		return getSession(this.state, sessionId, selection)
	}

	rename(sessionId: string, title: string) {
		return renameSession(this.state, sessionId, title)
	}

	delete(sessionId: string) {
		return deleteSession(this.state, sessionId)
	}

	attach(input: CommandInput<'chat.attach'>, signal: AbortSignal) {
		return attachToSession(this.state, input, signal)
	}

	send(input: CommandInput<'chat.send'>, signal: AbortSignal) {
		return sendMessage(this.state, input, signal)
	}

	stop(sessionId: string, headId: string) {
		return stopStreaming(this.state, sessionId, headId)
	}

	jobs(sessionId: string) {
		return listSessionJobs(this.state, sessionId)
	}

	abortJob(sessionId: string, proposalId: string) {
		return abortSessionJob(this.state, sessionId, proposalId)
	}

	close() {
		return closeService(this.state)
	}

	proposal(proposalId: string) {
		return getProposal(this.state, proposalId)
	}

	resolve(input: CommandInput<'proposal.resolve'>, signal: AbortSignal) {
		return resolveProposal(this.state, this.launch, input, signal)
	}
}
