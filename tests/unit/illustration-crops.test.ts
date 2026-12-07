import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectFiles } from '@novelive/format/model'
import {
	TextReader,
	Uint8ArrayReader,
	Uint8ArrayWriter,
	ZipWriter,
} from '@zip.js/zip.js'
import sharp from 'sharp'
import { afterEach, expect, test, vi } from 'vitest'
import { createConfigStore } from '../../packages/creator/src/config'
import {
	classifyVisualIdeaUpload,
	classifyVisualIdeaUploads,
	importFileProject,
	reviseTxtProject,
} from '../../packages/creator/src/import/wizard'
import {
	cropIllustrationCharacters,
	gridSubmissionToPixels,
	ILLUSTRATION_CROPS_INDEX_PATH,
	type IllustrationCropIndex,
	type IllustrationCropInput,
	knownCharacterRoster,
	MIN_CROP_CONFIDENCE,
	readIllustrationCropIndex,
} from '../../packages/creator/src/import/wizard/illustration-crops'
import { Project } from '../../packages/creator/src/project'
import { createProduction } from '../../packages/creator/src/project/production'
import { readWorkbenchState } from '../../packages/creator/src/project/visual-workbench'
import { configuration } from '../fixtures/cassettes/m1b-gate/fixture'
import {
	isDigestRequest,
	isPreviewSegmentRequest,
	kernelRequest,
	kernelRequestText,
	kernelSse,
} from '../fixtures/kernel-sse'
import {
	cropBible,
	cropCharacterIds,
	cropConnection,
	cropFixtureDirectory,
	cropFixtureImages,
	cropFixtureVerdicts,
	cropRosterText,
} from '../fixtures/source/illustration-crops/index'
import { createTestCipher } from '../fixtures/test-cipher'

// The crop pass speaks openai-completions SSE with a finish-tool call,
// exactly like the screening tests: fabricating it locally exercises the
// real kernel, journal, and wire parsing without any network.
function cropSSE(verdict: object) {
	const toolDelta = {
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
								name: 'submit_crops',
								arguments: JSON.stringify(verdict),
							},
						},
					],
				},
				finish_reason: null,
			},
		],
	}
	const finishDelta = {
		choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
		usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
	}
	return `data: ${JSON.stringify(toolDelta)}\n\ndata: ${JSON.stringify(finishDelta)}\n\ndata: [DONE]\n\n`
}

const directories: string[] = []
afterEach(async () => {
	vi.unstubAllEnvs()
	for (const directory of directories.splice(0))
		await rm(directory, { recursive: true, force: true })
})

async function cropProject() {
	const base = await mkdtemp(join(tmpdir(), 'novelive-crops-test-'))
	directories.push(base)
	const root = join(base, 'project')
	const project = await Project.create(root, {
		formatVersion: 1,
		seriesId: 'series',
		title: 'Fixture',
		volumeIds: [],
	})
	return { project, root }
}

async function recordFetch(verdicts: Record<string, object>) {
	const directory = await mkdtemp(join(tmpdir(), 'novelive-crops-rec-'))
	directories.push(directory)
	const fetch = (async (_input: unknown, init?: RequestInit) => {
		const body = typeof init?.body === 'string' ? init.body : ''
		// Concatenated user-message text parts of the request: where the
		// per-illustration context line (`Illustration: <id>`) lives.
		const text = JSON.parse(body)
			.messages.filter((message: { role: string }) => message.role === 'user')
			.flatMap((message: { content: unknown }) =>
				Array.isArray(message.content)
					? message.content
							.filter(
								(part: { type?: string }) => part.type === 'text' || !part.type,
							)
							.map((part: { text?: string }) => part.text ?? '')
					: [],
			)
			.join('\n')
		const id = /Illustration: (\S+)/.exec(text)?.[1]
		if (!id || !(id in verdicts))
			throw new Error(`unexpected crop request: ${id}`)
		return new Response(cropSSE(verdicts[id]), {
			headers: { 'content-type': 'text/event-stream' },
		})
	}) as typeof globalThis.fetch
	return { directory, fetch }
}

async function cropPngDimensions(project: Project, path: string) {
	const bytes = await project.readFile(path)
	return await sharp(bytes).metadata()
}

test('strict synthetic replay: crops land per character with the box pixel dimensions', async () => {
	const fetch = vi.fn(() => {
		throw new Error('Network must not run')
	})
	const { project } = await cropProject()
	{
		using opened = project
		const images = await cropFixtureImages()
		const index = await cropIllustrationCharacters(
			opened,
			images,
			cropConnection,
			cropBible,
			cropRosterText,
			cropCharacterIds,
			{
				replay: { mode: 'strict', directory: cropFixtureDirectory, fetch },
				db: opened.database,
				workId: 'work',
			},
		)
		expect(fetch).not.toHaveBeenCalled()
		expect(index.failures).toEqual([])

		// Every sighting is cropped into the shared crops directory — the path
		// is identical whatever the image origin was.
		const solo = index.illustrations.find(({ id }) => id === 'solo')
		expect(solo?.colorMode).toBe('color')
		expect(solo?.sightings).toHaveLength(1)
		const soloAda = solo?.sightings[0]
		if (!soloAda) throw new Error('solo sighting missing')
		expect(soloAda.bodyCropPath).toBe(
			'source/imports/illustrations/crops/solo-ada-body.png',
		)
		expect(await cropPngDimensions(opened, soloAda.bodyCropPath)).toMatchObject(
			{ width: 220, height: 500 },
		)
		expect(await cropPngDimensions(opened, soloAda.faceCropPath)).toMatchObject(
			{ width: 140, height: 140 },
		)

		// The crop bytes are cut out of the source illustration at the box
		// offset: the solo fixture's face block is a solid skin tone, so the
		// crop interior is uniform.
		const face = await sharp(await opened.readFile(soloAda.faceCropPath))
			.raw()
			.toBuffer({ resolveWithObject: true })
		expect(face.data[0]).toBe(0xff)

		// Multi-character page: one crop pair per character, separate files.
		const duo = index.illustrations.find(({ id }) => id === 'duo')
		expect(duo?.colorMode).toBe('mono')
		expect(duo?.sightings.map(({ characterId }) => characterId).sort()).toEqual(
			['ada', 'bob'],
		)
		const duoAda = duo?.sightings.find(
			({ characterId }) => characterId === 'ada',
		)
		const duoBob = duo?.sightings.find(
			({ characterId }) => characterId === 'bob',
		)
		if (!duoAda || !duoBob) throw new Error('duo sightings missing')
		expect(duoAda.bodyCropPath).not.toBe(duoBob.bodyCropPath)
		expect(await cropPngDimensions(opened, duoAda.bodyCropPath)).toMatchObject({
			width: 170,
			height: 420,
		})
		expect(await cropPngDimensions(opened, duoBob.faceCropPath)).toMatchObject({
			width: 120,
			height: 110,
		})
		// No-character illustration: a valid verdict with zero sightings.
		const plain = index.illustrations.find(({ id }) => id === 'plain')
		expect(plain?.sightings).toEqual([])

		// Best crop per character: ada appears on solo (0.9) and duo (0.6),
		// so the kept pair comes from solo; bob only appears on duo.
		const ada = index.characters.find(
			({ characterId }) => characterId === 'ada',
		)
		expect(ada).toMatchObject({
			sourceIllustrationId: 'solo',
			bodyCropPath: 'source/imports/illustrations/crops/solo-ada-body.png',
			faceCropPath: 'source/imports/illustrations/crops/solo-ada-face.png',
			colorMode: 'color',
			confidence: 0.9,
		})
		const bob = index.characters.find(
			({ characterId }) => characterId === 'bob',
		)
		expect(bob).toMatchObject({
			sourceIllustrationId: 'duo',
			colorMode: 'mono',
		})

		// The persisted machine-readable index round-trips.
		const persisted = await readIllustrationCropIndex(opened)
		expect(persisted).toEqual(index)
		const stat = await opened.statFile(ILLUSTRATION_CROPS_INDEX_PATH)
		expect(stat.size).toBeGreaterThan(0)
	}
})

test('unknown and duplicate character ids are dropped, inverted boxes rejected', async () => {
	const verdict = {
		colorMode: 'color',
		characters: [
			{
				characterId: 'ada',
				body: { ymin: 100, xmin: 250, ymax: 933, xmax: 800 },
				face: { ymin: 117, xmin: 325, ymax: 350, xmax: 675 },
				confidence: 0.9,
			},
			// Invented id: not on the roster.
			{
				characterId: 'invented',
				body: { ymin: 0, xmin: 0, ymax: 100, xmax: 100 },
				face: { ymin: 0, xmin: 0, ymax: 50, xmax: 50 },
			},
			// Duplicate id: dropped after the first accepted ada entry.
			{
				characterId: 'ada',
				body: { ymin: 0, xmin: 0, ymax: 20, xmax: 20 },
				face: { ymin: 0, xmin: 0, ymax: 10, xmax: 10 },
			},
			// Roster id but the box is inverted (ymax <= ymin): degenerate
			// geometry no conversion can repair.
			{
				characterId: 'bob',
				body: { ymin: 800, xmin: 100, ymax: 200, xmax: 900 },
				face: { ymin: 100, xmin: 100, ymax: 300, xmax: 300 },
			},
		],
	}
	const { directory, fetch } = await recordFetch({ solo: verdict })
	const { project } = await cropProject()
	{
		using opened = project
		const images = (await cropFixtureImages()).filter(({ id }) => id === 'solo')
		const index = await cropIllustrationCharacters(
			opened,
			images,
			cropConnection,
			cropBible,
			cropRosterText,
			cropCharacterIds,
			{
				replay: { mode: 'record', directory, fetch },
				db: opened.database,
				workId: 'work',
			},
		)
		expect(index.failures).toEqual([])
		const solo = index.illustrations[0]
		expect(solo.sightings).toHaveLength(1)
		expect(solo.sightings[0].characterId).toBe('ada')
		expect(index.characters.map(({ characterId }) => characterId)).toEqual([
			'ada',
		])
	}
})

test('colour flag is stored per illustration in the persisted index', async () => {
	const { directory, fetch } = await recordFetch({
		solo: cropFixtureVerdicts.solo,
		duo: cropFixtureVerdicts.duo,
	})
	const { project } = await cropProject()
	{
		using opened = project
		const images = (await cropFixtureImages()).filter(
			({ id }) => id === 'solo' || id === 'duo',
		)
		const index = await cropIllustrationCharacters(
			opened,
			images,
			cropConnection,
			cropBible,
			cropRosterText,
			cropCharacterIds,
			{
				replay: { mode: 'record', directory, fetch },
				db: opened.database,
				workId: 'work',
			},
		)
		const persisted = await readIllustrationCropIndex(opened)
		expect(persisted?.illustrations).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: 'solo', colorMode: 'color' }),
				expect.objectContaining({ id: 'duo', colorMode: 'mono' }),
			]),
		)
		// mono illustrations only serve as person references; the flag rides
		// on the kept character crops as well.
		expect(
			index.characters.find(({ characterId }) => characterId === 'bob')
				?.colorMode,
		).toBe('mono')
	}
})

test('best crop tie-breaks on the larger body box at equal confidence', async () => {
	const small = {
		colorMode: 'color',
		characters: [
			{
				characterId: 'ada',
				// pixels (100, 60, 100x200) of the 400x600 solo image.
				body: { ymin: 100, xmin: 250, ymax: 433, xmax: 500 },
				face: { ymin: 117, xmin: 325, ymax: 350, xmax: 675 },
				confidence: 0.8,
			},
		],
	}
	const large = {
		colorMode: 'color',
		characters: [
			{
				characterId: 'ada',
				// pixels (30, 40, 170x420) of the 640x480 duo image.
				body: { ymin: 83, xmin: 47, ymax: 958, xmax: 313 },
				face: { ymin: 104, xmin: 78, ymax: 333, xmax: 266 },
				confidence: 0.8,
			},
		],
	}
	const { directory, fetch } = await recordFetch({ solo: small, duo: large })
	const { project } = await cropProject()
	{
		using opened = project
		const images = (await cropFixtureImages()).filter(
			({ id }) => id === 'solo' || id === 'duo',
		)
		const index = await cropIllustrationCharacters(
			opened,
			images,
			cropConnection,
			cropBible,
			cropRosterText,
			cropCharacterIds,
			{
				replay: { mode: 'record', directory, fetch },
				db: opened.database,
				workId: 'work',
			},
		)
		// Equal confidence: the duo body box (170x420) beats solo (100x200).
		const ada = index.characters.find(
			({ characterId }) => characterId === 'ada',
		)
		expect(ada?.sourceIllustrationId).toBe('duo')
	}
})

test('per-image failures are recorded in the index without discarding the other illustrations', async () => {
	const brokenFetch: typeof globalThis.fetch = async () => {
		throw new Error('invalid crop verdict')
	}
	const directory = await mkdtemp(join(tmpdir(), 'novelive-crops-rec-'))
	directories.push(directory)
	const { project } = await cropProject()
	{
		using opened = project
		const images = await cropFixtureImages()
		const index = await cropIllustrationCharacters(
			opened,
			images,
			cropConnection,
			cropBible,
			cropRosterText,
			cropCharacterIds,
			{
				replay: { mode: 'record', directory, fetch: brokenFetch },
				db: opened.database,
				workId: 'work',
			},
		)
		expect(index.illustrations).toEqual([])
		expect(index.failures).toHaveLength(3)
		expect(index.failures[0].message).toContain('invalid crop verdict')
	}
})

test('the crop pass replays through the run journal when the cassette is missing', async () => {
	const strict = {
		mode: 'strict',
		directory: cropFixtureDirectory,
		fetch: vi.fn(() => {
			throw new Error('Network must not run')
		}),
	} as const
	const { project } = await cropProject()
	{
		using opened = project
		const images = await cropFixtureImages()
		const run = () =>
			cropIllustrationCharacters(
				opened,
				images,
				cropConnection,
				cropBible,
				cropRosterText,
				cropCharacterIds,
				{
					replay: {
						mode: 'strict',
						directory: cropFixtureDirectory,
						fetch: strict.fetch,
					},
					db: opened.database,
					workId: 'work',
				},
			)
		// First pass: strict cassette answers, the journal records the runs.
		const first = await run()
		expect(first.failures).toEqual([])
		// Second pass with an empty cassette directory: the journal replays
		// the finished runs, no request is ever made.
		const empty = await mkdtemp(join(tmpdir(), 'novelive-crops-empty-'))
		directories.push(empty)
		const second = await cropIllustrationCharacters(
			opened,
			images,
			cropConnection,
			cropBible,
			cropRosterText,
			cropCharacterIds,
			{
				replay: { mode: 'strict', directory: empty, fetch: strict.fetch },
				db: opened.database,
				workId: 'work',
			},
		)
		expect(second.failures).toEqual([])
		expect(second.characters).toEqual(first.characters)
		expect(strict.fetch).not.toHaveBeenCalled()
	}
})

test('missing confidence defaults deterministically for the best-crop selection', async () => {
	const verdict = {
		colorMode: 'mono',
		characters: [
			{
				characterId: 'ada',
				body: { ymin: 100, xmin: 250, ymax: 933, xmax: 800 },
				face: { ymin: 117, xmin: 325, ymax: 350, xmax: 675 },
			},
		],
	}
	const { directory, fetch } = await recordFetch({ solo: verdict })
	const { project } = await cropProject()
	{
		using opened = project
		const images = (await cropFixtureImages()).filter(({ id }) => id === 'solo')
		const index = await cropIllustrationCharacters(
			opened,
			images as IllustrationCropInput[],
			cropConnection,
			cropBible,
			cropRosterText,
			cropCharacterIds,
			{
				replay: { mode: 'record', directory, fetch },
				db: opened.database,
				workId: 'work',
			},
		)
		expect(index.characters[0].confidence).toBe(0.5)
	}
})

test('normalized grid boxes convert to exact pixels on a non-square image', async () => {
	// duo.png is 640x480: distinct width and height, so a conversion that
	// mixed up the axes or the [ymin, xmin, ymax, xmax] order fails here.
	const converted = gridSubmissionToPixels(cropFixtureVerdicts.duo, 640, 480)
	const ada = converted.characters.find(
		({ characterId }) => characterId === 'ada',
	)
	const bob = converted.characters.find(
		({ characterId }) => characterId === 'bob',
	)
	if (!ada || !bob) throw new Error('converted sightings missing')
	expect(ada.body).toEqual({ x: 30, y: 40, width: 170, height: 420 })
	expect(ada.face).toEqual({ x: 50, y: 50, width: 120, height: 110 })
	expect(bob.body).toEqual({ x: 390, y: 40, width: 170, height: 420 })
	expect(bob.face).toEqual({ x: 410, y: 50, width: 120, height: 110 })

	// End to end on the tall solo fixture (400x600): the crop files carry
	// exactly the converted pixel dimensions.
	const { directory, fetch } = await recordFetch({
		solo: cropFixtureVerdicts.solo,
	})
	const { project } = await cropProject()
	{
		using opened = project
		const images = (await cropFixtureImages()).filter(({ id }) => id === 'solo')
		const index = await cropIllustrationCharacters(
			opened,
			images,
			cropConnection,
			cropBible,
			cropRosterText,
			cropCharacterIds,
			{
				replay: { mode: 'record', directory, fetch },
				db: opened.database,
				workId: 'work',
			},
		)
		const adaSighting = index.illustrations[0].sightings[0]
		expect(adaSighting.bodyBox).toEqual({
			x: 100,
			y: 60,
			width: 220,
			height: 500,
		})
		expect(adaSighting.faceBox).toEqual({
			x: 130,
			y: 70,
			width: 140,
			height: 140,
		})
		expect(
			await cropPngDimensions(opened, adaSighting.bodyCropPath),
		).toMatchObject({ width: 220, height: 500 })
		expect(
			await cropPngDimensions(opened, adaSighting.faceCropPath),
		).toMatchObject({ width: 140, height: 140 })
	}
})

test('a face box mostly outside its body box drops the sighting, near-containment is repaired', async () => {
	const verdict = {
		colorMode: 'mono',
		characters: [
			// Disjoint face: pixels (20, 20, 60x60) of the 640x480 duo image vs
			// body (200, 300, 150x150) — no overlap at all, the sighting drops.
			{
				characterId: 'ada',
				body: { ymin: 625, xmin: 313, ymax: 938, xmax: 547 },
				face: { ymin: 42, xmin: 31, ymax: 167, xmax: 125 },
				confidence: 0.9,
			},
			// Face protrudes past the body bottom with ≈82% overlap: the body
			// is widened to cover the face instead of dropping the sighting.
			{
				characterId: 'bob',
				body: { ymin: 625, xmin: 313, ymax: 938, xmax: 547 },
				face: { ymin: 750, xmin: 359, ymax: 979, xmax: 516 },
				confidence: 0.9,
			},
		],
	}
	const { directory, fetch } = await recordFetch({ duo: verdict })
	const { project } = await cropProject()
	{
		using opened = project
		const images = (await cropFixtureImages()).filter(({ id }) => id === 'duo')
		const index = await cropIllustrationCharacters(
			opened,
			images,
			cropConnection,
			cropBible,
			cropRosterText,
			cropCharacterIds,
			{
				replay: { mode: 'record', directory, fetch },
				db: opened.database,
				workId: 'work',
			},
		)
		expect(index.failures).toEqual([])
		const duo = index.illustrations[0]
		expect(duo.sightings.map(({ characterId }) => characterId)).toEqual(['bob'])
		// The repaired body covers the face: the original (200, 300, 150x150)
		// extends downward to a 170px height ending at the face bottom.
		expect(duo.sightings[0].bodyBox).toEqual({
			x: 200,
			y: 300,
			width: 150,
			height: 170,
		})
		expect(
			await cropPngDimensions(opened, duo.sightings[0].bodyCropPath),
		).toMatchObject({ width: 150, height: 170 })
	}
})

test('sightings below the minimum confidence are dropped before cropping', async () => {
	expect(MIN_CROP_CONFIDENCE).toBe(0.4)
	const verdict = {
		colorMode: 'color',
		characters: [
			{
				characterId: 'ada',
				body: { ymin: 100, xmin: 250, ymax: 933, xmax: 800 },
				face: { ymin: 117, xmin: 325, ymax: 350, xmax: 675 },
				confidence: 0.3,
			},
			{
				characterId: 'bob',
				body: { ymin: 100, xmin: 250, ymax: 933, xmax: 800 },
				face: { ymin: 117, xmin: 325, ymax: 350, xmax: 675 },
				confidence: 0.4,
			},
		],
	}
	const { directory, fetch } = await recordFetch({ solo: verdict })
	const { project } = await cropProject()
	{
		using opened = project
		const images = (await cropFixtureImages()).filter(({ id }) => id === 'solo')
		const index = await cropIllustrationCharacters(
			opened,
			images,
			cropConnection,
			cropBible,
			cropRosterText,
			cropCharacterIds,
			{
				replay: { mode: 'record', directory, fetch },
				db: opened.database,
				workId: 'work',
			},
		)
		// ada at 0.3 drops; bob at exactly the threshold survives.
		expect(
			index.illustrations[0].sightings.map(({ characterId }) => characterId),
		).toEqual(['bob'])
		expect(index.characters.map(({ characterId }) => characterId)).toEqual([
			'bob',
		])
	}
})

test('多人插图同时裁切主要角色与非主要角色，双方都写入全身/脸部参考并标明来自插图的外貌字段', async () => {
	vi.stubEnv('NL_REPLAY', '')
	const base = await mkdtemp(join(tmpdir(), 'novelive-crops-multi-'))
	directories.push(base)

	const duoBytes = await readFile(join(cropFixtureDirectory, 'duo.png'))
	const ch1Lines = [
		'Ada 站在桥头，黑发被风吹起。',
		'Ada：「纸船快漂远了。」',
		'Ada：「我们顺着岸边走吧。」',
		'Ada：「前面就是渡口。」',
		'Ada：「把灯笼提起来。」',
		'Ada：「别落下。」',
	]
	const ch2Lines = [
		'Ada 沿着河岸追赶纸船。',
		'Ada：「第六句台词。」',
		'Bob 站在渡口守望，深蓝斗篷被风吹起。',
		'Bob 提着灯笼看向河面。',
		'Bob 扶了扶肩上的背包。',
		'Bob 沿着石阶走近河边。',
		'Bob：「你们终于到了。」',
		'Bob：「河水涨得很快。」',
		'Bob：「先到棚屋避风吧。」',
		'Bob：「灯笼交给我。」',
	]
	const zip = new ZipWriter(new Uint8ArrayWriter())
	const epubParts: Record<string, string | Uint8Array> = {
		'META-INF/container.xml':
			'<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
		'book.opf':
			'<package><metadata><dc:title xmlns:dc="http://purl.org/dc/elements/1.1/">双人插图测试</dc:title></metadata><manifest><item id="body" href="body.xhtml" media-type="application/xhtml+xml"/><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="duo" href="images/duo.png" media-type="image/png"/></manifest><spine><itemref idref="body"/></spine></package>',
		'nav.xhtml':
			'<html xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol><li><a href="body.xhtml#one">第一章 纸船</a></li><li><a href="body.xhtml#two">第二章 渡口</a></li></ol></nav></body></html>',
		'body.xhtml': `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1 id="one">第一章 纸船</h1>${ch1Lines.map((line) => `<p>${line}</p>`).join('')}<img src="images/duo.png"/><h1 id="two">第二章 渡口</h1>${ch2Lines.map((line) => `<p>${line}</p>`).join('')}</body></html>`,
		'images/duo.png': duoBytes,
	}
	for (const [name, data] of Object.entries(epubParts))
		await zip.add(
			name,
			typeof data === 'string'
				? new TextReader(data)
				: new Uint8ArrayReader(data),
		)
	const epubPath = join(base, 'duo-cast.epub')
	await writeFile(epubPath, await zip.close())

	const imported = await importFileProject({
		sourcePath: epubPath,
		folder: base,
		title: '双人插图测试',
		encoding: 'utf-8',
	})
	if (imported.status !== 'ready') throw new Error('EPUB 导入失败')
	const { projectDir, workId: sessionWorkId } = imported
	await reviseTxtProject(projectDir, imported.layout, ['illustration-1'])

	const config = createConfigStore(base, createTestCipher(), true)
	await config.update(configuration)

	const spriteBytes = await sharp({
		create: {
			width: 256,
			height: 384,
			channels: 4,
			background: { r: 200, g: 180, b: 160, alpha: 1 },
		},
	})
		.png()
		.toBuffer()

	let eligibleCropRosterLine = ''
	const cropReauthoredCharacters: string[] = []
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init)
		if (request.url.includes('/images/'))
			return Response.json({
				data: [{ b64_json: spriteBytes.toString('base64') }],
			})
		const body = await request.json()
		const promptText = kernelRequestText(body)
		if (isPreviewSegmentRequest(body)) {
			const paragraphs = [...promptText.matchAll(/^\[(p\d+)\] (.+)$/gm)].map(
				(match) => ({ id: match[1], text: match[2] }),
			)
			const adaIds = paragraphs
				.filter((p) => p.text.includes('Ada'))
				.map((p) => p.id)
			const bobIds = paragraphs
				.filter((p) => p.text.includes('Bob'))
				.map((p) => p.id)
			return kernelSse('submit_preview', {
				summary: bobIds.length ? '众人在渡口汇合。' : '纸船在暮色中经过桥下。',
				characters: [
					...(adaIds.length
						? [
								{
									name: 'Ada',
									aliases: [],
									description: '黑发、蓝眼的少女',
									evidence: adaIds,
								},
							]
						: []),
					...(bobIds.length
						? [
								{
									name: 'Bob',
									aliases: [],
									description: '深蓝斗篷的旅人',
									evidence: bobIds,
								},
							]
						: []),
				],
				locations: [],
				timelineNotes: [],
				foreshadowingHints: [],
			})
		}
		if (isDigestRequest(body))
			return kernelSse('submit_digest', { summary: '纸船与渡口。' })
		const { tools } = kernelRequest(body)
		if (tools.includes('submit_screening')) {
			return kernelSse('submit_screening', {
				label: 'character',
				characterId: 'new-character-ada',
				reason: '双人角色插图',
			})
		}
		if (tools.includes('submit_crops')) {
			const serialized = JSON.stringify(body)
			const match = /Character IDs eligible for characterId: ([^\n\\"]+)/.exec(
				serialized,
			)
			if (match) eligibleCropRosterLine = match[1]
			return kernelSse('submit_crops', {
				colorMode: 'color',
				characters: [
					{
						characterId: 'new-character-ada',
						body: cropFixtureVerdicts.duo.characters[0].body,
						face: cropFixtureVerdicts.duo.characters[0].face,
						confidence: 0.9,
					},
					{
						characterId: 'new-character-bob',
						body: cropFixtureVerdicts.duo.characters[1].body,
						face: cropFixtureVerdicts.duo.characters[1].face,
						confidence: 0.85,
					},
				],
			})
		}
		if (tools.includes('submit_disambiguation')) {
			const isBob = promptText.includes('Bob')
			return kernelSse('submit_disambiguation', {
				verdict: 'merge',
				canonicalName: isBob ? 'Bob' : 'Ada',
				reason: '同一人物',
				evidence: [],
			})
		}
		if (tools.includes('submit_importance_verdicts')) {
			const section = promptText.split('Borderline candidates:\n')[1] ?? ''
			const ids = [...section.matchAll(/^([\w-]+) \(\w+,/gm)].map(
				(match) => match[1],
			)
			return kernelSse('submit_importance_verdicts', {
				verdicts: ids.map((id) => ({ id, keep: true, reason: '测试保留' })),
			})
		}
		if (tools.includes('submit_entity_card')) {
			const serialized = JSON.stringify(body)
			const isBob = promptText.includes('id new-character-bob')
			const hasCrops = serialized.includes('Illustration crop — full body of')
			if (hasCrops)
				cropReauthoredCharacters.push(
					isBob ? 'new-character-bob' : 'new-character-ada',
				)
			const passages = [...promptText.matchAll(/^\[(ch\d+) (p\d+)\]/gm)].map(
				(match) => ({ chapterId: match[1], paragraphId: match[2] }),
			)
			return kernelSse('submit_entity_card', {
				aliases: [],
				description: isBob ? '深蓝斗篷的旅人。' : '黑发、蓝眼的少女。',
				evidence: passages.slice(0, 2),
				relations: [],
				visual: {
					anchors: isBob ? ['深蓝斗篷', '提灯'] : ['黑发', '发卡'],
					colors: isBob
						? {
								hair: hasCrops ? 'silver-blue hair (crop)' : 'dark hair',
								eyes: hasCrops ? 'amber eyes (crop)' : 'brown eyes',
								outfit: hasCrops
									? 'crimson-trimmed cloak (crop)'
									: 'dark cloak',
							}
						: {
								hair: hasCrops ? 'crimson hair (crop)' : 'black hair',
								eyes: hasCrops ? 'emerald eyes (crop)' : 'blue eyes',
								outfit: hasCrops ? 'white dress (crop)' : 'blue uniform',
							},
					costumes: [
						{
							id: isBob ? 'cloak' : 'uniform',
							description: isBob ? '深蓝斗篷' : '蓝色制服',
						},
					],
				},
			})
		}
		if (tools.includes('submit_volume_arcs'))
			return kernelSse('submit_volume_arcs', {
				arcs: [],
				timeline: [],
				foreshadowing: [],
				glossary: [],
			})
		if (tools.includes('submit_style'))
			return kernelSse('submit_style', {
				description: '柔和赛璐璐插画。',
				narration: '柔和',
			})
		throw new Error(`未编排的请求；工具：${tools.join(', ') || '(无)'}`)
	}

	const production = createProduction(
		base,
		config,
		{ fetch },
		() => {},
		() => {},
		{ tokens: 2_000_000, images: 50 },
	)
	try {
		await production.remember(sessionWorkId, projectDir)
		const session = await production.get(sessionWorkId)
		await session.start()
		await vi.waitFor(
			() => {
				expect(session.snapshot().preparation?.status).toBe('done')
			},
			{ timeout: 20_000 },
		)

		using opened = await Project.open(projectDir)
		expect(eligibleCropRosterLine).toContain('new-character-ada')
		expect(eligibleCropRosterLine).toContain('new-character-bob')

		const cropIndex = await readIllustrationCropIndex(opened)
		const adaCrop = cropIndex?.characters.find(
			({ characterId }) => characterId === 'new-character-ada',
		)
		const bobCrop = cropIndex?.characters.find(
			({ characterId }) => characterId === 'new-character-bob',
		)
		expect(adaCrop).toBeDefined()
		expect(bobCrop).toBeDefined()
		if (!adaCrop || !bobCrop) throw new Error('裁切索引缺少主要或非主要角色')

		expect(await cropPngDimensions(opened, adaCrop.bodyCropPath)).toMatchObject(
			{
				width: 170,
				height: 420,
			},
		)
		expect(await cropPngDimensions(opened, adaCrop.faceCropPath)).toMatchObject(
			{
				width: 120,
				height: 110,
			},
		)
		expect(await cropPngDimensions(opened, bobCrop.bodyCropPath)).toMatchObject(
			{
				width: 170,
				height: 420,
			},
		)
		expect(await cropPngDimensions(opened, bobCrop.faceCropPath)).toMatchObject(
			{
				width: 120,
				height: 110,
			},
		)

		const adaDoc = await opened.read(
			projectFiles.character({ level: 'series' }, 'new-character-ada'),
		)
		const bobDoc = await opened.read(
			projectFiles.character({ level: 'series' }, 'new-character-bob'),
		)
		const adaEntry = adaDoc.entries.find(
			(entry) => entry.id === 'new-character-ada',
		)
		const bobEntry = bobDoc.entries.find(
			(entry) => entry.id === 'new-character-bob',
		)
		expect(adaEntry?.major).toBe(true)
		expect(bobEntry?.major).toBeFalsy()

		for (const [label, entry] of [
			['Ada', adaEntry],
			['Bob', bobEntry],
		] as const) {
			expect(entry, `${label} missing from bible`).toBeDefined()
			expect(entry?.references).toHaveLength(2)
			expect(entry?.references?.[0].description).toContain('全身参考')
			expect(entry?.references?.[1].description).toContain('脸部参考')
			expect(entry?.appearance?.sources).toEqual({
				description: 'illustration',
				hair: 'illustration',
				eyes: 'illustration',
				clothing: 'illustration',
			})
		}
		expect(bobEntry?.appearance?.keyColors).toEqual({
			hair: 'silver-blue hair (crop)',
			eyes: 'amber eyes (crop)',
			clothing: 'crimson-trimmed cloak (crop)',
		})
		expect(cropReauthoredCharacters).toContain('new-character-ada')
		expect(cropReauthoredCharacters).toContain('new-character-bob')

		// 工作台左栏仍只注册主要角色，非主要角色不进左栏。
		const cards = readWorkbenchState(opened, sessionWorkId).cards
		expect(cards.some((card) => card.cardId === 'new-character-ada')).toBe(true)
		expect(cards.some((card) => card.cardId === 'new-character-bob')).toBe(
			false,
		)
		// sanity: verify crop paths are distinct files
		const adaHash = createHash('sha256')
			.update(await opened.readFile(adaCrop.bodyCropPath))
			.digest('hex')
		const bobHash = createHash('sha256')
			.update(await opened.readFile(bobCrop.bodyCropPath))
			.digest('hex')
		expect(adaHash).not.toBe(bobHash)
	} finally {
		await production.close()
	}
})

test('knownCharacterRoster includes major, non-major, and multi-volume characters and deduplicates by id', () => {
	const roster = knownCharacterRoster([
		{
			id: 'emilia',
			name: '爱蜜莉雅',
			originalName: 'エミリア',
			aliases: ['艾米莉亚'],
			major: true,
			firstSeenChapter: 'ch0001',
			appearance: { description: '银发紫瞳的半精灵少女' },
		},
		{
			id: 'felt',
			name: '菲鲁特',
			aliases: ['Felt'],
			major: false,
			firstSeenChapter: 'ch0002',
			appearance: { description: '金发红瞳的少女' },
		},
		{
			id: 'reinhard',
			name: '莱因哈鲁特',
		},
		{
			id: 'felt',
			name: '菲鲁特（重复）',
		},
	])
	expect(roster.characterIds).toEqual(['emilia', 'felt', 'reinhard'])
	expect(roster.characters.map(({ id }) => id)).toEqual([
		'emilia',
		'felt',
		'reinhard',
	])
	expect(roster.roster).toContain('- emilia: 爱蜜莉雅 (エミリア, 艾米莉亚)')
	expect(roster.roster).toContain('- felt: 菲鲁特 (Felt)')
	expect(roster.roster).toContain('- reinhard: 莱因哈鲁特')
})

test('classifyVisualIdeaUploads partitions character, mono, and style uploads including mono character hits and unindexed fallbacks', () => {
	const sighting = (characterId: string, id: string) => ({
		characterId,
		confidence: 0.9,
		bodyBox: { x: 10, y: 10, width: 100, height: 200 },
		faceBox: { x: 30, y: 20, width: 40, height: 40 },
		bodyCropPath: `source/imports/illustrations/crops/${id}-${characterId}-body.png`,
		faceCropPath: `source/imports/illustrations/crops/${id}-${characterId}-face.png`,
	})
	const cropIndex: IllustrationCropIndex = {
		formatVersion: 1,
		illustrations: [
			{
				id: 'source/references/illust-001.png',
				cachePath: 'source/imports/illustrations/illust-001.png',
				colorMode: 'color',
				sightings: [],
			},
			{
				id: 'source/references/visual-01.png',
				cachePath: 'source/references/visual-01.png',
				colorMode: 'color',
				sightings: [sighting('hero', 'visual-01')],
			},
			{
				id: 'source/references/visual-02.png',
				cachePath: 'source/references/visual-02.png',
				colorMode: 'mono',
				sightings: [sighting('sidekick', 'visual-02')],
			},
			{
				id: 'source/references/visual-03.png',
				cachePath: 'source/references/visual-03.png',
				colorMode: 'mono',
				sightings: [],
			},
			{
				id: 'source/references/visual-04.jpg',
				cachePath: 'source/references/visual-04.jpg',
				colorMode: 'color',
				sightings: [],
			},
		],
		characters: [],
		failures: [
			{
				id: 'source/references/visual-05.png',
				message: 'decode failed',
			},
		],
	}

	const uploads = [
		'source/references/visual-04.jpg',
		'source/references/visual-02.png',
		'source/references/visual-03.png',
		'source/references/visual-01.png',
		'source/references/visual-05.png',
	]

	expect(
		classifyVisualIdeaUpload('source/references/visual-01.png', cropIndex),
	).toBe('character')
	expect(
		classifyVisualIdeaUpload('source/references/visual-02.png', cropIndex),
	).toBe('character')
	expect(
		classifyVisualIdeaUpload('source/references/visual-03.png', cropIndex),
	).toBe('mono')
	expect(
		classifyVisualIdeaUpload('source/references/visual-04.jpg', cropIndex),
	).toBe('style')
	expect(
		classifyVisualIdeaUpload('source/references/visual-05.png', cropIndex),
	).toBe('style')

	expect(classifyVisualIdeaUploads(uploads, cropIndex)).toEqual({
		character: [
			'source/references/visual-02.png',
			'source/references/visual-01.png',
		],
		mono: ['source/references/visual-03.png'],
		style: [
			'source/references/visual-04.jpg',
			'source/references/visual-05.png',
		],
	})

	expect(
		classifyVisualIdeaUpload('source/references/visual-03.png', undefined),
	).toBe('style')
	expect(classifyVisualIdeaUploads(uploads, undefined)).toEqual({
		character: [],
		mono: [],
		style: uploads,
	})
})
