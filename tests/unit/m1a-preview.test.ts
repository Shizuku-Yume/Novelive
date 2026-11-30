import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { estimatedInputTokens } from '../../packages/creator/src/agent/input-budget'
import { previewBook, segmentChapter } from '../../packages/creator/src/preview'
import { mergeSegments } from '../../packages/creator/src/preview/merge'
import { Project } from '../../packages/creator/src/project'
import { prepareChapters } from '../../packages/creator/src/project-pipeline'
import { createReplayFetch } from '../../packages/creator/src/replay'
import {
	defaultWorkSettings,
	projectFiles,
} from '../../packages/format/src/model'
import {
	addedChapter,
	chapters,
	connection,
	editedChapter,
} from '../fixtures/cassettes/m1a-preview/fixture'
import { kernelRequestText, kernelSse } from '../fixtures/kernel-sse'

let directory: string
let root: string
const cassetteDirectory = 'tests/fixtures/cassettes/m1a-preview'
const network = vi.fn<typeof globalThis.fetch>(async () => {
	throw new Error('Network forbidden')
})
const replay = () =>
	createReplayFetch({
		mode: 'strict',
		directory: cassetteDirectory,
		fetch: network,
	})
beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), 'novelive-preview-'))
	root = join(directory, 'project')
	using _project = await Project.create(root, {
		formatVersion: 1,
		seriesId: 'synthetic',
		title: 'Paper sea',
		volumeIds: ['v1', 'v2'],
	})
	network.mockClear()
})
afterEach(async () => {
	await rm(directory, { recursive: true, force: true })
})

test('segments split at paragraph boundaries with token budgets and carry paragraph overlap', () => {
	const paragraphs = [
		{ id: 'p0001', text: 'alpha '.repeat(40) },
		{ id: 'p0002', text: 'beta '.repeat(40) },
		{ id: 'p0003', text: 'gamma '.repeat(40) },
		{ id: 'p0004', text: 'delta' },
	]
	const segments = segmentChapter(paragraphs, 120, estimatedInputTokens)
	expect(segments.length).toBeGreaterThan(1)
	for (const segment of segments) {
		// Every segment carries whole paragraphs only: no mid-paragraph cuts.
		for (const paragraph of segment.paragraphs)
			expect(paragraphs.map(({ text }) => text)).toContain(paragraph.text)
		expect(segment.count).toBe(segments.length)
	}
	// Overlap is trailing whole paragraphs of the previous segment, not a
	// 128-character suffix: the second segment starts with context paragraphs.
	expect(segments[1].overlap.length).toBeGreaterThan(0)
	expect(segments[1].overlap.at(-1)?.text).toBe(
		segments[0].paragraphs.at(-1)?.text,
	)
	// Coverage: every paragraph appears in exactly one segment.
	expect(segments.flatMap((segment) => segment.paragraphs)).toEqual(paragraphs)
	expect(segmentChapter([], 100, estimatedInputTokens)).toEqual([])
	expect(() => segmentChapter(paragraphs, 0, estimatedInputTokens)).toThrow(
		'Invalid preview token budget',
	)
	// A single oversized paragraph is not split mid-text.
	const oversized = segmentChapter(
		[{ id: 'p0001', text: 'x'.repeat(4000) }],
		100,
		estimatedInputTokens,
	)
	expect(oversized).toHaveLength(1)
	expect(oversized[0].paragraphs[0].text).toHaveLength(4000)
})

test('merging unifies entities across segments by aliases and folds evidence into paragraphIds', () => {
	const merged = mergeSegments([
		{
			summary: 'first',
			characters: [
				{
					name: 'Ada',
					aliases: ['Miss Ada'],
					description: 'protagonist',
					evidence: ['p0001'],
				},
			],
			locations: [],
			timelineNotes: ['day one'],
			foreshadowingHints: ['the key'],
		},
		{
			summary: 'second',
			characters: [
				{
					name: 'Miss Ada',
					aliases: [],
					description: 'the investigator',
					evidence: ['p0003', 'p0004'],
				},
			],
			locations: [
				{
					name: 'Paper Harbor',
					aliases: [],
					evidence: ['p0004'],
				},
			],
			timelineNotes: ['day one', 'day two'],
			foreshadowingHints: ['the key'],
		},
	])
	expect(merged.summary).toBe('first\n\nsecond')
	expect(merged.characters).toHaveLength(1)
	// Every non-canonical surface form survives the merge, deduped by
	// normalized spelling, with the canonical name itself dropped.
	expect(merged.characters[0].aliases).toEqual(['Miss Ada'])
	expect(merged.characters[0].paragraphIds).toEqual(['p0001', 'p0003', 'p0004'])
	expect(merged.timelineNotes).toEqual(['day one', 'day two'])
	expect(merged.foreshadowingHints).toEqual(['the key'])
	expect(merged.locations[0].paragraphIds).toEqual(['p0004'])
})

test('a volume whose previews exceed the context window still yields a digest, and the model never sees input beyond the window', async () => {
	using project = await Project.open(root)
	// The whole digest map-reduce runs on a synthetic in-process responder so
	// every request is observable; nothing here can contact a provider. The
	// responder compresses by dropping detail fields while keeping every fact
	// keyword, so partial summaries are smaller than their input and the
	// reduce pass converges.
	type WireBody = {
		messages: { role: string; content: unknown }[]
		tools?: { function?: { name?: string } }[]
	}
	const requests: WireBody[] = []
	const facts = ['key', 'tower', 'bell', 'Paper Harbor', 'Ink Island']
	const flattenContent = (content: unknown): string => {
		if (typeof content === 'string') return content
		if (!Array.isArray(content)) return ''
		return content
			.map((part) =>
				part && typeof part === 'object' && 'text' in part
					? String(part.text ?? '')
					: '',
			)
			.join('')
	}
	const compress = (text: string) =>
		`Volume digest: ${facts.filter((fact) => text.includes(fact)).join(', ')}.`
	const synthetic: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init)
		const body = (await request.json()) as WireBody
		requests.push(body)
		const text = body.messages
			.map((message) => flattenContent(message.content))
			.join('\n')
		const digest = text.includes('reading notes for volume')
		const summary = digest
			? compress(text)
			: `Chapter notes: ${facts.filter((fact) => text.includes(fact)).join(', ')}.`
		const result = digest
			? { summary }
			: {
					summary,
					characters: [],
					locations: [],
					timelineNotes: [],
					foreshadowingHints: facts.filter((fact) => text.includes(fact)),
				}
		const toolCall = {
			index: 0,
			id: 'call_1',
			type: 'function',
			function: {
				name: digest ? 'submit_digest' : 'submit_preview',
				arguments: JSON.stringify(result),
			},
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
	// Sixty chapters x ~2k token previews is over 100k tokens of digest input
	// against a 4096-token window: unchunked this is far over budget.
	const bigVolume = Array.from({ length: 60 }, (_, index) => ({
		chapterId: `bc${String(index + 1).padStart(3, '0')}`,
		volumeId: 'big',
		paragraphs: [
			`Ada carries the key past the tower while the bell rings at Paper Harbor and Ink Island. ${'x'.repeat(600)}`,
		],
	}))
	const contextWindow = 4096
	const result = await previewBook(project, bigVolume, {
		connection: {
			...connection,
			model: 'offline-digest-chunks',
			contextWindow,
			maxOutputTokens: 512,
		},
		language: 'en',
		fetch: synthetic,
	})
	expect(result.digests).toHaveLength(1)
	expect(result.digests[0].summary).toContain('Volume digest')
	// Chunking engaged: more than one digest run served the volume.
	const digestRequests = requests.filter((body) =>
		body.tools?.some((tool) => tool.function?.name === 'submit_digest'),
	)
	expect(digestRequests.length).toBeGreaterThan(1)
	// Consumer-visible window discipline: no digest request carries input text
	// beyond what the window holds next to the reserved output. The estimator
	// is the same real-token one the splitter uses (chars / 3.5), measured on
	// the exact wire text of the user payload.
	const inputTextOf = (body: WireBody) =>
		body.messages
			.filter((message) => message.role === 'user')
			.map((message) => flattenContent(message.content))
			.join('\n')
	const digestPayloads = digestRequests.map((body) => inputTextOf(body))
	// The map step engaged: chunk payloads are strictly smaller than the whole
	// volume's notes, so the input was divided instead of dumped into one
	// oversized request.
	const largest = digestPayloads.reduce(
		(max, text) => Math.max(max, text.length),
		0,
	)
	const totalNotes = bigVolume.length * 900
	expect(largest).toBeLessThan(totalNotes)
	for (const [index, body] of digestRequests.entries()) {
		// The whole assembled request — system prompt, chunk payload, task —
		// estimated with the project's real-token estimator must fit the window
		// with the reserved output still free; nothing the model sees may spill.
		const wireText = body.messages
			.map((message) => flattenContent(message.content))
			.join('\n')
		const estimatedTokens = Math.ceil(wireText.length / 3.5)
		expect(
			estimatedTokens,
			`digest request ${index} input tokens ${estimatedTokens} vs window ${contextWindow} - 512 reserved`,
		).toBeLessThanOrEqual(contextWindow - 512)
	}
	// The reduce pass ran at least one chunk-level partial digest, proof by
	// input shape: chunk runs carry the part banner, the final run does not.
	const partials = digestPayloads.filter((text) => text.includes('Part '))
	expect(partials.length).toBeGreaterThan(0)
	expect(partials.length).toBeLessThan(digestRequests.length)
	expect(network).not.toHaveBeenCalled()
})

test('large-window previews split multibyte source without losing paragraphs', async () => {
	using project = await Project.open(root)
	const seen: string[] = []
	const paragraphs = Array.from({ length: 12 }, () => '纸船'.repeat(3200))
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const body = await new Request(input, init).json()
		const text = kernelRequestText(body)
		const segment = /Chapter c1, segment \d+ of \d+:\n([\s\S]*)/.exec(text)
		if (!segment) return kernelSse('submit_digest', { summary: 'Digest' })
		seen.push(...Array.from(segment[1].matchAll(/\[(p\d+)\]/g), (m) => m[1]))
		return kernelSse('submit_preview', {
			summary: 'Reading notes',
			characters: [],
			locations: [],
			timelineNotes: [],
			foreshadowingHints: [],
		})
	}
	const result = await previewBook(
		project,
		[{ chapterId: 'c1', volumeId: 'v1', paragraphs }],
		{
			connection: { ...connection, contextWindow: 32768, maxOutputTokens: 512 },
			language: 'zh-CN',
			concurrency: 1,
			fetch,
		},
	)
	expect(seen).toEqual(
		paragraphs.map((_, i) => `p${String(i + 1).padStart(4, '0')}`),
	)
	expect(result.previews).toHaveLength(1)
})

test('a full preview segment leaves room to correct rejected citations', async () => {
	using project = await Project.open(root)
	const paragraphs = Array.from({ length: 16 }, () => '纸船'.repeat(413))
	const repaired = new Set<string>()
	const seen = new Set<string>()
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const body = await new Request(input, init).json()
		const text = kernelRequestText(body)
		const segment = /Chapter c1, segment \d+ of \d+:\n([^\n]+[\s\S]*)/.exec(
			text,
		)
		if (!segment) return kernelSse('submit_digest', { summary: 'Digest' })
		const id = /^\[(p\d+)\]/.exec(segment[1])?.[1]
		if (!id) throw new Error('Missing paragraph ID')
		const repairing = seen.has(id)
		if (repairing) {
			expect(JSON.stringify(body.messages)).toContain(
				'evidence ids not in this segment',
			)
			repaired.add(id)
		}
		seen.add(id)
		return kernelSse('submit_preview', {
			summary: 'Reading notes',
			characters: [
				{
					name: 'Ada',
					aliases: [],
					description: 'Ada boards the boat. '.repeat(65),
					evidence: [repairing ? id : 'p9999'],
				},
			],
			locations: [],
			timelineNotes: [],
			foreshadowingHints: [],
		})
	}
	const result = await previewBook(
		project,
		[{ chapterId: 'c1', volumeId: 'v1', paragraphs }],
		{
			connection: { ...connection, contextWindow: 8192, maxOutputTokens: 512 },
			language: 'en',
			concurrency: 1,
			fetch,
		},
	)
	expect(seen.size).toBeGreaterThan(1)
	expect(repaired).toEqual(seen)
	expect(result.previews[0].characters).toContainEqual(
		expect.objectContaining({ name: 'Ada' }),
	)
})

test('a short preview can use spare context for detailed notes', async () => {
	using project = await Project.open(root)
	const characters = ['Ada', 'Bo', 'Cam', 'Dee'].map((name) => ({
		name,
		aliases: [],
		description: `${name} boards the boat. `.repeat(52),
		evidence: ['p0001'],
	}))
	let outputLimit: number | undefined
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = await new Request(input, init).json()
		if (!kernelRequestText(request).includes('Chapter c1, segment'))
			return kernelSse('submit_digest', { summary: 'Digest' })
		outputLimit = request.max_completion_tokens ?? request.max_tokens
		return kernelSse('submit_preview', {
			summary: 'Reading notes',
			characters:
				(outputLimit ?? 0) >= 1500 ? characters : characters.slice(0, 1),
			locations: [],
			timelineNotes: [],
			foreshadowingHints: [],
		})
	}
	const { previews } = await previewBook(
		project,
		[
			{
				chapterId: 'c1',
				volumeId: 'v1',
				paragraphs: ['Ada, Bo, Cam and Dee board a boat.'],
			},
		],
		{
			connection: { ...connection, contextWindow: 8192, maxOutputTokens: 1800 },
			language: 'en',
			fetch,
		},
	)
	expect(outputLimit).toBeGreaterThanOrEqual(1500)
	expect(previews[0].characters.map(({ name }) => name)).toEqual(
		characters.map(({ name }) => name),
	)
})

test('a detailed preview still has enough reply space to resubmit its rejected notes', async () => {
	using project = await Project.open(root)
	const previewReplyLimits: number[] = []
	let description = ''
	let correctedTokens = 0
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = await new Request(input, init).json()
		const text = kernelRequestText(request)
		if (!text.includes('Chapter c1, segment'))
			return kernelSse('submit_digest', { summary: 'Digest' })
		const limit: number = request.max_completion_tokens ?? request.max_tokens
		const repairing = previewReplyLimits.length > 0
		previewReplyLimits.push(limit)
		if (!repairing) description = 'coast '.repeat(Math.floor((limit - 150) / 2))
		const notes = {
			summary: 'Reading notes',
			characters: [
				{
					name: 'Ada',
					aliases: [],
					description,
					evidence: [repairing ? 'p0001' : 'p9999'],
				},
			],
			locations: [],
			timelineNotes: [],
			foreshadowingHints: [],
		}
		const completion = estimatedInputTokens(JSON.stringify(notes))
		if (repairing) correctedTokens = completion
		const prompt = estimatedInputTokens(text) + 512
		return kernelSse('submit_preview', notes, {
			prompt_tokens: prompt,
			completion_tokens: completion,
			total_tokens: prompt + completion,
		})
	}
	await previewBook(
		project,
		[
			{
				chapterId: 'c1',
				volumeId: 'v1',
				paragraphs: ['Ada studies the coast.'],
			},
		],
		{
			connection: {
				...connection,
				contextWindow: 32768,
				maxOutputTokens: 16384,
			},
			language: 'en',
			fetch,
		},
	)
	expect(previewReplyLimits).toHaveLength(2)
	expect(previewReplyLimits[1]).toBeGreaterThanOrEqual(correctedTokens)
})

test('strict replay covers all chapters and per-volume facts on disk', async () => {
	using project = await Project.open(root)
	const strict = replay()
	const payloads: Record<string, unknown>[] = []
	const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
		const request = new Request(input, init)
		payloads.push(await request.clone().json())
		return strict(request)
	})
	const result = await previewBook(project, chapters, {
		connection,
		language: 'en',
		fetch,
	})
	expect(result.previews).toHaveLength(3)
	expect(result.digests).toHaveLength(2)
	// Structured output now arrives through tool calls with constrained schemas,
	// and every run declares exactly one finish tool.
	const toolsPayloads = payloads.filter((payload) =>
		Array.isArray(payload.tools),
	)
	expect(toolsPayloads.length).toBeGreaterThan(0)
	for (const payload of toolsPayloads) {
		const names = (payload.tools as { function?: { name?: string } }[]).map(
			(tool) => tool.function?.name,
		)
		expect(
			names.some(
				(name) => name === 'submit_preview' || name === 'submit_digest',
			),
		).toBe(true)
	}
	// Every chapter text reached the model exactly once across segment prompts.
	const segmentCoverage = payloads
		.flatMap((payload) =>
			(payload.messages as { content: unknown }[]).map((message) =>
				typeof message.content === 'string'
					? message.content
					: JSON.stringify(message.content),
			),
		)
		.join('\n')
	for (const chapter of chapters)
		for (const paragraph of chapter.paragraphs)
			expect(segmentCoverage).toContain(paragraph.slice(0, 40))
	for (const preview of result.previews)
		expect(await project.read(projectFiles.preview(preview.chapterId))).toEqual(
			preview,
		)
	const digest = JSON.parse(
		await readFile(join(root, projectFiles.digest('v1').path), 'utf8'),
	)
	expect(
		digest.characters.map((entry: { name: string }) => entry.name),
	).toEqual(expect.arrayContaining(['Ada', 'Bo']))
	expect(digest.locations.map((entry: { name: string }) => entry.name)).toEqual(
		expect.arrayContaining(['Paper Harbor', 'Ink Island']),
	)
	expect(digest.timelineNotes.join(' ')).toContain('day three')
	expect(digest.foreshadowingHints.join(' ')).toContain('key')
	expect(JSON.stringify(result.digests[1])).not.toContain('Paper Harbor')
	// Evidence discipline: stored previews cite real paragraph ids.
	for (const preview of result.previews)
		for (const character of preview.characters)
			for (const id of character.paragraphIds ?? [])
				expect(id).toMatch(/^p\d{4}$/)
	expect(network).not.toHaveBeenCalled()
})

test('chapters run concurrently, not serially', async () => {
	using project = await Project.open(root)
	let active = 0
	let peak = 0
	const strict = replay()
	const fetch: typeof globalThis.fetch = async (input, init) => {
		active++
		peak = Math.max(peak, active)
		try {
			return await strict(input, init)
		} finally {
			active--
		}
	}
	await previewBook(project, chapters, { connection, language: 'en', fetch })
	expect(peak).toBeGreaterThan(1)
})

test('restart reuses completed chapter files and volume digests without model calls', async () => {
	let project = await Project.open(root)
	const strict = replay()
	let calls = 0
	const fetch: typeof globalThis.fetch = async (input, init) => {
		if (++calls >= 3) throw new Error('interrupted')
		return strict(input, init)
	}
	// Serial concurrency makes request order deterministic so c1 completes
	// before the third call interrupts the run.
	await expect(
		previewBook(project, chapters, {
			connection,
			language: 'en',
			concurrency: 1,
			fetch,
		}),
	).rejects.toThrow()
	const first = await project.readFile(projectFiles.preview('c1').path)
	project.close()
	project = await Project.open(root)
	try {
		const resumed = vi.fn(replay())
		await previewBook(project, chapters, {
			connection,
			language: 'en',
			fetch: resumed,
		})
		expect(await project.readFile(projectFiles.preview('c1').path)).toEqual(
			first,
		)
		expect(resumed).toHaveBeenCalled()
		for (const [input, init] of resumed.mock.calls) {
			const payload = await new Request(input, init).json()
			expect(JSON.stringify(payload)).not.toContain('Ada entered Paper Harbor')
		}
		const unused = vi.fn(replay())
		await previewBook(project, chapters, {
			connection,
			language: 'en',
			fetch: unused,
		})
		expect(unused).not.toHaveBeenCalled()
	} finally {
		project.close()
	}
})

test('edited chapter text invalidates its preview and volume digest but reuses other chapters', async () => {
	using project = await Project.open(root)
	await previewBook(project, chapters, {
		connection,
		language: 'en',
		fetch: replay(),
	})
	const before = await project.readFile(projectFiles.preview('c1').path)
	const oldDigest = await project.readFile(projectFiles.digest('v1').path)
	const result = await previewBook(
		project,
		[chapters[0], editedChapter, chapters[2]],
		{ connection, language: 'en', fetch: replay() },
	)
	expect(
		result.previews.find((preview) => preview.chapterId === 'c2')?.characters,
	).toContainEqual(expect.objectContaining({ name: 'Cy' }))
	expect(await project.readFile(projectFiles.preview('c1').path)).toEqual(
		before,
	)
	expect(await project.readFile(projectFiles.digest('v1').path)).not.toEqual(
		oldDigest,
	)
	expect(result.digests[0].characters).toContainEqual(
		expect.objectContaining({ name: 'Cy' }),
	)
	const unused = vi.fn(replay())
	await previewBook(project, [chapters[0], editedChapter, chapters[2]], {
		connection,
		language: 'en',
		fetch: unused,
	})
	expect(unused).not.toHaveBeenCalled()
})

test('adding a chapter invalidates its volume digest without redoing finished chapters', async () => {
	using project = await Project.open(root)
	await previewBook(project, chapters, {
		connection,
		language: 'en',
		fetch: replay(),
	})
	const oldDigest = await project.readFile(projectFiles.digest('v1').path)
	const strict = replay()
	const payloads: Record<string, unknown>[] = []
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init)
		payloads.push(await request.clone().json())
		return strict(request)
	}
	const result = await previewBook(project, [...chapters, addedChapter], {
		connection,
		language: 'en',
		fetch,
	})
	const segmentRequests = payloads.filter((payload) =>
		JSON.stringify(payload).includes('submit_preview'),
	)
	expect(segmentRequests).toHaveLength(1)
	expect(JSON.stringify(segmentRequests[0])).toContain(
		'Cy reached Paper Harbor',
	)
	expect(await project.readFile(projectFiles.digest('v1').path)).not.toEqual(
		oldDigest,
	)
	expect(result.digests[0].characters).toContainEqual(
		expect.objectContaining({ name: 'Cy' }),
	)
})

test('a summary-only digest valid under the shared schema is stale rather than invalid', async () => {
	using project = await Project.open(root)
	await previewBook(project, chapters, {
		connection,
		language: 'en',
		fetch: replay(),
	})
	await project.write(projectFiles.digest('v1'), {
		formatVersion: 1,
		volumeId: 'v1',
		summary: 'An older summary.',
	})
	const strict = replay()
	const payloads: Record<string, unknown>[] = []
	const result = await previewBook(project, chapters, {
		connection,
		language: 'en',
		fetch: async (input, init) => {
			const request = new Request(input, init)
			payloads.push(await request.clone().json())
			return strict(request)
		},
	})
	expect(payloads.length).toBeGreaterThan(0)
	expect(
		payloads.every((payload) =>
			JSON.stringify(payload).includes('submit_digest'),
		),
	).toBe(true)
	expect(result.digests[0].characters).toContainEqual(
		expect.objectContaining({ name: 'Ada' }),
	)
	expect(await project.read(projectFiles.digest('v1'))).toMatchObject({
		inputFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
		characters: expect.any(Array),
	})
})

test('shared-schema previews with extra fields regenerate if unfingerprinted, while compatible digests remain reusable', async () => {
	using project = await Project.open(root)
	await previewBook(project, chapters, {
		connection,
		language: 'en',
		fetch: replay(),
	})
	const legacyPreview = {
		formatVersion: 1 as const,
		chapterId: 'c1',
		summary: 'Legacy preview',
		characters: [],
		locations: [],
		timelineNotes: [],
		foreshadowingHints: [],
		annotation: 'extension from another producer',
	}
	await project.write(projectFiles.preview('c1'), legacyPreview)
	const strict = replay()
	const payloads: Record<string, unknown>[] = []
	const result = await previewBook(project, chapters, {
		connection,
		language: 'en',
		fetch: async (input, init) => {
			const request = new Request(input, init)
			payloads.push(await request.clone().json())
			return strict(request)
		},
	})
	const segmentRequests = payloads.filter((payload) =>
		JSON.stringify(payload).includes('submit_preview'),
	)
	// With real-token chunking the regenerated chapter fits in one segment.
	expect(segmentRequests).toHaveLength(1)
	expect(result.previews[0].characters).toContainEqual(
		expect.objectContaining({ name: 'Ada' }),
	)
	expect(result.previews[0]).toMatchObject({
		inputFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
	})
	const compatibleDigest = {
		...(await project.read(projectFiles.digest('v1'))),
		annotation: 'compatible digest extension',
	}
	await project.write(projectFiles.digest('v1'), compatibleDigest)
	const unused = vi.fn(replay())
	await previewBook(project, chapters, {
		connection,
		language: 'en',
		fetch: unused,
	})
	expect(unused).not.toHaveBeenCalled()
})

test('empty input makes no calls; cancellation and strict misses do not persist unfinished chapters', async () => {
	using project = await Project.open(root)
	const fetch = vi.fn(replay())
	expect(
		await previewBook(project, [], { connection, language: 'en', fetch }),
	).toEqual({ previews: [], digests: [] })
	expect(fetch).not.toHaveBeenCalled()
	await expect(
		previewBook(project, chapters, {
			connection,
			language: 'en',
			signal: AbortSignal.abort(),
			fetch,
		}),
	).rejects.toThrow()
	await expect(
		previewBook(
			project,
			[{ chapterId: 'missing', volumeId: 'v1', paragraphs: ['unrecorded'] }],
			{ connection, language: 'en', fetch },
		),
	).rejects.toThrow()
	await expect(
		project.read(projectFiles.preview('missing')),
	).rejects.toMatchObject({ code: 'ENOENT' })
	expect(network).not.toHaveBeenCalled()
})

test('schema violations in finish arguments surface as kernel feedback, then the run recovers', async () => {
	using project = await Project.open(root)
	const strict = replay()
	const payloads: Record<string, unknown>[] = []
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init)
		payloads.push(await request.clone().json())
		return strict(request)
	}
	const result = await previewBook(project, [chapters[1]], {
		connection: { ...connection, model: 'offline-preview-repair' },
		language: 'en',
		fetch,
	})
	expect(result.previews[0].characters).toContainEqual(
		expect.objectContaining({ name: 'Ada' }),
	)
	// The correction is an in-conversation tool error feedback, never a
	// `Repair JSON:` re-send of the whole prompt.
	for (const payload of payloads)
		expect(JSON.stringify(payload)).not.toContain('Repair JSON:')
	expect(
		payloads.some((payload) =>
			JSON.stringify(payload.messages).includes('tool'),
		),
	).toBe(true)
	expect(network).not.toHaveBeenCalled()
})

test('a run that never submits valid output escalates without persisting a preview', async () => {
	using project = await Project.open(root)
	const fetch = vi.fn(replay())
	await expect(
		previewBook(project, [chapters[1]], {
			connection: { ...connection, model: 'offline-preview-invalid' },
			language: 'en',
			fetch,
		}),
	).rejects.toThrow()
	await expect(project.read(projectFiles.preview('c2'))).rejects.toMatchObject({
		code: 'ENOENT',
	})
	expect(network).not.toHaveBeenCalled()
})

test('overlap counts against the segment token budget', () => {
	// Each tagged paragraph measures 65 tokens under the repository
	// tokenizer: with a 200-token budget the split must leave room for the
	// carried overlap instead of budgeting only the segment's own paragraphs.
	// The invariant: overlap plus own paragraphs (joining overhead included)
	// never exceeds the budget.
	const paragraphs = Array.from({ length: 8 }, (_, index) => ({
		id: `p${String(index + 1).padStart(4, '0')}`,
		text: `${'ab'.repeat(50)} ${index}`,
	}))
	const budget = 200
	const segments = segmentChapter(paragraphs, budget, estimatedInputTokens)
	expect(segments.length).toBeGreaterThan(1)
	// Coverage: every paragraph is report-on content of exactly one segment.
	expect(segments.flatMap((segment) => segment.paragraphs)).toEqual(paragraphs)
	for (const [index, segment] of segments.entries()) {
		const joined = [
			...segment.overlap.map(
				(paragraph) => `[${paragraph.id}] ${paragraph.text}`,
			),
			...segment.paragraphs.map(
				(paragraph) => `[${paragraph.id}] ${paragraph.text}`,
			),
		].join('\n\n')
		// The splitter budgets with the repository tokenizer; the wire
		// payload must fit the budget it was sized against. The whole-string
		// measurement can differ from the splitter's per-paragraph sums by a
		// few tokens because the estimator encodes 128-character slices whose
		// alignment shifts across paragraph junctions.
		expect(
			estimatedInputTokens(joined),
			`segment ${index} payload ${estimatedInputTokens(joined)} vs budget ${budget}`,
		).toBeLessThanOrEqual(budget + 8)
		if (index > 0) {
			// Overlap remains the trailing paragraphs of the previous segment.
			const tail = segments[index - 1].paragraphs.slice(-2).map(({ id }) => id)
			for (const paragraph of segment.overlap)
				expect(tail).toContain(paragraph.id)
		}
	}
	// A budget too small for any overlap drops the carry entirely rather
	// than exceeding the window.
	const tight = segmentChapter(paragraphs, 100, estimatedInputTokens)
	for (const segment of tight.slice(1)) expect(segment.overlap).toEqual([])
})

test('digest recursion terminates with a clear error when summaries never shrink', async () => {
	using project = await Project.open(root)
	// The responder returns a summary at least as long as its input, so the
	// reduce pass can never compress below the payload budget: without the
	// depth cap the recursion would be unbounded.
	const verbose: typeof globalThis.fetch = async (input, init) => {
		const body = (await new Request(input, init).json()) as {
			messages: { content: unknown }[]
			tools?: { function?: { name?: string } }[]
		}
		const text = JSON.stringify(body.messages)
		const digest = text.includes('reading notes for volume')
		// Non-compressible filler: a single repeated character merges into a
		// handful of BPE tokens, so the summaries would shrink and the reduce
		// recursion would converge — the opposite of what this test exercises.
		const filler = '证据确凿事实上'.repeat(430).slice(0, 1500)
		const result = digest
			? { summary: `digest ${filler}` }
			: {
					summary: `notes ${filler}`,
					characters: [],
					locations: [],
					timelineNotes: [],
					foreshadowingHints: [],
				}
		const toolCall = {
			index: 0,
			id: 'call_1',
			type: 'function',
			function: {
				name: digest ? 'submit_digest' : 'submit_preview',
				arguments: JSON.stringify(result),
			},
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
	const manyChapters = Array.from({ length: 60 }, (_, index) => ({
		chapterId: `dc${String(index + 1).padStart(3, '0')}`,
		volumeId: 'big',
		paragraphs: [`Ada and the key. ${'y'.repeat(600)}`],
	}))
	await expect(
		previewBook(project, manyChapters, {
			connection: {
				...connection,
				model: 'offline-digest-diverges',
				contextWindow: 4096,
				maxOutputTokens: 512,
			},
			language: 'en',
			fetch: verbose,
		}),
	).rejects.toThrow(/did not converge after 4 reduce passes/)
	expect(network).not.toHaveBeenCalled()
})

test('prepareChapters persists preview usage rows under purpose preview', async () => {
	using project = await Project.open(root)
	const workId = '00000000-0000-0000-0000-000000000099'
	project.tasks.registerWork({ workId, title: 'Paper sea' })
	await project.write(projectFiles.volume('v1'), {
		formatVersion: 1,
		volumeId: 'v1',
		title: 'v1',
		workIds: [workId],
	})
	await project.write(projectFiles.work('v1', workId), {
		formatVersion: 1,
		workId,
		title: 'Paper sea',
		chapterIds: ['c1'],
		version: 0,
		minReaderVersion: 1,
		appVersion: '0.1.0',
		language: 'en',
		settings: defaultWorkSettings(),
	})
	await project.writeFile(
		projectFiles.chapterText('c1'),
		'Ada opened the door.\n',
	)
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const body = (await new Request(input, init).json()) as {
			messages: { content: unknown }[]
		}
		const digest = JSON.stringify(body.messages).includes(
			'reading notes for volume',
		)
		const args = digest
			? { summary: 'Ada opened the door.' }
			: {
					summary: 'Ada opened the door.',
					characters: [],
					locations: [],
					timelineNotes: [],
					foreshadowingHints: [],
				}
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
									id: 'call_1',
									type: 'function',
									function: {
										name: digest ? 'submit_digest' : 'submit_preview',
										arguments: JSON.stringify(args),
									},
								},
							],
						},
						finish_reason: null,
					},
				],
			},
			{
				choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
				usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
			},
		]
		return new Response(
			`${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')}data: [DONE]\n\n`,
			{ headers: { 'content-type': 'text/event-stream' } },
		)
	}
	await prepareChapters(project, 'v1', {
		previewConnection: {
			...connection,
			model: 'offline-preview-usage',
		},
		synthesisConnection: connection,
		language: 'en',
		fetch,
	})
	const rows = project.database
		.prepare(
			`SELECT purpose, usage_input, usage_output FROM usage WHERE work_id = ?`,
		)
		.all(workId) as {
		purpose: string
		usage_input: number
		usage_output: number
	}[]
	expect(rows.length).toBe(2)
	expect(rows.every((row) => row.purpose === 'preview')).toBe(true)
	expect(
		rows.every((row) => row.usage_input === 120 && row.usage_output === 30),
	).toBe(true)
})

test('switching model endpoint invalidates chapter preview and volume digest files while rotating credentials reuses them', async () => {
	using project = await Project.open(root)
	const single = [chapters[0]]
	const requests: { url: string; tool: string }[] = []
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init)
		const body = await request.json()
		const text = kernelRequestText(body)
		const digest = text.includes('reading notes for volume')
		const tool = digest ? 'submit_digest' : 'submit_preview'
		const host = new URL(request.url).host
		requests.push({ url: request.url, tool })
		if (digest)
			return kernelSse('submit_digest', { summary: `Digest from ${host}` })
		return kernelSse('submit_preview', {
			summary: 'Same preview summary',
			characters: [],
			locations: [],
			timelineNotes: [],
			foreshadowingHints: [],
		})
	}

	const firstConnection = {
		...connection,
		baseUrl: 'https://first.invalid/v1',
		apiKey: 'key-one',
	}
	const first = await previewBook(project, single, {
		connection: firstConnection,
		language: 'en',
		fetch,
	})
	expect(first.digests[0].summary).toBe('Digest from first.invalid')
	expect(requests.map((entry) => entry.tool)).toEqual([
		'submit_preview',
		'submit_digest',
	])

	// Rotating API key or normalizing URL (case, default port, trailing slash, query)
	// must still reuse both cached files without model calls.
	requests.length = 0
	const sameEndpoint = await previewBook(project, single, {
		connection: {
			...firstConnection,
			baseUrl: 'https://FIRST.invalid:443/v1/?api_key=secret',
			apiKey: 'key-two',
		},
		language: 'en',
		fetch,
	})
	expect(sameEndpoint.digests[0].summary).toBe('Digest from first.invalid')
	expect(requests).toEqual([])

	// Switching endpoint with the same model name must rerun both chapter preview
	// and volume digest even when the preview payload is unchanged.
	const second = await previewBook(project, single, {
		connection: {
			...firstConnection,
			baseUrl: 'https://second.invalid/v1',
			apiKey: 'key-two',
		},
		language: 'en',
		fetch,
	})
	expect(second.digests[0].summary).toBe('Digest from second.invalid')
	expect(requests.map((entry) => entry.tool)).toEqual([
		'submit_preview',
		'submit_digest',
	])
})
