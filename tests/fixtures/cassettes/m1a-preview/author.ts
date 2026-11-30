import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { previewBook } from '../../../../packages/creator/src/preview'
import { Project } from '../../../../packages/creator/src/project'
import { createReplayFetch } from '../../../../packages/creator/src/replay'
import { addedChapter, chapters, connection, editedChapter } from './fixture'

// Local synthetic SSE only; never contacts a provider.
//
// The preview pipeline now runs on the agent kernel: structured output arrives
// as `submit_preview`/`submit_digest` tool calls. This responder inspects the
// request messages (system prompt + user text), derives deterministic notes
// from the tagged paragraph text, and answers with an OpenAI-completions tool
// call payload. One scripted variant returns garbage inside the tool arguments
// (schema violation → kernel validation error → retry turn) and another never
// calls the finish tool (escalation path).
const fetch: typeof globalThis.fetch = async (input, init) => {
	const request = new Request(input, init)
	const body = await request.json()
	const messages = body.messages as {
		role: string
		content: string | { type: string; text?: string }[]
	}[]
	const flatten = (content: (typeof messages)[number]['content']) =>
		typeof content === 'string'
			? content
			: (content ?? [])
					.flatMap((part) => (part.type === 'text' ? [part.text ?? ''] : []))
					.join('')
	const text = messages.map((message) => flatten(message.content)).join('\n')
	const digest = text.includes('Chapter reading notes for volume')
	const finish = digest ? 'submit_digest' : 'submit_preview'
	const priorFinishCalls = messages.filter(
		(message) => message.role === 'tool',
	).length
	const paragraphs = [...text.matchAll(/\[p(\d{4})\] ([^\n[]+)/g)].map(
		(match) => ({ id: `p${match[1]}`, text: match[2] }),
	)
	const witness = (name: string) =>
		paragraphs
			.filter(({ text: part }) => part.includes(name))
			.map(({ id }) => id)
	const entity = (name: string, description: string) => ({
		name,
		aliases: [],
		description,
		evidence: witness(name),
	})
	const details = {
		summary: text.includes('Cy')
			? 'Cy heard a submerged bell.'
			: text.includes('Bo')
				? 'Ada and Bo investigated the key and tower.'
				: 'Ada investigated the key and tower.',
		characters: ['Ada', 'Bo', 'Cy']
			.filter((name) => witness(name).length > 0)
			.map((name) => entity(name, `${name} appears in this segment.`)),
		locations: ['Paper Harbor', 'Ink Island']
			.filter((name) => witness(name).length > 0)
			.map((name) => entity(name, `${name} is a named place.`)),
		timelineNotes: ['day one', 'day two', 'day three', 'day four'].filter(
			(day) => text.includes(day),
		),
		foreshadowingHints: ['key', 'tower', 'bell'].filter((hook) =>
			text.includes(hook),
		),
	}
	const result = digest ? { summary: details.summary } : details
	const model = body.model as string
	// The 'repair' variant emits schema-violating arguments on the first finish
	// call of each run; the kernel feeds the validation error back and the
	// second call is correct. 'invalid' never fixes them (escalation).
	const broken =
		model === 'offline-preview-invalid' ||
		(model === 'offline-preview-repair' && priorFinishCalls === 0)
	const argumentsText = broken
		? JSON.stringify({ wrong: 'shape' })
		: JSON.stringify(result)
	const toolCall = {
		index: 0,
		id: `call_${priorFinishCalls + 1}`,
		type: 'function',
		function: { name: finish, arguments: argumentsText },
	}
	const events = [
		{
			choices: [
				{
					index: 0,
					delta: { role: 'assistant', tool_calls: [toolCall] },
					finish_reason: null,
				},
			],
		},
		{
			choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
			usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
		},
	]
	return new Response(
		`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`,
		{ headers: { 'content-type': 'text/event-stream' } },
	)
}

const directory = await mkdtemp(join(tmpdir(), 'novelive-author-'))
try {
	await rm('tests/fixtures/cassettes/m1a-preview/cassette.jsonl', {
		force: true,
	})
	for (const model of [
		'offline-preview',
		'offline-preview-repair',
		'offline-preview-invalid',
	]) {
		using project = await Project.create(join(directory, model), {
			formatVersion: 1,
			seriesId: 'synthetic',
			title: 'Paper sea',
			volumeIds: ['v1', 'v2'],
		})
		try {
			const replayFetch = createReplayFetch({
				mode: 'record',
				directory: 'tests/fixtures/cassettes/m1a-preview',
				fetch,
				case: 'preview',
				tags: ['synthetic', 'not-a-provider-recording'],
			})
			await previewBook(
				project,
				model === 'offline-preview' ? chapters : [chapters[1]],
				{
					connection: { ...connection, model },
					language: 'en',
					fetch: replayFetch,
				},
			)
			if (model === 'offline-preview') {
				await previewBook(project, [chapters[0], editedChapter, chapters[2]], {
					connection,
					language: 'en',
					fetch: replayFetch,
				})
				await previewBook(project, [...chapters, addedChapter], {
					connection,
					language: 'en',
					fetch: replayFetch,
				})
			}
		} catch (error) {
			if (model !== 'offline-preview-invalid') throw error
		}
	}
} finally {
	await rm(directory, { recursive: true, force: true })
}
