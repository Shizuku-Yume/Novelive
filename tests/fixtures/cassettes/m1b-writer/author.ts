import { rm } from 'node:fs/promises'
import { createReplayFetch } from '../../../../packages/creator/src/replay'
import {
	fixtureOptions,
	runRecording,
	sceneOneNvs,
	sceneTwoNvs,
} from './fixture'

// Local synthetic SSE only; never contacts a provider.
//
// The writer + review flow is driven by an in-process responder that inspects
// each kernel-era request: the finish tools declared on the request identify
// the stage (submit_plan → submit_scene → submit_review/submit_style_review).
// Each scene writer first checks its draft with check_nvs and then submits it
// through submit_scene; the review lanes investigate one hop and submit clean
// verdicts, so the flow ends without revision rounds. This replaces the
// freeform writing pass whose request shapes the kernel migration
// invalidated.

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

function call(tool: string, args: object) {
	return sse({ toolCalls: [{ name: tool, arguments: args }] })
}

/** Finish tools declared on the request — the kernel names the stage. */
function finishTools(body: {
	tools?: { function?: { name?: string } }[]
}): string[] {
	return (body.tools ?? [])
		.map((tool) => tool.function?.name)
		.filter((name): name is string => typeof name === 'string')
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
			return ''
		})
		.join('\n')
}

const fetch: typeof globalThis.fetch = async (input, init) => {
	const body = await new Request(input, init).json()
	const tools = finishTools(body)
	const messages = (body.messages ?? []) as {
		role?: string
		content?: unknown
	}[]
	const toolResults = messages.filter(
		(message) => message.role === 'tool',
	).length
	const text = messages.map((message) => flatten(message.content)).join('\n')

	// chapter.plan: two scenes covering the three paragraphs exactly once.
	if (tools.includes('submit_plan'))
		return call('submit_plan', {
			scenes: [
				{
					title: 'Paper Boat',
					from: 'p0001',
					to: 'p0002',
					cast: [],
					beats: [
						'the paper boat drifts under the bridge',
						'the river carries it past the pier',
					],
					targetLines: 2,
				},
				{
					title: 'Lamplight',
					from: 'p0003',
					to: 'p0003',
					cast: [],
					beats: ['the boat turns toward the open sea'],
					targetLines: 1,
				},
			],
		})

	// scene.write: the assignment range in the user text selects the scene.
	// First turn probes the compile through check_nvs; with a tool result in
	// the transcript the writer submits the finished scene.
	if (tools.includes('submit_scene')) {
		const nvs = text.includes('p0003-p0003') ? sceneTwoNvs : sceneOneNvs
		if (toolResults === 0)
			return sse({
				content: 'Drafting the scene, then checking it compiles.',
				toolCalls: [{ name: 'check_nvs', arguments: { nvs } }],
			})
		return sse({
			content: 'The draft compiles; submitting the scene.',
			toolCalls: [
				{ name: 'submit_scene', arguments: { nvs, proposedMarks: [] } },
			],
		})
	}

	// Fidelity review lane: one investigation hop, then a clean review.
	if (tools.includes('submit_review')) {
		if (toolResults === 0)
			return sse({
				content: 'Checking the chapter context before judging fidelity.',
				toolCalls: [{ name: 'read_preview', arguments: {} }],
			})
		return sse({
			content: 'The adaptation covers the source faithfully.',
			toolCalls: [{ name: 'submit_review', arguments: { issues: [] } }],
		})
	}

	// Style review lane (kernel structured run): no style findings.
	if (tools.includes('submit_style_review'))
		return call('submit_style_review', { issues: [] })

	throw new Error(
		`Unexpected synthetic writer request: tools=${tools.join(',')}`,
	)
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
	`Authored ${result.write.scenes.length} scene(s), ${result.review.issues.length} review issues.`,
)
