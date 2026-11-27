/**
 * Test helper for the agent-kernel era: the kernel (preview, digest, style
 * review and every `runStructured`/`runAgent` consumer) talks to providers
 * through native tool calling. Requests carry a `tools` array with exactly one
 * finish tool and — for structured runs — a forced `tool_choice`; responses
 * must be `tool_calls` deltas, not text JSON.
 *
 * `kernelSse` builds an OpenAI-completions SSE response that calls `tool` with
 * `args` as its arguments. `kernelRequestText` flattens a request body into
 * one searchable string covering the system prompt and every user/tool message
 * content block, since kernel requests no longer place the prompt in
 * `messages[0].content` as a plain string.
 */
export function kernelSse(
	tool: string,
	args: unknown,
	usage = { prompt_tokens: 20, completion_tokens: 7, total_tokens: 27 },
) {
	const events = [
		{
			choices: [
				{
					index: 0,
					delta: {
						role: 'assistant',
						tool_calls: [
							{
								index: 0,
								id: 'call_fixture',
								type: 'function',
								function: { name: tool, arguments: JSON.stringify(args) },
							},
						],
					},
					finish_reason: null,
				},
			],
		},
		{
			choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
			usage,
		},
	]
	return new Response(
		`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`,
		{ headers: { 'content-type': 'text/event-stream' } },
	)
}

/** Plain-text SSE reply (legacy freeform callers: synthesis, writer drafts). */
export function textSse(content: unknown) {
	return new Response(
		`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: typeof content === 'string' ? content : JSON.stringify(content) }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 7, total_tokens: 27 } })}\n\ndata: [DONE]\n\n`,
		{ headers: { 'content-type': 'text/event-stream' } },
	)
}

type KernelRequestBody = {
	messages?: {
		role?: string
		content?: unknown
		tool_calls?: { function?: { name?: string } }[]
	}[]
	tools?: { function?: { name?: string } }[]
}

function flattenContent(content: unknown): string {
	if (typeof content === 'string') return content
	if (!Array.isArray(content)) return ''
	return content
		.map((part) => {
			if (typeof part === 'string') return part
			if (part && typeof part === 'object' && 'text' in part) {
				const text: unknown = part.text
				return typeof text === 'string' ? text : ''
			}
			return JSON.stringify(part)
		})
		.join('\n')
}

/**
 * Flatten a kernel-era request body into one string for prompt assertions:
 * system prompt, user content blocks and tool-call history all included.
 */
export function kernelRequestText(body: KernelRequestBody): string {
	return (body.messages ?? [])
		.map((message) => flattenContent(message.content))
		.join('\n')
}

/** Names of the finish tools declared on the request, if any. */
export function kernelFinishTools(body: KernelRequestBody): string[] {
	return (body.tools ?? [])
		.map((tool) => tool.function?.name)
		.filter((name): name is string => typeof name === 'string')
}

/** True when the request is a preview segment extraction run. */
export function isPreviewSegmentRequest(body: KernelRequestBody): boolean {
	return kernelFinishTools(body).includes('submit_preview')
}

/** True when the request is a volume digest compression run. */
export function isDigestRequest(body: KernelRequestBody): boolean {
	return kernelFinishTools(body).includes('submit_digest')
}
