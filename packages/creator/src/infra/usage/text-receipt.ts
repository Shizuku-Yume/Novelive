import type { Usage } from '@earendil-works/pi-ai'
import { isResponsesTerminal, object, valid } from './spend-quote'

function reportsZeroTokens(usage: unknown) {
	if (!usage) return false
	const fields = object(usage)
	return (
		fields.total_tokens === 0 ||
		((fields.prompt_tokens ?? fields.input_tokens) === 0 &&
			(fields.completion_tokens ?? fields.output_tokens) === 0)
	)
}

// Pi normalizes missing usage to zeros. Only raw provider fields can prove zero.
export class TextReceipt {
	private zeroInput = false
	private reportedZero = false
	private failedUsage?: Record<string, unknown>

	observe(payload: unknown) {
		const frame = object(payload)
		if (frame.type === 'message_start') {
			this.zeroInput = object(object(frame.message).usage).input_tokens === 0
		} else if (frame.type === 'message_delta') {
			const usage = object(frame.usage)
			this.reportedZero ||=
				usage.output_tokens === 0 &&
				(usage.input_tokens === 0 ||
					(usage.input_tokens == null && this.zeroInput))
		} else if (isResponsesTerminal(frame.type)) {
			const usage = object(frame.response).usage
			this.reportedZero ||= reportsZeroTokens(usage)
			// Pi throws on response.failed before copying the provider's counters.
			if (frame.type === 'response.failed' && usage)
				this.failedUsage = object(usage)
		} else {
			this.reportedZero ||= reportsZeroTokens(
				frame.usage ??
					(Array.isArray(frame.choices) && frame.choices[0]?.usage),
			)
		}
	}

	reported(usage: Usage): Usage | undefined {
		if (this.failedUsage) {
			const { input_tokens: input, output_tokens: output } = this.failedUsage
			const details = object(this.failedUsage.input_tokens_details)
			const cacheRead = details.cached_tokens ?? 0
			const cacheWrite = details.cache_write_tokens ?? 0
			if (
				valid(input) &&
				valid(output) &&
				valid(cacheRead) &&
				valid(cacheWrite)
			)
				return {
					...usage,
					input: Math.max(0, input - cacheRead - cacheWrite),
					output,
					cacheRead,
					cacheWrite,
					totalTokens: input + output,
				}
		}
		if (
			this.reportedZero ||
			usage.totalTokens > 0 ||
			usage.input > 0 ||
			usage.output > 0 ||
			usage.cacheRead > 0 ||
			usage.cacheWrite > 0
		)
			return usage
	}
}

export function textCounters(usage: Usage) {
	return {
		inputTokens: usage.input,
		outputTokens: usage.output,
		cacheReadTokens: usage.cacheRead,
		cacheWriteTokens: usage.cacheWrite,
	}
}
