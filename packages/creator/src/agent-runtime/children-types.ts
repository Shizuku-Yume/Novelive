import type { AgentMessage } from '@earendil-works/pi-agent-core'

export interface ChildAssignment {
	task: string
	summary: string
}

export interface ChildConclusion {
	sessionId?: string
	linkedSessionId: string
	summary: string
	conclusion?: string
	error?: string
}

export interface ChildRole<T> {
	onStarted?: () => void
	material?: string
	complete: (saved?: readonly AgentMessage[]) => boolean
	systemPrompt: string
	tools: readonly T[]
	refreshRole: () => Promise<Pick<ChildRole<T>, 'systemPrompt' | 'tools'>>
}

export type RunChildren<T> = (
	parentSessionId: string,
	tasks: readonly ChildAssignment[],
	concurrency: number,
	prepare: (sessionId: string, index: number) => Promise<ChildRole<T>>,
	signal?: AbortSignal,
) => Promise<ChildConclusion[]>
