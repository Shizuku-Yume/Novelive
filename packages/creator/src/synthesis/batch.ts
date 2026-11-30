import { AgentRunError, pool } from '../agent/index.js'
import { SpendBudgetError } from '../usage/spend'

export function isFatalRunError(error: unknown, signal?: AbortSignal): boolean {
	if (signal?.aborted) return true
	if (error instanceof AgentRunError && error.kind === 'cancelled') return true
	let current: unknown = error
	while (current instanceof Error) {
		if (current.name === 'AbortError' || current instanceof SpendBudgetError)
			return true
		current = current.cause
	}
	return false
}

export async function runSynthesisBatch<T>(
	items: readonly T[],
	concurrency: number | undefined,
	signal: AbortSignal | undefined,
	run: (item: T, index: number) => Promise<void>,
): Promise<void> {
	const lanes = pool(Math.max(1, Math.floor(concurrency ?? 6)))
	const queue = new AbortController()
	const outcomes = await Promise.allSettled(
		items.map((item, index) =>
			lanes.run(
				async () => {
					try {
						await run(item, index)
					} catch (error) {
						if (isFatalRunError(error, signal)) queue.abort(error)
						throw error
					}
				},
				{ signal: queue.signal },
			),
		),
	)
	queue.signal.throwIfAborted()
	for (const outcome of outcomes)
		if (outcome.status === 'rejected') throw outcome.reason
}
