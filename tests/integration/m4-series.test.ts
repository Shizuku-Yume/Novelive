import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, expect, test, vi } from 'vitest'
import { createConfigStore } from '../../packages/creator/src/config'
import type { WizardReport } from '../../packages/creator/src/import/wizard'
import { ArtProduction } from '../../packages/creator/src/pipeline/art'
import { createArtContext } from '../../packages/creator/src/pipeline/art/production'
import { drawCostumeBatch } from '../../packages/creator/src/pipeline/art/visual-workbench'
import { writeChapterScript } from '../../packages/creator/src/pipeline/writing'
import { Project } from '../../packages/creator/src/project'
import { loadPlayerChapter } from '../../packages/creator/src/project/player'
import { createProduction } from '../../packages/creator/src/project/production'
import { productionBible } from '../../packages/creator/src/project/production-worker'
import {
	joinSeriesVolumes,
	resolveBible,
	resolveRegistry,
} from '../../packages/creator/src/project/series'
import { registerCards } from '../../packages/creator/src/project/visual-workbench'
import { synthesizeVolume } from '../../packages/creator/src/synthesis'
import { prepareSeries } from '../../packages/creator/src/synthesis/incremental'
import {
	defaultWorkSettings,
	overlayEntries,
	projectFiles,
} from '../../packages/format/src/model'
import { connection } from '../fixtures/cassettes/m1a-synthesis/fixture'
import { configuration } from '../fixtures/cassettes/m1b-gate/fixture'
import { fixtureOptions } from '../fixtures/cassettes/m1b-writer/fixture'
import {
	isDigestRequest,
	isPreviewSegmentRequest,
	kernelFinishTools,
	kernelRequestText,
	kernelSse,
} from '../fixtures/kernel-sse'
import { tempdir } from '../fixtures/tempdir'
import { createTestCipher } from '../fixtures/test-cipher'

async function joinSeries(
	p: Project,
	book: Parameters<typeof joinSeriesVolumes>[1][number],
) {
	const [volume] = await joinSeriesVolumes(p, [book])
	return volume
}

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
	const root = await tempdir('m4-series-')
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

test('whole-entry overlays follow series, volume, work order, including empty layers', async () => {
	expect(
		overlayEntries(
			[{ id: 'a', nested: { x: 1 } }],
			[{ id: 'a', nested: { y: 2 } }],
		),
	).toEqual([{ id: 'a', nested: { y: 2 } }])
	expect(overlayEntries()).toEqual([])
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
	expect((await resolveBible(p, scopes[2])).character).toEqual([])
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
		const resolved = await resolveBible(p, scopes[2])
		expect(resolved.character[0].name).toBe(i ? `Name ${i}` : character.name)
	}
	const effective = await resolveBible(p, scopes[2])
	expect(effective.character).toEqual([
		{ id: 'lin', status: 'confirmed', name: 'Name 2', aliases: [] },
	])
	expect(effective.glossary[0].written).toBe('Key 2')
	expect((await resolveRegistry(p, scopes[2])).entries[0].path).toBe(
		'assets/2.webp',
	)
	await p.writeFile(projectFiles.glossary(scopes[2]).path, '{broken')
	await expect(resolveBible(p, scopes[2])).rejects.toThrow('invalid JSON')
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
			model: 'offline-image',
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
			model: 'offline-image',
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
	// 系列级没有画风条目（新系列首作）：productionBible 的 approved 解析
	// 现在优先系列级 confirmed 条目（系列继承语义）——若留一个无参考图的
	// 系列 confirmed 占位，被确认的将是系列条目而不是本作候选，测试前提
	// 就不成立。首作现实即系列无条目，候选确认后继承写进系列才是被测行为。
	const workStyle = {
		id: 'style',
		status: 'candidate' as const,
		description: 'Work style',
	}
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
			model: 'offline-image',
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
	// 工作台流程的画风定稿（session.finalizeCard → confirmSeriesStyleReferences，
	// 取代确认点 1 的 service.confirmVisual）：条目在产权层级转 confirmed——
	// 作品级候选条目的确认写回作品级 style.json；参考图不再是重画的拷贝，
	// 创作者供图/既有引用原样保留（validateStyleReferences 只按文件存在性
	// 过滤）。系列级还没有带参考图的确认画风时，定稿条目同步写进系列
	// bible——后续作品直接继承（沿用 confirmSeriesVisual 的语义）。
	// 作品级候选条目带上参考图（文件已在上文写盘）：定稿照原样保留引用。
	await p.write(projectFiles.style(scope), {
		formatVersion: 1,
		entries: [
			{
				...workStyle,
				references: [
					{ path: 'source/visual.webp', description: '创作者提供的画风参考' },
				],
			},
		],
	})
	const profile = join(p.root, '..', 'profile-style-confirm')
	const config = createConfigStore(profile, createTestCipher(), true)
	await config.update(configuration)
	// 工作台定稿的副作用（task 06）：画风定稿画一张主视觉（spec：作品
	// 主色与书库封面），这部无角色 fixture 的首批补画短路为零——出图
	// 走 live image 端点（createProduction 第三参 undefined 即不重放），
	// 用真实字节应答并计数；afterEach 的 network 禁令管其他一切请求。
	const imageBytes = await sharp({
		create: { width: 64, height: 64, channels: 3, background: '#a8572f' },
	})
		.png()
		.toBuffer()
	const imageFetch = vi.fn<typeof fetch>(async (input, init) => {
		const request = new Request(input, init)
		if (request.url.includes('/images/'))
			return Response.json({
				data: [{ b64_json: imageBytes.toString('base64') }],
			})
		// 主视觉是完整的 paint 管线：先跑 visual 模型的 submit_image_slots
		// 文本run（构图槽位），再跑 submit_visual_audit 审核，最后才到图像
		// 端点——文本模型走同一 strict 回放 fetch，按收尾工具应答。
		const body = await request
			.clone()
			.json()
			.catch(() => undefined)
		if (body && typeof body === 'object' && 'messages' in body) {
			const tools = kernelFinishTools(body)
			if (tools.includes('submit_image_slots'))
				return kernelSse('submit_image_slots', {
					subject: 'A riverside room at dusk.',
					pose: 'empty',
					camera: 'wide',
					lighting: 'warm lantern light',
					mood: 'calm',
				})
			if (tools.includes('submit_visual_audit'))
				return kernelSse('submit_visual_audit', {
					identity: 1,
					anchors: 1,
					description: 1,
					style: 1,
					artifacts: 1,
					styleItems: {
						lineWeight: { pass: true, reason: '线条粗细与参考一致。' },
						skin: { pass: true, reason: '肤色与参考一致。' },
						shadowDepth: { pass: true, reason: '暗部深浅与参考一致。' },
						fragmentTexture: { pass: true, reason: '没有参考之外的碎纹理。' },
					},
					failedChecks: [],
					feedback: '',
				})
		}
		throw new Error(`Unexpected request: ${request.url}`)
	})
	const host = createProduction(
		profile,
		config,
		{ mode: 'strict', fetch: imageFetch },
		() => {},
		() => {},
	)
	try {
		await host.remember(joined.workId, p.root)
		const session = await host.get(joined.workId)
		// confirmSeriesStyleReferences 现读 import-report（创作者供图来源）——
		// 本作不是导入来的，补一份最小空报告：无供图、无插图，结构为空。
		// import-report 的持久 schema 是 open 的（向导期附加字段写进同一文档，
		// WizardReport 才是全貌类型）；写入端类型只声明 schema 三件套，字面量
		// 先按 WizardReport 组好再写——结构与参考空即「无供图、无插图」。
		const emptyReport: WizardReport = {
			formatVersion: 1,
			volumeSuggestions: [],
			structure: { volumes: [], findings: [] },
			references: [],
		}
		await p.write(projectFiles.importReport, emptyReport)
		// 会话定稿只校验工作台卡存在——准备阶段注册是正常路径，这里直接登记
		// （visual_card 外键依赖 work 行，会话打开已落行，登记必须在打开后）。
		registerCards(p, joined.workId, [{ cardId: 'style', kind: 'style' }])
		await session.finalizeCard({ workId: joined.workId, cardId: 'style' })
	} finally {
		await host.close()
	}
	// 定稿的主视觉副作用按契约 §3 非阻塞：这个 fixture 的制作会话解析
	// 真实配置模型（不是 fixture 的罐装 connection），paint 管线的文本
	// 调用没有脚本化传输——画图以 strict 回放缺失告终（只打日志），
	// 定稿本身照常完成。被测对象是产权写入，主视觉的端到端覆盖在
	// visual-workbench-scheduling 的专项测试里（脚本化全管线）。
	expect(imageFetch).not.toHaveBeenCalled()
	// 产权层级：作品级候选条目确认后写回作品级文件，参考图路径原样保留。
	const confirmedStyle = (await p.read(projectFiles.style(scope))).entries[0]
	expect(confirmedStyle.status).toBe('confirmed')
	expect(confirmedStyle.description).toBe('Work style')
	expect(confirmedStyle.references).toEqual([
		{ path: 'source/visual.webp', description: '创作者提供的画风参考' },
	])
	// 系列继承：系列级尚无确认画风（approvedVisual 为空）——定稿条目
	// 同步写进系列 bible，后续作品继承的是带参考图的确认画风。
	// 这是「系列级还没有确认画风时同步写进系列」的诚实终态。
	const seriesEntries = (await p.read(projectFiles.style(series))).entries
	expect(seriesEntries).toHaveLength(1)
	expect(seriesEntries[0]).toMatchObject({
		id: 'style',
		status: 'confirmed',
		description: 'Work style',
	})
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
	// 工作台流程的造型候选批次（pipeline/art/visual-workbench.ts）按画风条目
	// 的所有者层级解析缓存路径——与确认点 1 时代 candidates() 同一语义：
	// 作品级画风在自己 volumes/ 前缀下，系列级画风共享系列根下的 candidates/。
	// 批次的路径解析是确定性的（costume-1..count），文件存在性检查使已落盘
	// 的候选直接复用——预写候选文件后批次零出图，解析出的路径即被测行为。
	const character = {
		id: 'ada',
		status: 'confirmed' as const,
		name: 'Ada',
		aliases: [],
		costumes: [{ id: 'uniform', description: '蓝色制服' }],
	}
	const costume = character.costumes[0]
	const prefix = projectFiles
		.style(workScope(works[0]))
		.path.replace('bible/style.json', '')
	const candidatePath = (i: number) =>
		`candidates/characters/ada/uniform/costume-${i}.webp`
	for (const i of [1, 2, 3]) {
		await p.writeFile(candidatePath(i), Buffer.from('series candidate'))
		await p.writeFile(
			`${prefix}${candidatePath(i)}`,
			Buffer.from('work A candidate'),
		)
	}
	const imageConfig = {
		baseUrl: 'https://relay.invalid/v1',
		apiKey: 'offline',
		model: 'offline-image',
		concurrency: 1,
		retries: 0,
		quality: 'low',
		nativeMaxEdge: 1536,
		postProcess: 'off',
		upscaleTier: 'anime',
	} as const
	const batches = []
	for (const work of works) {
		const { art } = await productionBible(p, work.volumeId, work.workId)
		// productionBible 不带本测试手写的角色（它不在设定集文件里）——
		// 批次只关心画风与调用侧角色，按产权读出的画风 scope 才是关键输入。
		const ctx = createArtContext(p, {
			readScope: workScope(work),
			resolution: '2K',
			main: connection,
			fast: connection,
			visual: connection,
			image: imageConfig,
		})
		batches.push(
			await drawCostumeBatch(
				ctx,
				{ ...art, characters: [character] },
				character,
				costume,
			),
		)
	}
	// 作品 A 的画风条目是作品级覆盖：候选解析在 volumes/ 前缀下，读到的是
	// 作品 A 自己的候选文件；作品 B/C 读系列级同一画风，解析到系列根下的
	// 共享 candidates/——三个作品的同一组造型候选路径各自遵循画风产权。
	expect(batches[0].candidates.map(({ cachePath }) => cachePath)).toEqual(
		[1, 2, 3].map((i) => `${prefix}${candidatePath(i)}`),
	)
	expect(batches[1].candidates).toEqual(batches[2].candidates)
	expect(batches[1].candidates.map(({ cachePath }) => cachePath)).toEqual(
		[1, 2, 3].map((i) => candidatePath(i)),
	)
	for (const { cachePath } of batches[0].candidates)
		expect((await p.readFile(cachePath)).toString()).toBe('work A candidate')
	for (const { cachePath } of batches[1].candidates)
		expect((await p.readFile(cachePath)).toString()).toBe('series candidate')
	// 文件存在性检查使三批全部零出图复用——failed 为零即没有一张重画。
	for (const batch of batches) expect(batch.failed).toBe(0)
})
