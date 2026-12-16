import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'

const workflows = new AsyncLocalStorage<string>()

export function withAgentWorkflow<T>(action: () => T, workflowId?: string): T {
	return workflows.run(
		workflowId ?? workflows.getStore() ?? randomUUID(),
		action,
	)
}

export function agentWorkflowId(): string | undefined {
	return workflows.getStore()
}

export type ModelAttemptTrace = {
	attempt: number
	status: string
	retryReason: 'transport' | 'stream' | 'reasoning' | null
	httpStatus: number | null
	durationMs: number
	firstTokenMs: number | null
	streamed: boolean
}

export const modelAttemptTrace = new AsyncLocalStorage<
	(attempt: ModelAttemptTrace) => void
>()
