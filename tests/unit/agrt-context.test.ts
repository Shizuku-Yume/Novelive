import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	type AssetRegistry,
	defaultWorkSettings,
	formatVersion,
	projectFiles,
} from '@novelive/format/model'
import { compileScript } from '@novelive/format/script'
import { afterEach, expect, test } from 'vitest'
import {
	buildContextPack,
	deriveStageState,
	mergeLedgerNarrative,
} from '../../packages/creator/src/context'
import { Project } from '../../packages/creator/src/project'
import { SourceIndex } from '../../packages/creator/src/source-index'

const workId = 'f947f6e9-b854-4b16-b322-6aad47eb5df8'
const volumeId = 'v0001'

const asset = (
	id: string,
	type: AssetRegistry['entries'][number]['type'],
	aliases: string[] = [],
): AssetRegistry['entries'][number] => ({
	id,
	type,
	aliases,
	path: `assets/${id}.webp`,
	status: 'drawn',
})

const compileOptions = {
	assets: [
		asset('inn/dusk', 'location'),
		asset('inn/night', 'variant'),
		asset('rin/coat', 'character'),
		asset('rin/coat/calm', 'expression'),
		asset('rin/coat/smile', 'expression'),
		asset('rin/dress', 'character'),
		asset('rin/dress/calm', 'expression'),
		asset('bo/travel/calm', 'expression'),
	],
	speakers: ['rin', 'bo'],
	paragraphIds: ['p0001', 'p0002'],
}

function compile(nvs: string) {
	const result = compileScript(nvs, compileOptions)
	if (!result.ok)
		throw new Error(
			result.diagnostics.map((diagnostic) => diagnostic.message).join('; '),
		)
	return result.scenes
}

test('deriveStageState tracks background, cast, costumes and exits', () => {
	const scenes = compile(
		[
			'scene 客栈',
			'source p0001-p0001',
			'',
			'@bg inn/dusk',
			'@show rin/coat/calm left',
			'rin: 灯亮了。',
			'@face rin/coat/smile',
			'rin: 夜深了。',
			'',
			'scene 门外',
			'source p0002-p0002',
			'',
			'@bg inn/night',
			'@costume rin/dress',
			'@hide rin',
			': 屋子静了。',
		].join('\n'),
	)
	const state = deriveStageState(scenes)
	expect(state.background).toBe('inn')
	// rin left the stage before the chapter end.
	expect(state.present).toEqual([])
})

test('deriveStageState reports the final costume and expression', () => {
	const scenes = compile(
		[
			'scene 客栈',
			'source p0001-p0002',
			'',
			'@bg inn/dusk',
			'@show rin/coat/calm left',
			'rin: 灯亮了。',
			'@costume rin/dress',
			'@face rin/calm',
		].join('\n'),
	)
	const state = deriveStageState(scenes)
	expect(state.present).toEqual([
		{ character: 'rin', costume: 'dress', expression: 'calm' },
	])
})

test('deriveStageState hides by slot and keeps other characters', () => {
	const scenes = compile(
		[
			'scene 客栈',
			'source p0001-p0002',
			'',
			'@show rin/coat/calm left',
			'@show bo/travel/calm right',
			'@hide left',
		].join('\n'),
	)
	const state = deriveStageState(scenes)
	expect(state.present.map((entry) => entry.character)).toEqual(['bo'])
})

test('deriveStageState of a script without staging is empty', () => {
	const scenes = compile(
		['scene 白描', 'source p0001-p0002', '', ': 什么也没有。'].join('\n'),
	)
	const state = deriveStageState(scenes)
	expect(state.background).toBeUndefined()
	expect(state.present).toEqual([])
})

test('mergeLedgerNarrative dedupes facts, updates injuries, unions threads', () => {
	const base = {
		facts: [{ characterId: 'rin', chapterId: 'ch0001', fact: '知道灯塔位置' }],
		injuries: [{ characterId: 'bo', description: '手臂擦伤' }],
		openThreads: ['塔里的钥匙'],
	}
	const merged = mergeLedgerNarrative(base, {
		facts: [
			{ characterId: 'rin', chapterId: 'ch0001', fact: '知道灯塔位置' },
			{ characterId: 'bo', chapterId: 'ch0002', fact: '见过海图' },
		],
		injuries: [{ characterId: 'bo', description: '手臂骨折' }],
		openThreads: ['塔里的钥匙', '失踪的船'],
	})
	expect(merged.facts).toHaveLength(2)
	expect(merged.injuries).toEqual([
		{ characterId: 'bo', description: '手臂骨折' },
	])
	expect(merged.openThreads).toEqual(['塔里的钥匙', '失踪的船'])
})

let directory: string | undefined
afterEach(async () => {
	if (directory) await rm(directory, { recursive: true, force: true })
	directory = undefined
})

async function projectFixture() {
	directory = await mkdtemp(join(tmpdir(), 'novelive-context-'))
	const project = await Project.create(join(directory, 'project'), {
		formatVersion,
		seriesId: 'series',
		title: '灯火',
		volumeIds: [volumeId],
	})
	await project.write(projectFiles.volume(volumeId), {
		formatVersion,
		volumeId,
		title: '卷一',
		workIds: [workId],
	})
	await project.write(projectFiles.work(volumeId, workId), {
		formatVersion,
		workId,
		title: '灯火',
		version: 0,
		appVersion: '0.1.0',
		minReaderVersion: 1,
		language: 'zh-CN',
		chapterIds: ['ch0001', 'ch0002'],
		settings: {
			...defaultWorkSettings(),
			requirements: '保留主线',
			rules: ['灯是红色的'],
			chapterRules: { ch0002: ['本章不出现海'] },
		},
	})
	return project
}

const rin = {
	id: 'rin',
	name: '凛',
	status: 'confirmed' as const,
	aliases: ['阿凛'],
	speech: '简短，克制',
	appearance: {
		description: '瘦高，短发',
		anchorFeatures: ['短发', '灰眼睛'],
		keyColors: { hair: '黑', eyes: '灰', clothing: '蓝' },
	},
	voice: {
		samples: [
			{ paragraphId: 'p0001', quote: '灯亮了。' },
			{ paragraphId: 'p0002', quote: '我们走。' },
		],
		notes: '对白简短',
	},
}
const bo = {
	id: 'bo',
	name: '柏',
	status: 'confirmed' as const,
	aliases: [],
}
const extra = {
	id: 'mei',
	name: '梅',
	status: 'confirmed' as const,
	aliases: [],
	appearance: { description: '不在本章出场' },
}

function seedChapter(project: Project) {
	const paragraphs = ['凛推开客栈的门。', '阿凛说：灯亮了。', '柏在楼下等着。']
	const index = new SourceIndex(project.database)
	index.updateChapter(
		workId,
		'ch0002',
		paragraphs.map((text, i) => ({
			id: `p${String(i + 1).padStart(4, '0')}`,
			text,
		})),
	)
	return paragraphs
}

function packInput(
	paragraphs: string[],
	overrides: Record<string, unknown> = {},
) {
	return {
		volumeId,
		workId,
		chapterId: 'ch0002',
		chapter: {
			paragraphIds: paragraphs.map(
				(_, i) => `p${String(i + 1).padStart(4, '0')}`,
			),
			paragraphs,
		},
		bible: {
			character: [rin, bo, extra],
			relation: [
				{
					id: 'rin-bo',
					status: 'confirmed' as const,
					from: 'rin',
					to: 'bo',
					description: '同行',
				},
				{
					id: 'rin-mei',
					status: 'confirmed' as const,
					from: 'rin',
					to: 'mei',
					description: '旧识',
				},
			],
			location: [
				{
					id: 'inn',
					status: 'confirmed' as const,
					name: '客栈',
					description: '江边的客栈',
				},
				{
					id: 'tower',
					status: 'confirmed' as const,
					name: '灯塔',
					description: '海边的灯塔',
				},
			],
			glossary: [
				{
					id: 'deng',
					original: '灯',
					written: '灯',
					category: 'item',
					note: '红色的灯',
				},
				{ id: 'hai', original: '海', written: '海', category: 'place' },
			],
		},
		settings: {
			...defaultWorkSettings(),
			requirements: '保留主线',
			rules: ['灯是红色的'],
			chapterRules: { ch0002: ['本章不出现海'] },
		},
		...overrides,
	}
}

test('ContextPack contains only characters appearing in the chapter', async () => {
	using project = await projectFixture()
	const paragraphs = seedChapter(project)
	const pack = buildContextPack(project, packInput(paragraphs))

	const ids = pack.characters.voice.map((card) => card.characterId).sort()
	expect(ids).toEqual(['bo', 'rin'])
	// 梅 does not appear in the chapter text: no card, no visual, no relation.
	expect(ids).not.toContain('mei')
	expect(pack.characters.visual.map((card) => card.characterId)).toEqual([
		'rin',
	])
	expect(pack.relations.map((relation) => relation.id)).toEqual(['rin-bo'])

	const voice = pack.characters.voice.find((card) => card.characterId === 'rin')
	expect(voice?.speech).toBe('简短，克制')
	expect(voice?.samples).toHaveLength(2)
	const visual = pack.characters.visual[0]
	expect(visual.appearance?.keyColors?.eyes).toBe('灰')
})

test('ContextPack terms cover only terms present in the chapter text', async () => {
	using project = await projectFixture()
	const paragraphs = seedChapter(project)
	const pack = buildContextPack(project, packInput(paragraphs))
	expect(pack.terms.map((term) => term.original)).toEqual(['灯'])
})

test('ContextPack locations match chapter text, not unrelated entries', async () => {
	using project = await projectFixture()
	const paragraphs = seedChapter(project)
	const pack = buildContextPack(project, packInput(paragraphs))
	expect(pack.locations.map((location) => location.id)).toEqual(['inn'])
})

test('ContextPack carries work and chapter rules plus requirements', async () => {
	using project = await projectFixture()
	const paragraphs = seedChapter(project)
	const pack = buildContextPack(project, packInput(paragraphs))
	expect(pack.rules).toEqual({
		requirements: '保留主线',
		work: ['灯是红色的'],
		chapter: ['本章不出现海'],
	})
})

test('ContextPack includes characters named by the preview even without index hits', async () => {
	using project = await projectFixture()
	const paragraphs = seedChapter(project)
	const pack = buildContextPack(
		project,
		packInput(paragraphs, {
			preview: {
				formatVersion,
				chapterId: 'ch0002',
				summary: '凛回客栈。',
				characters: [
					{ name: '梅', description: '旧识，本章只被提起。' },
					{ name: '凛', description: '主角。' },
				],
				locations: [{ name: '灯塔', description: '远处的灯塔。' }],
				timelineNotes: [],
				foreshadowingHints: [],
			},
		}),
	)
	const ids = pack.characters.voice.map((card) => card.characterId).sort()
	expect(ids).toEqual(['bo', 'mei', 'rin'])
	expect(pack.locations.map((location) => location.id).sort()).toEqual([
		'inn',
		'tower',
	])
})

test('ContextPack attaches the previous ledger when provided', async () => {
	using project = await projectFixture()
	const paragraphs = seedChapter(project)
	const ledger = {
		chapterId: 'ch0001',
		stage: {
			background: 'inn',
			present: [{ character: 'rin', costume: 'coat' as const }],
		},
		narrative: {
			facts: [
				{ characterId: 'rin', chapterId: 'ch0001', fact: '知道灯的位置' },
			],
			injuries: [],
			openThreads: ['钥匙'],
		},
	}
	const pack = buildContextPack(project, packInput(paragraphs, { ledger }))
	expect(pack.previousLedger?.chapterId).toBe('ch0001')
	expect(pack.previousLedger?.stage.background).toBe('inn')
	expect(pack.previousLedger?.narrative.openThreads).toEqual(['钥匙'])

	const without = buildContextPack(project, packInput(paragraphs))
	expect(without.previousLedger).toBeUndefined()
})
