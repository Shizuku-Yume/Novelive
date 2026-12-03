import type { AgentContext } from '../../agent/index.js'
import { buildTextModel, createTextStream } from '../../models/text'
import { usagePhase } from '../../usage'
import type { WriteOptions } from './types.js'

/** Assemble the kernel `AgentContext` for writer runs. */
export function writerAgentContext(options: WriteOptions): AgentContext {
	const connection = options.connection
	const model = buildTextModel(connection)
	const execution = options.execution
	const stream = createTextStream({
		fetch: options.fetch,
		...(execution ? { execution, retryOwner: 'transport' as const } : {}),
	})
	return {
		model,
		stream: (current, context, streamOptions) =>
			usagePhase('write', () =>
				stream(current, context, {
					...streamOptions,
					apiKey: connection.apiKey,
					signal: streamOptions?.signal ?? execution?.signal ?? options.signal,
					...(execution ? { execution } : {}),
				} as Parameters<typeof stream>[2]),
			),
		apiKey: connection.apiKey,
		...(options.db ? { db: options.db } : {}),
		...(options.signal ? { signal: options.signal } : {}),
		...(options.events ? { events: options.events } : {}),
		...(execution
			? {
					policy: {
						retryOwner: execution.retryOwner,
						maxRetries: execution.remainingRetries(),
						...(execution.remainingMs() !== undefined
							? { deadlineMs: execution.remainingMs() }
							: {}),
					},
				}
			: {}),
	}
}
