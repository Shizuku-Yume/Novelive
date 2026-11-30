import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
	TextModelError,
	testTextConnection,
} from '../../../packages/creator/src/models/text/index.js'
import { createReplayFetch } from '../../../packages/creator/src/replay/index.js'
import { smokeConnection, smokeProfiles } from './smoke-config.js'

const directory = 'tests/fixtures/text-models/synthetic'
await rm(join(directory, 'cassette.jsonl'), { force: true })

function event(type: string, data: object) {
	return `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
}

const responsesMessage = {
	id: 'msg_fixture',
	type: 'message',
	role: 'assistant',
	status: 'completed',
	content: [{ type: 'output_text', text: 'OK', annotations: [] }],
}
const successfulResponses =
	event('response.output_item.done', {
		item: responsesMessage,
		output_index: 0,
	}) +
	event('response.completed', {
		response: {
			id: 'resp_fixture',
			status: 'completed',
			output: [responsesMessage],
			usage: { input_tokens: 12, output_tokens: 1, total_tokens: 13 },
		},
	})
const successfulMessages =
	event('message_start', {
		message: {
			id: 'msg_fixture',
			role: 'assistant',
			content: [],
			usage: { input_tokens: 12, output_tokens: 0 },
		},
	}) +
	event('content_block_start', {
		index: 0,
		content_block: { type: 'text', text: '' },
	}) +
	event('content_block_delta', {
		index: 0,
		delta: { type: 'text_delta', text: 'OK' },
	}) +
	event('content_block_stop', { index: 0 }) +
	event('message_delta', {
		delta: { stop_reason: 'end_turn' },
		usage: { output_tokens: 1 },
	}) +
	event('message_stop', {})

function completions(content: string, finishReason = 'stop') {
	return (
		[
			{
				choices: [
					{
						index: 0,
						delta: { role: 'assistant', content },
						finish_reason: null,
					},
				],
			},
			{ choices: [{ index: 0, delta: {}, finish_reason: finishReason }] },
			{
				choices: [],
				usage: { prompt_tokens: 12, completion_tokens: 1, total_tokens: 13 },
			},
		]
			.map(
				(chunk) =>
					`data: ${JSON.stringify({ id: 'chat_fixture', ...chunk })}\n\n`,
			)
			.join('') + 'data: [DONE]\n\n'
	)
}

const [chat, responses, messages] = smokeProfiles
const success = [
	{ profile: chat, body: completions('A single pixel.') },
	{ profile: responses, body: successfulResponses },
	{ profile: messages, body: successfulMessages },
]
const singleFixtures = [
	...success.map(({ profile, body }) => ({
		profile,
		sequence: [{ body, status: 200 }],
	})),
	{
		profile: { ...chat, model: 'offline-auth' },
		sequence: [{ body: { error: { code: 'invalid_api_key' } }, status: 401 }],
	},
	{
		profile: { ...chat, model: 'offline-missing' },
		sequence: [{ body: { error: { code: 'model_not_found' } }, status: 404 }],
	},
	{
		profile: { ...chat, model: 'offline-moderation' },
		sequence: [{ body: completions('', 'content_filter'), status: 200 }],
	},
]

// Sequence fixtures: one connection test per group, the mock advancing through
// the provider responses per request. The transport decides how many entries
// it consumes (pi-ai transport retries inside a turn, whole-turn resends for
// post-header failures); the cassette records exactly that consumption, so
// regenerating is convergent — no hand-editing.
const sequenceFixtures = [
	{
		profile: { ...chat, model: 'offline-temporary' },
		sequence: [
			{ body: { error: { code: 'service_unavailable' } }, status: 400 },
			{ body: completions('OK'), status: 200 },
		],
	},
	{
		profile: { ...chat, model: 'offline-header-retry' },
		sequence: [
			{ body: { error: { code: 'overloaded' } }, status: 500 },
			{ body: { error: { code: 'rate_limit' } }, status: 429 },
			{ body: completions('OK'), status: 200 },
		],
	},
	{
		profile: { ...chat, model: 'offline-empty' },
		sequence: [
			{ body: completions(''), status: 200 },
			{ body: completions('OK'), status: 200 },
		],
	},
]

for (const { profile, sequence } of [...singleFixtures, ...sequenceFixtures]) {
	const served: number[] = []
	const upstream = async () => {
		// Requests beyond the recorded sequence repeat the last response; strict
		// replay then surfaces any over-retrying as a behavior change in tests.
		const position = Math.min(served.length, sequence.length - 1)
		served.push(position)
		const { body, status } = sequence[position]
		return new Response(
			typeof body === 'string' ? body : JSON.stringify(body),
			{
				status,
				headers: {
					'content-type':
						typeof body === 'string' ? 'text/event-stream' : 'application/json',
					'retry-after': '0',
				},
			},
		)
	}
	const fetch = createReplayFetch({
		mode: 'record',
		directory,
		case: profile.model,
		tags: ['synthetic', 'not-a-provider-recording'],
		fetch: upstream,
	})
	try {
		// The production probe (runtime-models.ts) sets vision on the connection
		// whenever the test carries an image, and the image only reaches the wire
		// under that flag; mirror it or the recorded key can never match the
		// vision probe strict replay serves.
		const connection = smokeConnection(
			profile,
			'https://relay.invalid',
			'mock-key',
		)
		await testTextConnection(
			profile.image ? { ...connection, vision: true } : connection,
			{
				image: profile.image,
				fetch,
			},
		)
	} catch (error) {
		if (
			!(error instanceof TextModelError) ||
			!['auth', 'not_found', 'moderation', 'network'].includes(error.code)
		)
			throw error
	}
}
