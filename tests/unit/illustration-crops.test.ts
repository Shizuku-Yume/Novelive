import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, expect, test, vi } from 'vitest'
import {
	cropIllustrationCharacters,
	gridSubmissionToPixels,
	ILLUSTRATION_CROPS_INDEX_PATH,
	type IllustrationCropInput,
	MIN_CROP_CONFIDENCE,
	readIllustrationCropIndex,
} from '../../packages/creator/src/import/wizard/illustration-crops'
import { Project } from '../../packages/creator/src/project'
import {
	cropBible,
	cropCharacterIds,
	cropConnection,
	cropFixtureDirectory,
	cropFixtureImages,
	cropFixtureVerdicts,
	cropRosterText,
} from '../fixtures/source/illustration-crops/index'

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
