import { isResponsesTerminal, object, totalUsage, valid } from './spend-quote'

export function observeUsage(
	response: Response,
	settle: (tokens: number) => void,
) {
	if (!response.body) return response
	let pending = ''
	let anthropicInput: number | undefined
	let anthropicOutput: number | undefined
	const decoder = new TextDecoder()
	function line(text: string) {
		if (!text.startsWith('data:')) return
		const data = text.slice(5).trim()
		if (data === '[DONE]') return
		// Usage observation is a side-channel: the bytes pass through to the
		// consumer untouched. A non-JSON data line (proxy-injected text,
		// keep-alive payloads) carries no usage sample, so the line is skipped.
		// Only JSON syntax errors narrow to a skip — anything else (programming
		// errors in the extraction below) propagates.
		let row: Record<string, unknown>
		try {
			row = object(JSON.parse(data))
		} catch (error) {
			if (error instanceof SyntaxError) return
			throw error
		}
		const usage = totalUsage(row.usage)
		if (usage !== undefined) settle(usage)
		if (isResponsesTerminal(row.type)) {
			const total = totalUsage(object(row.response).usage)
			if (total !== undefined) settle(total)
		}
		if (row.type === 'message_start') {
			const usage = object(object(row.message).usage)
			const parts = [
				usage.input_tokens,
				usage.cache_read_input_tokens ?? 0,
				usage.cache_creation_input_tokens ?? 0,
			]
			if (parts.every(valid))
				anthropicInput = parts.reduce((sum, part) => sum + part, 0)
		}
		if (row.type === 'message_delta') {
			const output = object(row.usage).output_tokens
			if (valid(output)) anthropicOutput = output
		}
		if (
			(row.type === 'message_stop' ||
				(row.type === 'message_delta' &&
					typeof object(row.delta).stop_reason === 'string')) &&
			anthropicInput !== undefined &&
			anthropicOutput !== undefined
		) {
			const total = anthropicInput + anthropicOutput
			if (valid(total) && total > 0) settle(total)
		}
	}
	const stream = response.body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				pending += decoder.decode(chunk, { stream: true })
				const lines = pending.split('\n')
				pending = lines.pop() ?? ''
				for (const text of lines) line(text)
				controller.enqueue(chunk)
			},
			flush() {
				line(pending + decoder.decode())
			},
		}),
	)
	return new Response(stream, {
		status: response.status,
		headers: response.headers,
	})
}
