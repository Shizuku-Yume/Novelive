import type { AgentContext } from '../../agent/index.js'
import { buildTextModel, createTextStream } from '../../models/text'
import { usagePhase } from '../../usage'
import type { WriteChapterInput, WriteOptions } from './types.js'

/**
 * Assemble the kernel `AgentContext` for writer runs. The writer preset's
 * sampling fields are live configuration (spec §4.3: temperature/topP 传给
 * 模型, maxTokens 作为输出上限 — the token cap itself is applied through
 * `budget.outputTokens` at the spec level; the kernel clamps it against the
 * context window per request).
 */
export function writerAgentContext(
	input: WriteChapterInput,
	options: WriteOptions,
): AgentContext {
	const connection = options.connection
	const model = buildTextModel(connection)
	const stream = createTextStream({ fetch: options.fetch })
	const { temperature, topP } = input.preset
	return {
		model,
		stream: (current, context, streamOptions) =>
			usagePhase('write', () =>
				stream(current, context, {
					...streamOptions,
					apiKey: connection.apiKey,
					signal: options.signal,
					...(temperature !== undefined ? { temperature } : {}),
					...(topP !== undefined ? { samplingParams: { top_p: topP } } : {}),
				} as Parameters<typeof stream>[2]),
			),
		apiKey: connection.apiKey,
		...(options.db ? { db: options.db } : {}),
		...(options.signal ? { signal: options.signal } : {}),
		...(options.events ? { events: options.events } : {}),
	}
}
