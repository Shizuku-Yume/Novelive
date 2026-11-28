import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, expect, test, vi } from 'vitest'
import { ArtProduction } from '../../packages/creator/src/pipeline/art'
import { writeChapterScript } from '../../packages/creator/src/pipeline/writing'
import { Project } from '../../packages/creator/src/project'
import { loadPlayerChapter } from '../../packages/creator/src/project/player'
import { productionBible } from '../../packages/creator/src/project/production-worker'
import {
	joinSeries,
	resolveSeries,
} from '../../packages/creator/src/project/series'
import { synthesizeVolume } from '../../packages/creator/src/synthesis'
import { prepareSeries } from '../../packages/creator/src/synthesis/incremental'
import {
	concatenateStyles,
	defaultWorkSettings,
	overlayEntries,
	projectFiles,
} from '../../packages/format/src/model'
import { connection } from '../fixtures/cassettes/m1a-synthesis/fixture'
import { fixtureOptions } from '../fixtures/cassettes/m1b-writer/fixture'
import {
	isDigestRequest,
	isPreviewSegmentRequest,
	kernelFinishTools,
	kernelRequestText,
	kernelSse,
} from '../fixtures/kernel-sse'

const roots: string[] = []
const network = vi.fn(async () => {
	throw new Error('Network forbidden')
})
afterEach(async () => {
	vi.unstubAllGlobals()
	await Promise.all(
		roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
	)
	expect(network).not.toHaveBeenCalled()
})

async function project() {
	vi.stubGlobal('fetch', network)
	const root = await mkdtemp(join(tmpdir(), 'm4-series-'))
	roots.push(root)
	return Project.create(join(root, 'project'), {
		formatVersion: 1,
		seriesId: 'series',
		title: 'Series',
		volumeIds: [],
	})
}
const book = {
	title: 'Volume',
	language: 'en',
	chapters: [{ title: 'Arrival', paragraphs: ['林晓握住星钥。'] }],
}
const character = {
	id: 'lin',
	status: 'confirmed' as const,
	name: 'Lin Xiao',
	originalName: '林晓',
	aliases: [],
	appearance: { description: 'Black hair' },
}
const term = {
	id: 'key',
	status: 'confirmed' as const,
	original: '星钥',
	written: 'Star Key',
	category: 'item',
}
const series = { level: 'series' } as const

function sse(content: unknown) {
	return new Response(
		`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: typeof content === 'string' ? content : JSON.stringify(content) }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
		{ headers: { 'content-type': 'text/event-stream' } },
	)
}

test('whole-entry overlays and CSS follow series, volume, work order, including empty layers', async () => {
	expect(
		overlayEntries(
			[{ id: 'a', nested: { x: 1 } }],
			[{ id: 'a', nested: { y: 2 } }],
		),
	).toEqual([{ id: 'a', nested: { y: 2 } }])
	expect(overlayEntries()).toEqual([])
	expect(concatenateStyles('', 'a', '', 'b')).toBe('a\nb')
	using p = await project()
	const joined = await joinSeries(p, book)
	const scopes = [
		series,
		{ level: 'volume', volumeId: joined.volumeId } as const,
		{
			level: 'work',
			volumeId: joined.volumeId,
			workId: joined.workId,
		} as const,
	]
	expect((await resolveSeries(p, scopes[2])).bible.character).toEqual([])
	for (const [i, scope] of scopes.entries()) {
		await p.write(projectFiles.character(scope, 'lin'), {
			formatVersion: 1,
			entries: [
				i === 0
					? character
					: { id: 'lin', status: 'confirmed', name: `Name ${i}`, aliases: [] },
			],
		})
		await p.write(projectFiles.glossary(scope), {
			formatVersion: 1,
			entries: [{ ...term, written: `Key ${i}` }],
		})
		await p.write(projectFiles.assetRegistry(scope), {
			formatVersion: 1,
			entries: [
				{
					id: 'lin/default/neutral',
					type: 'character',
					status: 'drawn',
					path: `assets/${i}.webp`,
					aliases: [],
				},
			],
		})
		await p.writeFile(projectFiles.styles(scope), `.mark { color: color${i}; }`)
		const resolved = await resolveSeries(p, scopes[2])
		expect(resolved.bible.character[0].name).toBe(
			i ? `Name ${i}` : character.name,
		)
	}
	const effective = await resolveSeries(p, scopes[2])
	expect(effective.bible.character).toEqual([
		{ id: 'lin', status: 'confirmed', name: 'Name 2', aliases: [] },
	])
	expect(effective.bible.glossary[0].written).toBe('Key 2')
	expect(effective.registry.entries[0].path).toBe('assets/2.webp')
	expect(effective.styles).toBe(
		scopes.map((_, i) => `.mark { color: color${i}; }`).join('\n'),
	)
	await p.writeFile(projectFiles.glossary(scopes[2]).path, '{broken')
	await expect(resolveSeries(p, scopes[2])).rejects.toThrow('invalid JSON')
})

test('join appends collision-free sources without modifying shared entries or originals', async () => {
	using p = await project()
	await p.writeFile('source/original.txt', 'old original')
	await p.writeFile('source/chapters/ch1.txt', 'old chapter')
	await p.write(projectFiles.character(series, 'lin'), {
		formatVersion: 1,
		entries: [character],
	})
	await p.write(projectFiles.glossary(series), {
		formatVersion: 1,
		entries: [term],
	})
	await p.write(projectFiles.assetRegistry(series), {
		formatVersion: 1,
		entries: [],
	})
	const files = [
		'source/original.txt',
		'source/chapters/ch1.txt',
		'bible/characters/lin.json',
		'glossary.json',
		'assets/asset-registry.json',
	]
	const before = await Promise.all(files.map((file) => p.readFile(file)))
	const first = await joinSeries(p, {
		...book,
		original: { extension: 'txt', bytes: Buffer.from('new original') },
	})
	const second = await joinSeries(p, book)
	expect(second.volumeId).not.toBe(first.volumeId)
	expect(second.chapterIds[0]).not.toBe(first.chapterIds[0])
	expect((await p.read(projectFiles.series)).volumeIds).toEqual([
		first.volumeId,
		second.volumeId,
	])
	expect(
		await p.readFile(`source/imports/${first.volumeId}/original.txt`),
	).toEqual(Buffer.from('new original'))
	expect(await Promise.all(files.map((file) => p.readFile(file)))).toEqual(
		before,
	)
	await expect(joinSeries(p, { ...book, chapters: [] })).rejects.toThrow(
		'nonempty chapters',
	)
	expect((await p.read(projectFiles.series)).volumeIds).toHaveLength(2)
})

test('overlapping joins across project handles preserve both volumes and a rejected join does not block the next', async () => {
	using p = await project()
	using other = await Project.open(p.root)
	const results = await Promise.allSettled([
		joinSeries(p, { ...book, title: 'First' }),
		joinSeries(other, { ...book, chapters: [] }),
		joinSeries(other, { ...book, title: 'Second' }),
	])
	const [first, rejected, second] = results
	expect(rejected.status).toBe('rejected')
	if (first.status !== 'fulfilled' || second.status !== 'fulfilled')
		throw new Error('Valid joins failed')
	expect((await p.read(projectFiles.series)).volumeIds).toEqual([
		first.value.volumeId,
		second.value.volumeId,
	])
	for (const result of [first.value, second.value]) {
		expect(
			(await p.read(projectFiles.volume(result.volumeId))).workIds,
		).toEqual([result.workId])
		expect(
			(await p.read(projectFiles.work(result.volumeId, result.workId)))
				.chapterIds,
		).toEqual(result.chapterIds)
		expect(
			(
				await p.readFile(projectFiles.chapterText(result.chapterIds[0]))
			).toString(),
		).toContain(book.chapters[0].paragraphs[0])
	}
})

test('volume two art reuses a drawn series character and writer uses target language and canonical names', async () => {
	using p = await project()
	const first = await joinSeries(p, book)
	const second = await joinSeries(p, book)
	await p.write(projectFiles.character(series, 'lin'), {
		formatVersion: 1,
		entries: [character],
	})
	await p.write(projectFiles.glossary(series), {
		formatVersion: 1,
		entries: [term],
	})
	const asset = {
		id: 'lin/default/neutral',
		type: 'character' as const,
		path: 'assets/lin.webp',
		status: 'drawn' as const,
		aliases: [],
	}
	const { bible, art } = await productionBible(
		p,
		second.volumeId,
		second.workId,
	)
	const imageFetch = vi.fn<typeof fetch>(async () => {
		throw new Error('Unexpected image request')
	})
	const artOptions = {
		main: connection,
		fast: connection,
		visual: connection,
		image: {
			baseUrl: 'https://relay.invalid/v1',
			apiKey: 'offline',
			model: 'fixture-image',
			concurrency: 1,
			retries: 0,
			quality: 'low' as const,
			nativeMaxEdge: 1536 as const,
			postProcess: 'off' as const,
			upscaleTier: 'anime' as const,
		},
		replay: { mode: 'strict' as const, fetch: imageFetch },
	}
	const firstService = new ArtProduction(p, {
		...artOptions,
		readScope: {
			level: 'work',
			volumeId: first.volumeId,
			workId: first.workId,
		},
	})
	await firstService.register(
		[{ id: asset.id, kind: 'character', description: 'Lin' }],
		art,
	)
	await p.writeFile(
		'source/portrait.webp',
		Buffer.from('existing character pixels'),
	)
	await firstService.adopt(asset.id, 'source/portrait.webp')
	const service = new ArtProduction(p, {
		...artOptions,
		readScope: {
			level: 'work',
			volumeId: second.volumeId,
			workId: second.workId,
		},
	})
	const jobs = await service.register(
		[{ id: asset.id, kind: 'character', description: 'Lin' }],
		art,
		undefined,
		undefined,
		async ({ jobs }) => {
			expect(jobs.map((job) => job.assetId)).toEqual([asset.id])
		},
	)
	for (const job of jobs)
		expect(await service.draw(job, art)).toEqual({ status: 'drawn' })
	expect((await service.registry()).entries[0].status).toBe('drawn')
	expect(imageFetch).not.toHaveBeenCalled()
	// The kernel-era writer is a two-step agent flow (spec §4.3): chapter.plan
	// then scene.write, both structured tool-calling runs. The responder keys
	// on the finish tools declared per request; the second writer turn already
	// carries the check_nvs tool result and submits the scene.
	const nvs =
		'scene Arrival\nsource p0001-p0001\n\nlin: Lin Xiao held the Star Key.'
	const requests: string[] = []
	const toolCalls = (
		body: unknown,
	): { tools: string[]; toolResults: number; text: string } => {
		const typed = body as {
			tools?: { function?: { name?: string } }[]
			messages?: { role?: string; content?: unknown }[]
		}
		return {
			tools: (typed.tools ?? [])
				.map((tool) => tool.function?.name)
				.filter((name): name is string => typeof name === 'string'),
			toolResults: (typed.messages ?? []).filter(({ role }) => role === 'tool')
				.length,
			text: JSON.stringify(typed.messages),
		}
	}
	const synthetic: typeof fetch = async (input, init) => {
		const body = await new Request(input, init).json()
		const { tools, toolResults } = toolCalls(body)
		requests.push(JSON.stringify(body.messages))
		if (tools.includes('submit_plan'))
			return kernelSse('submit_plan', {
				scenes: [
					{
						title: 'Arrival',
						from: 'p0001',
						to: 'p0001',
						cast: ['lin'],
						beats: ['Lin Xiao holds the Star Key'],
						targetLines: 1,
					},
				],
			})
		if (tools.includes('submit_scene')) {
			if (toolResults === 0) return kernelSse('check_nvs', { nvs })
			return kernelSse('submit_scene', { nvs, proposedMarks: [] })
		}
		throw new Error(`Unexpected writer request tools: ${tools.join(',')}`)
	}
	const options = fixtureOptions(synthetic)
	options.script.speakers = ['lin']
	const result = await writeChapterScript(
		{
			workId: second.workId,
			chapterId: second.chapterIds[0],
			language: 'en',
			paragraphs: [{ id: 'p0001', text: book.chapters[0].paragraphs[0] }],
			contextPack: {
				chapterId: second.chapterIds[0],
				characters: {
					voice: bible.character.map((entry) => ({
						characterId: entry.id,
						name: entry.name,
						...(entry.originalName && entry.originalName !== entry.name
							? { originalName: entry.originalName }
							: {}),
						samples: [],
					})),
					visual: [],
				},
				relations: [],
				terms: [{ original: '星钥', written: 'Star Key' }],
				locations: [],
				rules: { requirements: '', work: [], chapter: [] },
			},
			settings: defaultWorkSettings(),
			proposeMarks: false,
			preset: { style: '', constraints: '', replacements: [] },
		},
		options,
	)
	expect(requests.join('\n')).toContain('target language en')
	expect(requests.join('\n')).toContain('林晓 → Lin Xiao (ID: lin)')
	expect(requests.join('\n')).toContain('星钥 → Star Key')
	expect(result.scenes).toHaveLength(1)
	expect(result.ok).toBe(true)
})

test('incremental preparation reports volume one before later work, passes digests and effective Bible, and resumes', async () => {
	using p = await project()
	const first = await joinSeries(p, book)
	const second = await joinSeries(p, {
		...book,
		chapters: [{ title: 'Return', paragraphs: ['林晓在后卷抵达塔下。'] }],
	})
	await p.write(projectFiles.character(series, 'lin'), {
		formatVersion: 1,
		entries: [{ ...character, aliases: ['林晓'] }],
	})
	await p.write(
		projectFiles.character(
			{ level: 'work', volumeId: second.volumeId, workId: second.workId },
			'lin',
		),
		{
			formatVersion: 1,
			entries: [{ ...character, name: 'Volume Two Lin', aliases: ['林晓'] }],
		},
	)
	const ready: string[] = []
	const firstReady = Promise.withResolvers<void>()
	const enteredSecond = Promise.withResolvers<void>()
	const release = Promise.withResolvers<void>()
	const requests: string[] = []
	const cards: string[] = []
	const arcs: string[] = []
	const synthetic: typeof fetch = async (input, init) => {
		const body = await new Request(input, init).json()
		const prompt = kernelRequestText(body)
		const tools = kernelFinishTools(body)
		requests.push(prompt)
		if (isPreviewSegmentRequest(body)) {
			if (prompt.includes('后卷')) {
				enteredSecond.resolve()
				await release.promise
			}
			return kernelSse('submit_preview', {
				summary: 'Arrival',
				characters: [
					{
						name: '林晓',
						aliases: ['Lin Xiao'],
						description: 'Traveler',
						evidence: ['p0001'],
					},
				],
				locations: [],
				timelineNotes: [],
				foreshadowingHints: [],
			})
		}
		if (isDigestRequest(body))
			return kernelSse('submit_digest', { summary: 'Earlier arrival digest' })
		if (tools.includes('submit_entity_card')) {
			cards.push(prompt)
			const chapterId = prompt.includes(second.chapterIds[0])
				? second.chapterIds[0]
				: first.chapterIds[0]
			return kernelSse('submit_entity_card', {
				aliases: ['林晓'],
				description: 'Traveler.',
				evidence: [{ chapterId, paragraphId: 'p0001' }],
				relations: [],
			})
		}
		if (tools.includes('submit_volume_arcs')) {
			arcs.push(prompt)
			const chapterId = prompt.includes(second.chapterIds[0])
				? second.chapterIds[0]
				: first.chapterIds[0]
			return kernelSse('submit_volume_arcs', {
				arcs: [
					{
						id: 'arrival_arc',
						title: 'Arrival',
						summary: 'Arrived.',
						firstChapterId: chapterId,
						lastChapterId: chapterId,
					},
				],
				timeline: [
					{
						id: 'arrived',
						chapterId,
						event: 'Arrived',
					},
				],
				foreshadowing: [],
				glossary: [],
			})
		}
		throw new Error(`Unexpected request tools: ${tools.join(',')}`)
	}
	const options = {
		previewConnection: connection,
		synthesisConnection: connection,
		language: 'en',
		fetch: synthetic,
		onReady: (id: string) => {
			ready.push(id)
			if (id === first.volumeId) firstReady.resolve()
		},
	}
	const running = prepareSeries(p, options)
	await Promise.all([enteredSecond.promise, firstReady.promise])
	expect(ready).toEqual([first.volumeId])
	release.resolve()
	await running
	expect(ready).toEqual([first.volumeId, second.volumeId])
	const laterCard = cards.find((prompt) =>
		prompt.includes(second.chapterIds[0]),
	)
	const laterArcs = arcs.find((prompt) => prompt.includes(second.chapterIds[0]))
	expect(laterArcs).toContain('Earlier volume digests')
	expect(laterArcs).toContain('Earlier arrival digest')
	expect(laterCard).toContain('Volume Two Lin')
	const count = requests.length
	await prepareSeries(p, { ...options, onReady: undefined })
	expect(requests).toHaveLength(count)
})
test('art registration persists local entries without freezing inherited rows', async () => {
	using p = await project()
	const joined = await joinSeries(p, book)
	const scope = {
		level: 'work',
		volumeId: joined.volumeId,
		workId: joined.workId,
	} as const
	await p.write(projectFiles.assetRegistry(series), {
		formatVersion: 1,
		entries: [
			{
				id: 'room/day',
				type: 'location',
				path: 'assets/room.webp',
				status: 'drawn',
				aliases: [],
			},
		],
	})
	const { art } = await productionBible(p, joined.volumeId, joined.workId)
	const service = new ArtProduction(p, {
		scope,
		main: connection,
		fast: connection,
		visual: connection,
		image: {
			baseUrl: 'https://relay.invalid/v1',
			apiKey: 'offline',
			model: 'fixture-image',
			concurrency: 1,
			retries: 0,
			quality: 'low',
			nativeMaxEdge: 1536,
			postProcess: 'off',
			upscaleTier: 'anime',
		},
	})
	await service.register(
		[{ id: 'cg-local', kind: 'cg', description: 'Local scene' }],
		art,
	)
	expect(
		(await p.read(projectFiles.assetRegistry(scope))).entries.map(
			({ id }) => id,
		),
	).toEqual(['cg-local'])
	await p.write(projectFiles.assetRegistry(series), {
		formatVersion: 1,
		entries: [
			{
				id: 'room/day',
				type: 'location',
				path: 'assets/updated.webp',
				status: 'drawn',
				aliases: [],
			},
		],
	})
	expect(
		(await service.registry()).entries.find(({ id }) => id === 'room/day')
			?.path,
	).toBe('assets/updated.webp')
})

test('synthesis repairs invalid relation targets via verify and never publishes work-only relation references to series', async () => {
	using p = await project()
	const joined = await joinSeries(p, book)
	const scope = {
		level: 'work',
		volumeId: joined.volumeId,
		workId: joined.workId,
	} as const
	await p.write(projectFiles.character(series, 'lin'), {
		formatVersion: 1,
		entries: [{ ...character, status: 'candidate', aliases: ['林晓'] }],
	})
	await p.write(projectFiles.character(scope, 'guest'), {
		formatVersion: 1,
		entries: [{ ...character, id: 'guest', name: 'Guest', aliases: ['来客'] }],
	})
	const chapterId = joined.chapterIds[0]
	await p.write(projectFiles.preview(chapterId), {
		formatVersion: 1,
		chapterId,
		summary: 'They meet.',
		characters: [
			{
				name: '林晓',
				aliases: ['Lin Xiao'],
				description: 'Protagonist',
				paragraphIds: ['p0001'],
			},
			{
				name: 'Guest',
				aliases: ['来客'],
				description: 'Work-only guest',
				paragraphIds: ['p0001'],
			},
		],
		locations: [],
		timelineNotes: [],
		foreshadowingHints: [],
	})
	const prompts: string[] = []
	let linCalls = 0
	const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
		const body = await new Request(input, init).json()
		const prompt = kernelRequestText(body)
		const tools = kernelFinishTools(body)
		prompts.push(prompt)
		if (tools.includes('submit_entity_card')) {
			if (prompt.includes('(character, id lin)')) {
				linCalls++
				if (linCalls === 1) {
					return kernelSse('submit_entity_card', {
						aliases: ['林晓'],
						description: 'Protagonist.',
						evidence: [{ chapterId, paragraphId: 'p0001' }],
						relations: [
							{
								targetId: 'missing-id',
								targetName: 'Missing',
								description: 'Invalid target',
								evidence: [{ chapterId, paragraphId: 'p0001' }],
							},
						],
					})
				}
				return kernelSse('submit_entity_card', {
					aliases: ['林晓'],
					description: 'Protagonist.',
					evidence: [{ chapterId, paragraphId: 'p0001' }],
					relations: [
						{
							targetId: 'guest',
							targetName: 'Guest',
							description: 'Friends',
							evidence: [{ chapterId, paragraphId: 'p0001' }],
						},
					],
				})
			}
			return kernelSse('submit_entity_card', {
				aliases: ['来客'],
				description: 'Work-only guest.',
				evidence: [{ chapterId, paragraphId: 'p0001' }],
				relations: [],
			})
		}
		if (tools.includes('submit_volume_arcs')) {
			return kernelSse('submit_volume_arcs', {
				arcs: [
					{
						id: 'meeting_arc',
						title: 'Meeting',
						summary: 'They meet.',
						firstChapterId: chapterId,
						lastChapterId: chapterId,
					},
				],
				timeline: [{ id: 'meeting', chapterId, event: 'They meet.' }],
				foreshadowing: [],
				glossary: [],
			})
		}
		throw new Error(`Unexpected request tools: ${tools.join(',')}`)
	})
	const result = await synthesizeVolume(p, joined.volumeId, [chapterId], {
		connection,
		scope,
		language: 'en',
		incremental: true,
		fetch,
	})
	expect(linCalls).toBe(2)
	expect(
		prompts.some((prompt) => prompt.includes('is not in the entity roster')),
	).toBe(true)
	expect(result.biblePatch.some(({ kind }) => kind === 'relation')).toBe(false)
	expect(result.failures).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				entityId: 'guest',
				status: 'filtered',
			}),
		]),
	)
	expect(result.conflicts).toEqual([])
})

test('production updates the effective asset and style owners without hiding artwork from playback', async () => {
	using p = await project()
	const joined = await joinSeries(p, book)
	const scope = {
		level: 'work',
		volumeId: joined.volumeId,
		workId: joined.workId,
	} as const
	const baseStyle = {
		id: 'style',
		status: 'confirmed' as const,
		description: 'Series style',
	}
	const workStyle = {
		id: 'style',
		status: 'candidate' as const,
		description: 'Work style',
	}
	await p.write(projectFiles.style(series), {
		formatVersion: 1,
		entries: [baseStyle],
	})
	await p.write(projectFiles.style(scope), {
		formatVersion: 1,
		entries: [workStyle],
	})
	const asset = {
		id: 'room/day',
		type: 'location' as const,
		path: 'assets/work-room.webp',
		status: 'pending' as const,
		aliases: [],
	}
	await p.write(projectFiles.assetRegistry(scope), {
		formatVersion: 1,
		entries: [asset],
	})
	const pixels = await sharp({
		create: { width: 8, height: 8, channels: 3, background: '#223344' },
	})
		.webp()
		.toBuffer()
	await p.writeFile(asset.path, pixels)
	await p.writeFile('source/visual.webp', pixels)
	const { art } = await productionBible(p, joined.volumeId, joined.workId)
	const service = new ArtProduction(p, {
		readScope: scope,
		resolution: '2K',
		main: connection,
		fast: connection,
		visual: connection,
		image: {
			baseUrl: 'https://relay.invalid/v1',
			apiKey: 'offline',
			model: 'fixture-image',
			concurrency: 1,
			retries: 0,
			quality: 'low',
			nativeMaxEdge: 1536,
			postProcess: 'off',
			upscaleTier: 'anime',
		},
	})
	const jobs = await service.register(
		[{ id: asset.id, kind: 'location', description: 'A room' }],
		art,
	)
	await service.draw(jobs[0], art)
	expect(
		(await p.read(projectFiles.assetRegistry(scope))).entries[0].status,
	).toBe('drawn')
	const ref = {
		volumeId: joined.volumeId,
		workId: joined.workId,
		chapterId: joined.chapterIds[0],
	}
	const chapter = projectFiles.chapter(ref)
	await p.write(chapter, { ...(await p.read(chapter)), sceneIds: ['aaaabbbb'] })
	await p.writeFile(
		projectFiles.scene(ref, 'aaaabbbb'),
		'scene Arrival\nsource p0001\n@bg room/day\n: A room.\n',
	)
	const playback = await loadPlayerChapter(
		p.root,
		joined.workId,
		join(p.root, 'cache'),
	)
	expect(playback.registry.entries[0].status).toBe('drawn')
	expect(playback.registry.entries[0].path).not.toContain('unavailable')
	await service.confirmVisual(
		art.style,
		{
			mainVisuals: [{ id: 'main', cachePath: 'source/visual.webp' }],
			supplemental: [],
			characters: [],
		},
		{ mainVisualId: 'main', supplementalIds: [], characters: [] },
	)
	expect((await p.read(projectFiles.style(series))).entries).toEqual([
		baseStyle,
	])
	const confirmedStyle = (await p.read(projectFiles.style(scope))).entries[0]
	expect(confirmedStyle.status).toBe('confirmed')
	expect(confirmedStyle.description).toBe('Work style')
	expect(confirmedStyle.references?.[0].path).toContain(
		`volumes/${joined.volumeId}/works/${joined.workId}/`,
	)
})

test('visual candidate caches follow style ownership and remain shared for series styles', async () => {
	using p = await project()
	const works = [await joinSeries(p, book)]
	works.push(await joinSeries(p, book), await joinSeries(p, book))
	const workScope = (work: (typeof works)[number]) =>
		({ level: 'work', volumeId: work.volumeId, workId: work.workId }) as const
	const style = {
		id: 's',
		status: 'confirmed' as const,
		description: 'Series style',
	}
	await p.write(projectFiles.style(series), {
		formatVersion: 1,
		entries: [style],
	})
	await p.write(projectFiles.style(workScope(works[0])), {
		formatVersion: 1,
		entries: [{ ...style, description: 'Work A style' }],
	})
	const prefix = projectFiles
		.style(workScope(works[0]))
		.path.replace('bible/style.json', '')
	for (const i of [1, 2, 3]) {
		await p.writeFile(
			`candidates/style/visual-${i}.webp`,
			Buffer.from('series candidate'),
		)
		await p.writeFile(
			`${prefix}candidates/style/visual-${i}.webp`,
			Buffer.from('work A candidate'),
		)
	}
	const pools = []
	for (const work of works) {
		const { art } = await productionBible(p, work.volumeId, work.workId)
		const service = new ArtProduction(p, {
			readScope: workScope(work),
			resolution: '2K',
			main: connection,
			fast: connection,
			visual: connection,
			image: {
				baseUrl: 'https://relay.invalid/v1',
				apiKey: 'offline',
				model: 'fixture-image',
				concurrency: 1,
				retries: 0,
				quality: 'low',
				nativeMaxEdge: 1536,
				postProcess: 'off',
				upscaleTier: 'anime',
			},
		})
		pools.push(await service.candidates(art, work.chapterIds))
	}
	expect(pools[0].mainVisuals.map(({ cachePath }) => cachePath)).toEqual(
		[1, 2, 3].map((i) => `${prefix}candidates/style/visual-${i}.webp`),
	)
	expect(pools[1].mainVisuals).toEqual(pools[2].mainVisuals)
	for (const { cachePath } of pools[0].mainVisuals)
		expect((await p.readFile(cachePath)).toString()).toBe('work A candidate')
	for (const { cachePath } of pools[1].mainVisuals)
		expect((await p.readFile(cachePath)).toString()).toBe('series candidate')
})
