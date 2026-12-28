import type {
	Agent,
	AgentMessage,
	ThinkingLevel,
} from '@earendil-works/pi-agent-core'
import type { AssistantMessage, Usage } from '@earendil-works/pi-ai'
import type { CrewRole, SessionRecord } from '../domain/project'
import { assertParentSession } from '../domain/sessions'
import type { BoundTextModel } from '../models'

export interface ModelSwapTarget {
	model: BoundTextModel
	apiKey?: string
	thinkingLevel?: ThinkingLevel
}

export interface RunRoleSessionResult {
	session: SessionRecord
	messages: AgentMessage[]
	lastAssistantMessage?: AssistantMessage
	usage: Usage
	reused: boolean
	stallNudges: number
}

export interface LiveSessionEntry {
	sessionId: string
	executionId: string
	taskId: string
	workId: string
	role: CrewRole
	agent: Agent
	abortController: AbortController
	pendingModelSwap?: ModelSwapTarget
	/** Abort only unsent artwork. In-flight requests keep their original signal. */
	imageTurn?: AbortController
	latestSteer?: AgentMessage
	/** 放弃正在等的这次模型请求，马上重发。 */
	resend?: () => void
	runPromise?: Promise<RunRoleSessionResult>
}

export class LiveSessionRegistry {
	private readonly entries = new Map<string, LiveSessionEntry>()
	private readonly generations = new Map<string, number>()

	nextGeneration(sessionId: string): number {
		const generation = (this.generations.get(sessionId) ?? 0) + 1
		this.generations.set(sessionId, generation)
		return generation
	}

	isCurrent(sessionId: string, generation: number): boolean {
		return this.generations.get(sessionId) === generation
	}

	register(sessionId: string, entry: LiveSessionEntry): void {
		this.entries.set(sessionId, entry)
	}

	unregister(sessionId: string, agent?: Agent): void {
		const entry = this.entries.get(sessionId)
		if (entry && (agent === undefined || entry.agent === agent)) {
			this.entries.delete(sessionId)
		}
	}

	get(sessionId: string): LiveSessionEntry | undefined {
		return this.entries.get(sessionId)
	}

	isRunning(sessionId: string): boolean {
		return this.entries.has(sessionId)
	}

	listActive(workId?: string): LiveSessionEntry[] {
		const list = Array.from(this.entries.values())
		return workId === undefined
			? list
			: list.filter((entry) => entry.workId === workId)
	}

	queueModelSwap(sessionId: string, target: ModelSwapTarget): void {
		const entry = this.entries.get(sessionId)
		if (entry) {
			entry.pendingModelSwap = target
		}
	}

	consumeModelSwap(sessionId: string): ModelSwapTarget | undefined {
		const entry = this.entries.get(sessionId)
		if (!entry?.pendingModelSwap) return undefined
		const swap = entry.pendingModelSwap
		entry.pendingModelSwap = undefined
		return swap
	}

	steer(sessionId: string, message: AgentMessage): boolean {
		const entry = this.entries.get(sessionId)
		if (!entry) return false
		assertParentSession(sessionId)
		entry.latestSteer = message
		entry.imageTurn?.abort()
		entry.agent.steer(message)
		return true
	}

	followUp(sessionId: string, message: AgentMessage): boolean {
		const entry = this.entries.get(sessionId)
		if (!entry) return false
		assertParentSession(sessionId)
		entry.agent.followUp(message)
		return true
	}

	resend(sessionId: string): boolean {
		const resend = this.entries.get(sessionId)?.resend
		resend?.()
		return !!resend
	}

	abort(sessionId: string): boolean {
		const entry = this.entries.get(sessionId)
		if (!entry) return false
		entry.abortController.abort()
		entry.agent.abort()
		return true
	}

	abortWork(workId: string): string[] {
		const abortedIds: string[] = []
		for (const entry of this.entries.values()) {
			if (entry.workId !== workId) continue
			entry.abortController.abort()
			entry.agent.abort()
			abortedIds.push(entry.sessionId)
		}
		return abortedIds
	}
}
