import type { Context } from '@earendil-works/pi-ai'
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript'
import {
	buildTextModel,
	createTextStream,
	parseModelJson,
	type TextConnection,
	TextModelError,
	textResultError,
} from '../../models/text'
import { createReplayFetch, type ReplayOptions } from '../../replay'
import { ContextLimitError, fitPrompt, promptFits } from './budget'

export type WritingTransport = {
	signal?: AbortSignal
	fetch?: typeof globalThis.fetch
	checkpoint?: ReplayOptions
}

export class TruncatedWritingError extends TextModelError {
	constructor(usage: TextModelError['usage']) {
		super('internal', 'Writing model output was truncated', usage)
	}
}

export function writingModel(
	connection: TextConnection,
	options: WritingTransport,
) {
	const model = buildTextModel(connection)
	let reply: { save?: () => Promise<void> } = {}
	const saveReply = async () => {
		const save = reply.save
		reply = {}
		await save?.()
	}
	const checkpoint = options.checkpoint
	const stream = createTextStream({
		fetch: checkpoint
			? createReplayFetch({
					...checkpoint,
					onCheckpointReply: (save) => {
						reply.save = save
					},
				})
			: options.fetch,
		...(checkpoint && { onReasoningRetry: saveReply }),
		// Reply-checkpoint callers opt into transparent resends of usage-free
		// successes, matching the art path: the spend ledger cannot settle
		// them, so they are re-sent inside the stream instead of consumed or
		// checkpointed. Without checkpoint machinery the reply is delivered
		// and output validation decides.
		...(checkpoint?.checkpointDirectory && { resendUnsettled: true }),
	})
	// The output budget feeds both the pre-flight batching heuristic and the
	// per-request cap. Batching must reserve room for the reply inside the
	// window, so the budget is bounded proportionally to the window, and the
	// reasoning retry can still raise the cap toward `outputLimit` when a
	// reply starves (spec §2.4 keeps the provider-facing clamp inside
	// `streamSimple`'s input-aware `clampMaxTokensToContext`). The budget is
	// the batching derivation, not operator intent: an explicitly configured
	// `maxOutputTokens` replaces it entirely rather than clamping it, so the
	// operator can size the reply budget above or below the derived quarter.
	const derivedTokens = Math.floor(model.contextWindow / 4)
	const outputTokens =
		connection.maxOutputTokens ?? Math.min(model.maxTokens, derivedTokens)
	const limits = {
		outputTokens,
		inputLimit: model.contextWindow - outputTokens - 256,
	}
	return {
		...limits,
		async request(
			context: Context,
			phase = 'Writing prompt',
			outputEstimate = 0,
		) {
			options.signal?.throwIfAborted()
			reply = {}
			const normalized = normalizeContext(context)
			const result = await stream(
				model,
				fitPrompt(limits, normalized, phase, outputEstimate),
				{
					apiKey: connection.apiKey,
					signal: options.signal,
					// The reasoning retry needs headroom beyond the first send:
					// doubling the initial cap keeps the raise from clamping back
					// to the cap that already starved the first attempt. The raise
					// never passes the operator's configured output cap: an explicit
					// `maxOutputTokens` is the ceiling and a request already at it
					// fails reasoning_limit instead of multiplying spend past the
					// configured bound. An unset cap imposes no ceiling — the
					// derived model ceiling is a default, not operator intent.
					outputLimit: connection.maxOutputTokens ?? Number.MAX_SAFE_INTEGER,
					maxTokens: outputTokens,
				},
			).result()
			options.signal?.throwIfAborted()
			if (result.stopReason === 'error' || result.stopReason === 'aborted') {
				throw textResultError(result, 'Writing model failed')
			}
			if (result.stopReason === 'length')
				throw new TruncatedWritingError(result.usage)
			await saveReply()
			return result
		},
	}
}

export const textOf = (
	result: Awaited<ReturnType<ReturnType<typeof writingModel>['request']>>,
) =>
	result.content
		.flatMap((part) => (part.type === 'text' ? [part.text] : []))
		.join('')

export const userMessage = (content: string) => ({
	role: 'user' as const,
	content,
	timestamp: 0,
})

function jsonRepairContext(prompt: string) {
	return {
		messages: [
			userMessage(
				`${prompt}\nThe previous reply was invalid. Return only corrected JSON matching the requested format.`,
			),
		],
	}
}

export function writingJsonPromptFits(
	model: ReturnType<typeof writingModel>,
	prompt: string,
) {
	return promptFits(model, jsonRepairContext(prompt))
}

export async function requestWritingJson<T>(
	model: ReturnType<typeof writingModel>,
	prompt: string,
	phase: string,
	validate: (value: unknown) => T | undefined,
	invalidShape: string,
): Promise<T> {
	const repair = jsonRepairContext(prompt)
	if (!promptFits(model, repair)) throw new ContextLimitError(phase)
	const request = async (
		context: Context,
	): Promise<{ issue: string } | { value: T }> => {
		const result = await model.request(context, phase)
		let value: unknown
		try {
			value = parseModelJson(textOf(result))
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw error
			return { issue: `${phase} returned invalid JSON` }
		}
		const checked = validate(value)
		return checked === undefined ? { issue: invalidShape } : { value: checked }
	}
	const first = await request({ messages: [userMessage(prompt)] })
	if ('value' in first) return first.value
	const second = await request(repair)
	if ('value' in second) return second.value
	throw new Error(second.issue)
}
