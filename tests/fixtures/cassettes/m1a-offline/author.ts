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
		const entity = (name: string, description: string) => ({
			name,
			aliases: [],
			description,
			evidence: paragraphs[index]
				.flatMap((part, position) =>
					part.includes(name) ? [`p000${position + 1}`] : [],
				)
				.slice(0, 2),
		})
		const characters = ['Ada', 'Bo']
			.filter((name) => paragraphs[index].some((part) => part.includes(name)))
			.map((name) => entity(name, `${name} appears in this chapter.`))
		return kernelSse('submit_preview', {
			summary: paragraphs[index].join('\n\n'),
			characters,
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
	const text = kernelRequestText(body)
	const tools: string[] = (body.tools ?? [])
		.map((tool: { function?: { name?: string } }) => tool.function?.name)
		.filter((name: unknown): name is string => typeof name === 'string')

	// Synthesis entity cards: one runAgent loop per entity, answered with a
	// grounded card. Ada's card rewrites her identity differently from the
	// confirmed entry, which is what surfaces as the conflict the gate checks.
	if (tools.includes('submit_entity_card')) {
		const name = /^Entity: (.+) \(/m.exec(text)?.[1] ?? ''
		assert.ok(name, 'entity card request carries the entity line')
		const first = !text.includes('ch0003')
		return kernelSse('submit_entity_card', {
			aliases: [],
			description:
				name === 'Ada'
					? 'Adele, the cartographer who opens the tower.'
					: `${name} appears in this volume.`,
			evidence: [
				{ chapterId: first ? 'ch0001' : 'ch0003', paragraphId: 'p0001' },
			],
			relations: [],
			// Characters dress for the art gate: one attire per volume card.
			// Locations never carry a visual section (verification rejects it).
			...(text.includes('(character,')
				? {
						visual: {
							anchors: [],
							costumes: [{ id: 'travel', description: 'Travel clothes.' }],
						},
					}
				: {}),
		})
	}

	// Importance adjudication: keep every borderline candidate.
	if (tools.includes('submit_importance_verdicts')) {
		const section = text.split('Borderline candidates:\n')[1] ?? ''
		const candidates = [...section.matchAll(/^([\w-]+) \(\w+,/gm)].map(
			(match) => match[1],
		)
		return kernelSse('submit_importance_verdicts', {
			verdicts: candidates.map((id) => ({
				id,
				keep: true,
				reason: 'plot-relevant',
			})),
		})
	}

	// The volume arcs pass: one arc, per-chapter timeline, and the volume's
	// signature glossary term (the key in volume one, the bell in volume two).
	if (tools.includes('submit_volume_arcs')) {
		const first = text.includes('ch0001')
		const chapterIds = [...text.matchAll(/^(ch\d+):/gm)].map(
			(match) => match[1],
		)
		const volumeChapters = [...new Set(chapterIds)].filter((id) =>
			first ? id !== 'ch0003' : id === 'ch0003',
		)
		const chaptersOut = volumeChapters.length
			? volumeChapters
			: [first ? 'ch0001' : 'ch0003']
		return kernelSse('submit_volume_arcs', {
			arcs: [
				{
					id: first ? 'the-key' : 'the-bell',
					title: first ? 'The key' : 'The bell',
					summary: first
						? 'The key opens the tower.'
						: 'Bo hears the submerged bell.',
					firstChapterId: chaptersOut[0],
					lastChapterId: chaptersOut[chaptersOut.length - 1],
				},
			],
			timeline: chaptersOut.map((chapterId) => ({
				id: `event_${chapterId}`,
				chapterId,
				event: `Progress in ${chapterId}`,
			})),
			foreshadowing: [],
			glossary: [
				{
					id: first ? 'key' : 'bell',
					original: first ? 'key' : 'bell',
					written: first ? 'Blue Key' : 'Sunken Bell',
					category: 'item',
					firstSeenChapter: chaptersOut[0],
				},
			],
		})
	}

	throw new Error(
		`Unexpected offline request; finish tools: ${tools.join(', ') || '(none)'}`,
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
			11,
		)
	}
} finally {
	await rm(directory, { recursive: true, force: true })
}
