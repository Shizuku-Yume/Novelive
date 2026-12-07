import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Style } from '@novelive/format/model'
import sharp from 'sharp'
import { expect, test, vi } from 'vitest'
import {
	selectStyleReferences,
	styleReferenceSelectionLimit,
} from '../../packages/creator/src/pipeline/art/drawing'
import * as artModels from '../../packages/creator/src/pipeline/art/models'
import type { ArtBible } from '../../packages/creator/src/pipeline/art/plan'
import { Project } from '../../packages/creator/src/project'
import {
	bible,
	projectSeed,
	service,
} from '../fixtures/cassettes/m1b-art/fixture'
import { kernelSse } from '../fixtures/kernel-sse'

// --- pure selection -----------------------------------------------------------
type StyleReferenceEntry = NonNullable<Style['references']>[number]

function library(entries: Partial<StyleReferenceEntry>[]): Style {
	return {
		id: 'style',
		status: 'candidate',
		description: '柔和赛璐璐插画',
		references: entries.map((entry, index) => {
			const reference: StyleReferenceEntry = {
				path: `assets/style/${index}.png`,
				description: `Ref ${index}`,
				...entry,
			}
			return reference
		}),
	}
}

function pathsOf(selection: readonly { path: string }[]) {
	return selection.map(({ path }) => path)
}

test('references without an assetType are usable for every drawing type', () => {
	const style = library([{}, {}, {}])
	for (const kind of [
		'character',
		'expression',
		'location',
		'variant',
		'cg',
		'main-visual',
	] as const) {
		expect(pathsOf(selectStyleReferences(style, kind))).toEqual([
			'assets/style/0.png',
			'assets/style/1.png',
			'assets/style/2.png',
		])
	}
})

test('typed references only serve their own type; untyped join them', () => {
	const style = library([
		{ assetType: 'sprite' },
		{ assetType: 'scene' },
		{ assetType: 'cg' },
		{},
	])
	expect(pathsOf(selectStyleReferences(style, 'character'))).toEqual([
		'assets/style/0.png',
		'assets/style/3.png',
	])
	expect(pathsOf(selectStyleReferences(style, 'expression'))).toEqual([
		'assets/style/0.png',
		'assets/style/3.png',
	])
	expect(pathsOf(selectStyleReferences(style, 'location'))).toEqual([
		'assets/style/1.png',
		'assets/style/3.png',
	])
	expect(pathsOf(selectStyleReferences(style, 'variant'))).toEqual([
		'assets/style/1.png',
		'assets/style/3.png',
	])
	expect(pathsOf(selectStyleReferences(style, 'cg'))).toEqual([
		'assets/style/2.png',
		'assets/style/3.png',
	])
	// The main visual establishes the style itself and keeps the whole library.
	expect(pathsOf(selectStyleReferences(style, 'main-visual'))).toEqual([
		'assets/style/0.png',
		'assets/style/1.png',
		'assets/style/2.png',
		'assets/style/3.png',
	])
})

test('sprite references rank figure matches first, untagged before conflicting, gender outweighing age', () => {
	const style = library([
		{ assetType: 'sprite', tags: { gender: 'male' } }, // conflicting gender
		{ assetType: 'sprite', tags: { gender: 'female', age: 'elder' } }, // gender match, age conflict
		{ assetType: 'sprite', tags: { age: 'teen' } }, // untagged gender, age match
		{ assetType: 'sprite', tags: { gender: 'female', age: 'teen' } }, // both match
		{ assetType: 'sprite' }, // silent on both
	])
	const figure = { gender: 'female' as const, age: 'teen' as const }
	expect(pathsOf(selectStyleReferences(style, 'character', figure))).toEqual([
		'assets/style/3.png', // gender+age match
		'assets/style/1.png', // gender match weighs more than the age-only match
		'assets/style/2.png', // age match, silent gender outranks a conflicting one
		'assets/style/4.png', // fully untagged outranks a conflicting gender
	])
})

test('an age-only figure ranks matching-age first, untagged before conflicting-age', () => {
	const style = library([
		{ assetType: 'sprite', tags: { age: 'adult' } }, // conflicting age
		{ assetType: 'sprite', tags: { age: 'teen' } }, // age match
		{ assetType: 'sprite', tags: { age: 'teen' } }, // age match, library order tie
		{ assetType: 'sprite' }, // silent on age
	])
	const figure = { age: 'teen' as const }
	expect(pathsOf(selectStyleReferences(style, 'character', figure))).toEqual([
		'assets/style/1.png', // age match, first in library order
		'assets/style/2.png', // age match, library order tie
		'assets/style/3.png', // untagged outranks a conflicting age
		'assets/style/0.png', // conflicting age last
	])
})

test('an age-only figure keeps library order when no reference matches the age', () => {
	const style = library([
		{ assetType: 'sprite', tags: { age: 'adult' } },
		{ assetType: 'sprite' },
		{ assetType: 'sprite', tags: { age: 'elder' } },
	])
	const figure = { age: 'teen' as const }
	expect(pathsOf(selectStyleReferences(style, 'character', figure))).toEqual([
		'assets/style/0.png',
		'assets/style/1.png',
		'assets/style/2.png',
	])
})

test('matching groups keep library order on equal ranks', () => {
	const style = library([
		{ assetType: 'sprite', tags: { gender: 'female' } },
		{ assetType: 'sprite', tags: { gender: 'female' } },
		{ assetType: 'sprite', tags: { gender: 'male' } },
	])
	const figure = { gender: 'female' as const }
	expect(pathsOf(selectStyleReferences(style, 'character', figure))).toEqual([
		'assets/style/0.png',
		'assets/style/1.png',
		'assets/style/2.png',
	])
})

test('without a figure the type references go in library order', () => {
	const style = library([
		{ assetType: 'sprite', tags: { gender: 'male' } },
		{ assetType: 'sprite', tags: { gender: 'female' } },
		{ assetType: 'sprite' },
	])
	expect(pathsOf(selectStyleReferences(style, 'character'))).toEqual([
		'assets/style/0.png',
		'assets/style/1.png',
		'assets/style/2.png',
	])
})

test('without any matching group the type references go in library order', () => {
	const style = library([
		{ assetType: 'sprite', tags: { gender: 'male' } },
		{ assetType: 'sprite' },
		{ assetType: 'sprite', tags: { gender: 'male', age: 'adult' } },
	])
	const figure = { gender: 'female' as const, age: 'elder' as const }
	expect(pathsOf(selectStyleReferences(style, 'character', figure))).toEqual([
		'assets/style/0.png',
		'assets/style/1.png',
		'assets/style/2.png',
	])
})

test('the selection truncates to at most four references', () => {
	expect(styleReferenceSelectionLimit).toBe(4)
	const style = library([
		{ assetType: 'sprite', tags: { gender: 'female' } },
		{ assetType: 'sprite' },
		{ assetType: 'sprite' },
		{ assetType: 'sprite' },
		{ assetType: 'sprite', tags: { gender: 'female' } },
		{ assetType: 'scene' },
	])
	const picked = pathsOf(
		selectStyleReferences(style, 'character', { gender: 'female' }),
	)
	expect(picked).toHaveLength(4)
	// Both female matches rank ahead of the untagged remainder, which keeps
	// library order; the scene reference never enters sprite drawings.
	expect(picked).toEqual([
		'assets/style/0.png',
		'assets/style/4.png',
		'assets/style/1.png',
		'assets/style/2.png',
	])
	// Without a figure the truncation takes the first four of the type in
	// library order.
	expect(pathsOf(selectStyleReferences(style, 'character'))).toEqual([
		'assets/style/0.png',
		'assets/style/1.png',
		'assets/style/2.png',
		'assets/style/3.png',
	])
})
test('sprite pools with fewer than four same-gender references fill up to four with opposite-gender ones', () => {
	const style = library([
		{ assetType: 'sprite', tags: { gender: 'male' } },
		{ assetType: 'sprite' },
		{ assetType: 'sprite', tags: { gender: 'male', age: 'adult' } },
		{ assetType: 'sprite', tags: { gender: 'female' } },
		{ assetType: 'sprite', tags: { gender: 'male' } },
	])
	expect(
		pathsOf(selectStyleReferences(style, 'character', { gender: 'female' })),
	).toEqual([
		'assets/style/3.png',
		'assets/style/1.png',
		'assets/style/0.png',
		'assets/style/2.png',
	])
})

test('scene and cg selections ignore figure ranking and keep library order', () => {
	const style = library([
		{ assetType: 'scene', tags: { gender: 'male' } },
		{ assetType: 'scene', tags: { gender: 'female' } },
		{ assetType: 'scene' },
		{ assetType: 'scene', tags: { gender: 'female' } },
		{ assetType: 'scene', tags: { gender: 'female' } },
		{ assetType: 'cg', tags: { gender: 'male' } },
		{ assetType: 'cg', tags: { gender: 'female' } },
	])
	const figure = { gender: 'female' as const, age: 'teen' as const }
	expect(pathsOf(selectStyleReferences(style, 'location', figure))).toEqual([
		'assets/style/0.png',
		'assets/style/1.png',
		'assets/style/2.png',
		'assets/style/3.png',
	])
	expect(pathsOf(selectStyleReferences(style, 'cg', figure))).toEqual([
		'assets/style/5.png',
		'assets/style/6.png',
	])
})

test('selection entries carry the style role and the library description', () => {
	const style = library([{ assetType: 'sprite' }])
	expect(selectStyleReferences(style, 'character')).toEqual([
		{ path: 'assets/style/0.png', role: 'style', label: 'Ref 0' },
	])
})

// --- pipeline integration -------------------------------------------------------

type KernelBody = {
	messages?: { content?: unknown }[]
	tools?: { function?: { name?: string } }[]
}

const passingAudit = {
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
	failedChecks: [] as string[],
	feedback: '',
}

/** Kernel-protocol fetch: slots fill once, every audit passes. */
function kernelFetch() {
	return vi.fn<typeof globalThis.fetch>(async (input, init) => {
		const body = (await new Request(input, init).json()) as KernelBody
		const tools = (body.tools ?? [])
			.map((tool) => tool.function?.name)
			.filter((name): name is string => typeof name === 'string')
		if (tools.includes('submit_image_slots'))
			return kernelSse('submit_image_slots', {
				subject: 'Ada 站着。',
				pose: '自然站立。',
				camera: '半身。',
				lighting: '柔光。',
				mood: '安静。',
			})
		if (tools.includes('submit_visual_audit'))
			return kernelSse('submit_visual_audit', passingAudit)
		throw new Error(`Unexpected kernel request: ${tools.join(',')}`)
	})
}

async function picture(width: number, height: number, hex: string) {
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
	<rect x="${width / 3}" y="${height / 8}" width="${width / 3}" height="${(height * 7) / 8}" fill="${hex}"/>
	</svg>`
	return sharp(Buffer.from(svg)).png().toBuffer()
}

test('a character without any identity reference still sends style references', async () => {
	const render = vi
		.fn<ReturnType<typeof artModels.imageRenderer>>()
		.mockImplementation(async (_prompt, _refs, { width, height }) => ({
			bytes: await picture(width, height, '#456def'),
		}))
	const renderer = vi.spyOn(artModels, 'imageRenderer').mockReturnValue(render)
	const dir = await mkdtemp(join(tmpdir(), 'novelive-style-selection-'))
	try {
		using project = await Project.create(join(dir, 'project'), {
			...projectSeed,
			volumeIds: ['v1'],
		})
		const stylePath = 'assets/style/female.png'
		const styleBytes = await picture(64, 64, '#c03030')
		await project.writeFile(stylePath, styleBytes)
		const styled: ArtBible = {
			...bible,
			// No identity references at all: the old text-only exclusion would
			// withhold the style image from the generation request.
			characters: bible.characters.map((character) => ({
				...character,
				references: undefined,
				figure: { gender: 'female' },
			})),
			style: {
				...bible.style,
				references: [
					{
						path: stylePath,
						description: 'Style',
						assetType: 'sprite',
						tags: { gender: 'female' },
					},
				],
			},
		}
		const art = service(
			project,
			{
				directory: 'tests/fixtures/cassettes/m1b-art',
				mode: 'replay',
				fetch: kernelFetch(),
			},
			undefined,
			undefined,
			undefined,
			0,
		)
		const [job] = await art.register(
			[{ id: 'ada/uniform/neutral', kind: 'character', description: 'Ada' }],
			styled,
		)
		expect(await art.draw(job, styled)).toEqual({ status: 'drawn' })
		// The generation request carries exactly the style reference image,
		// declared ahead of everything else in the prompt.
		expect(render.mock.calls[0][1]).toHaveLength(1)
		const referenceBytes = await sharp(styleBytes).png().toBuffer()
		expect(render.mock.calls[0][1][0].equals(referenceBytes)).toBe(true)
		expect(render.mock.calls[0][0]).toContain(
			'Image 1 is a style reference only.',
		)
	} finally {
		renderer.mockRestore()
		await rm(dir, { recursive: true, force: true })
	}
}, 30_000)
