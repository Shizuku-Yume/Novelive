import type { AgentEvent } from '@earendil-works/pi-agent-core'
import { contentText } from '@earendil-works/pi-ai'
import type { AgentRunRecorder } from '../agent/index.js'
import type { Active } from './service-deps'
import { type ChatServiceState, emit } from './service-state'
import { assistantParts } from './transcript'

/**
 * Project streaming agent-kernel events onto the transcript: message parts,
 * tool results, recorder entries, store saves and streaming emits. Owns the
 * request counter in its closure — same capture semantics as the original
 * event callback.
 */
export function createRunEventProjector(
	state: ChatServiceState,
	sessionId: string,
	run: Active,
	recorder: AgentRunRecorder | undefined,
) {
	let requestTurns = 0
	return (event: AgentEvent) => {
		if (event.type === 'message_update' && event.message.role === 'assistant') {
			run.preview = assistantParts(event.message)
			emit(state, sessionId, run, 'streaming')
		} else if (event.type === 'tool_execution_start') {
			recorder?.recordToolCall(event.toolName, event.args, event.toolCallId)
		} else if (event.type === 'tool_execution_end') {
			recorder?.recordToolResult(
				event.toolName,
				event.isError,
				event.durationMs,
				event.toolCallId,
				typeof event.result?.details?.evidenceId === 'string'
					? event.result.details.evidenceId
					: undefined,
			)
		} else if (
			event.type === 'message_end' &&
			event.message.role === 'assistant'
		) {
			recorder?.recordRequest(event.message, ++requestTurns)
			const interrupted =
				event.message.stopReason === 'aborted' ||
				event.message.stopReason === 'error'
			const parts =
				interrupted && !event.message.content.length
					? run.preview
					: assistantParts(event.message)
			run.message.parts.push(...parts)
			if (interrupted) {
				const content = parts.flatMap((part) =>
					part.type === 'text' && part.text.trim() ? [part] : [],
				)
				if (content.length) run.turn.push({ ...event.message, content })
			}
			run.preview = []
		} else if (
			event.type === 'turn_end' &&
			event.message.role === 'assistant'
		) {
			if (
				event.message.stopReason !== 'error' &&
				event.message.stopReason !== 'aborted'
			)
				run.turn.push(event.message, ...event.toolResults)
			for (const result of event.toolResults) {
				const part = run.message.parts.findLast(
					(part) => part.type === 'tool' && part.id === result.toolCallId,
				)
				if (part?.type === 'tool') part.result = contentText(result.content)
			}
			state.store.save(sessionId, run.message, run.turn)
			emit(state, sessionId, run, 'streaming')
		}
	}
}
