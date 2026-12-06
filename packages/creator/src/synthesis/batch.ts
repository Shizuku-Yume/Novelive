import { AgentRunError, pool } from '../agent/index.js'
import { SpendBudgetError } from '../usage/spend'

/**
 * Per-unit outcome callback shared by every synthesis stage. The error
 * report carries the error mandatorily: the volume-level service-down
 * accounting throws the first recorded error when no unit succeeds, so an
 * error outcome without the error object would make that throw undefined —
 * the type keeps that state unrepresentable. Degraded outcomes (policy
 * blocks, escalations, missing capabilities) never carry one: they are not
 * transport failures and must not feed the abort accounting.
 */
export type UnitOutcomeReporter = {
	(outcome: 'ok' | 'degraded'): void
	(outcome: 'error', error: unknown): void
}

/**
 * Implementation shape every reporter body is written in: one function
 * taking the broad outcome union with an optional error. Assignable to
 * {@link UnitOutcomeReporter} (a caller either omits the error on
 * non-error outcomes or always passes it on error), and writable without
 * an `as` cast — bare arrow literals cannot implement the overloaded
 * reporter type because contextual typing binds them to a single overload.
 */
export type UnitOutcomeReporterImpl = (
	outcome: 'ok' | 'degraded' | 'error',
	error?: unknown,
) => void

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
