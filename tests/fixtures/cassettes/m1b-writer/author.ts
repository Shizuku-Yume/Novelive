import { rm } from 'node:fs/promises'
import { createReplayFetch } from '../../../../packages/creator/src/replay'
import { fixtureOptions, runRecording } from './fixture'

// Local synthetic SSE only; never contacts a provider.
//
// The writer + fidelity-review flow is driven by an in-process responder that
// inspects each request: the writing pass answers with a fixed NVS draft, the
// fidelity loop answers tool calls in a scripted sequence (read the source,
// read the bible, then submit a clean review). This replaces the former paid
// provider recording (`record.ts`) which could not be regenerated after the
// transport switched to kernel-era request shapes and the maintainer model
// whitelist tightened.

const draft =
	'scene Paper Boat\nsource p0001\n: At dusk, a paper boat drifted under the bridge.'

type ToolCall = { name: string; arguments: object }

function sse(parts: { content?: string; toolCalls?: ToolCall[] }) {
	const toolCalls = parts.toolCalls ?? []
	const delta: Record<string, unknown> = { role: 'assistant' }
	if (parts.content !== undefined) delta.content = parts.content
	if (toolCalls.length)
		delta.tool_calls = toolCalls.map((call, index) => ({
			index,
			id: `call_fixture_${index}`,
			type: 'function',
			function: { name: call.name, arguments: JSON.stringify(call.arguments) },
		}))
	const events = [
		{ choices: [{ index: 0, delta, finish_reason: null }] },
		{
			choices: [
				{
					index: 0,
					delta: {},
					finish_reason: toolCalls.length ? 'tool_calls' : 'stop',
				},
			],
			usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
		},
	]
	return new Response(
		`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`,
		{ headers: { 'content-type': 'text/event-stream' } },
	)
}

function flatten(content: unknown): string {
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

const fetch: typeof globalThis.fetch = async (input, init) => {
	const body = await new Request(input, init).json()
	const messages = (body.messages ?? []) as {
		role?: string
		content?: unknown
		tool_calls?: unknown
	}[]
	const text = messages.map((message) => flatten(message.content)).join('\n')
	const toolNames = ((body.tools ?? []) as { function?: { name?: string } }[])
		.map((tool) => tool.function?.name)
		.filter((name): name is string => typeof name === 'string')

	// Style review (kernel structured run): no style findings.
	if (toolNames.includes('submit_style_review'))
		return sse({
			toolCalls: [{ name: 'submit_style_review', arguments: { issues: [] } }],
		})

	// Fidelity review loop: script the tool sequence by examining which tool
	// results are already present in the transcript.
	if (toolNames.includes('submit_review')) {
		const prior = messages.filter((message) => message.role === 'tool').length
		if (prior === 0)
			return sse({
				content: 'I will check the source and the chapter preview.',
				toolCalls: [
					{
						name: 'read_source_range',
						arguments: { from: 'p0001', to: 'p0001' },
					},
					{ name: 'read_chapter_preview', arguments: {} },
				],
			})
		if (prior <= 2)
			return sse({
				toolCalls: [
					{ name: 'read_bible', arguments: {} },
					{ name: 'find_term', arguments: { term: 'paper boat' } },
				],
			})
		return sse({
			content:
				'Source and Bible context are minimal. No fidelity issues found.',
			toolCalls: [{ name: 'submit_review', arguments: { issues: [] } }],
		})
	}

	// Writing pass: the only remaining shape is a freeform NVS draft request.
	if (text.includes('NVS') || text.includes('source'))
		return sse({ content: draft })
	throw new Error(`Unexpected synthetic writer request: ${text.slice(0, 120)}`)
}

await rm('tests/fixtures/cassettes/m1b-writer/cassette.jsonl', { force: true })
const result = await runRecording(
	fixtureOptions(
		createReplayFetch({
			mode: 'record',
			directory: 'tests/fixtures/cassettes/m1b-writer',
			fetch,
			case: 'm1b-writer',
			tags: ['synthetic', 'not-a-provider-recording'],
		}),
		undefined,
		4096,
	),
)
console.log(
	`Authored ${result.scenes.length} scene(s), ${result.fidelity.length} fidelity issues.`,
)
