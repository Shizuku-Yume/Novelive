import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { createReplayFetch } from '../../../../packages/creator/src/replay'
import {
	isDigestRequest,
	isPreviewSegmentRequest,
	kernelRequestText,
	kernelSse,
} from '../../kernel-sse'
import { importFixture, paragraphs, runGate } from './gate'

const fetch: typeof globalThis.fetch = async (input, init) => {
	const body = await new Request(input, init).json()
	// Preview runs on the agent kernel: the finish tool declared on the request
	// decides the branch, and the reply is a tool call, never text JSON.
	if (isPreviewSegmentRequest(body)) {
		const text = kernelRequestText(body)
		const paragraphsInSegment = [...text.matchAll(/\[p\d{4}\] ([^\n[]+)/g)].map(
			(match) => match[1],
		)
		const index = paragraphs.findIndex((parts) =>
			parts.every((part) => paragraphsInSegment.includes(part)),
		)
		assert.notEqual(index, -1)
		return kernelSse('submit_preview', {
			summary: paragraphs[index].join('\n\n'),
			characters: [],
			locations: [],
			timelineNotes: [],
			foreshadowingHints: [],
		})
	}
	if (isDigestRequest(body)) {
		const ids = [
			...kernelRequestText(body).matchAll(/"chapterId":"(ch\d+)"/g),
		].map((match) => match[1])
		return kernelSse('submit_digest', {
			summary: `Digest for ${[...new Set(ids)].join(', ')}`,
		})
	}
	const prompt: string = body.messages[0].content
	let result: object
	if (prompt.startsWith('Summarize volume')) {
		const ids = [...prompt.matchAll(/"chapterId":"(ch\d+)"/g)].map(
			(match) => match[1],
		)
		result = { summary: `Digest for ${ids.join(', ')}` }
	} else {
		const ids = [
			...prompt
				.split('\nChapter previews:\n')[1]
				.matchAll(/"chapterId":"(ch\d+)"/g),
		].map((match) => match[1])
		const first = ids[0] === 'ch0001'
		assert.ok(first || prompt.includes('"id":"bo"'))
		result = {
			overview: first
				? 'The key opens the tower.'
				: 'Bo hears the submerged bell.',
			chapters: ids.map((chapterId) => ({
				chapterId,
				progress: `Progress in ${chapterId}`,
			})),
			biblePatch: first
				? [
						{
							kind: 'character',
							op: 'update',
							entry: {
								id: 'ada',
								name: 'Adele',
								aliases: [],
								status: 'candidate',
							},
						},
						{
							kind: 'character',
							op: 'add',
							entry: {
								id: 'bo',
								name: 'Bo',
								aliases: [],
								firstSeenChapter: 'ch0002',
								status: 'candidate',
							},
						},
					]
				: [],
			glossaryPatch: [
				{
					id: first ? 'key' : 'bell',
					original: first ? 'key' : 'bell',
					written: first ? 'Blue Key' : 'Sunken Bell',
					category: 'item',
					status: 'candidate',
				},
			],
		}
	}
	const chunks = [
		{
			choices: [
				{
					index: 0,
					delta: { role: 'assistant', content: JSON.stringify(result) },
					finish_reason: null,
				},
			],
		},
		{ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
	]
	return new Response(
		`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`,
		{ headers: { 'content-type': 'text/event-stream' } },
	)
}

const directory = await mkdtemp(join(import.meta.dirname, '.author-'))
try {
	await rm(join(import.meta.dirname, 'cassette.jsonl'), { force: true })
	// Both import variants share the chapter preview, first-volume digest and
	// synthesis requests, but the kernel digest embeds the volume id in the
	// user message, so the later-volume digest differs between the two
	// layouts; record each variant into the same cassette.
	for (const emptyVolume of [false, true]) {
		const root = join(directory, emptyVolume ? 'empty' : 'project')
		await importFixture(root, emptyVolume)
		assert.equal(
			await runGate(
				root,
				createReplayFetch({
					mode: 'record',
					fetch,
					directory: import.meta.dirname,
					case: 'm1a-offline',
					tags: ['synthetic', 'not-a-provider-recording'],
				}),
				emptyVolume,
			),
			7,
		)
	}
} finally {
	await rm(directory, { recursive: true, force: true })
}
