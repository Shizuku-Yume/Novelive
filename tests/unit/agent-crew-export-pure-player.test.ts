import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import {
	type AssetRegistry,
	type Chapter,
	projectFiles,
} from '@novelive/format/model'
import {
	includePackageEntry,
	isAttachmentsEntry,
	packageEntry,
} from '@novelive/format/package'
import { openPackage } from '@novelive/format/package/codec'
import {
	direct,
	emptyStage,
	type SaveEntry,
	type SentenceRef,
	type StageSnapshot,
	toPlaybackBeats,
	type WorkProgress,
} from '@novelive/format/playback'
import { compileScript } from '@novelive/format/script'
import { afterAll, describe, expect, it } from 'vitest'
import { context } from '../fixtures/script/context'
import { exportPackage } from '../fixtures/work-packages/codec'
import {
	chapterPath,
	scenePath,
	scope,
	writeProject,
} from '../fixtures/work-packages/series'

// 共享工作树规则：临时工程只允许落在自己的 scratch 目录里。
const scratch = '/tmp/ac-12/export-and-pure-player'
const directories: string[] = []

afterAll(async () => {
	await Promise.all(
		directories
			.splice(0)
			.map((path) => rm(path, { recursive: true, force: true })),
	)
})

async function projectWithAttachments() {
	await mkdir(scratch, { recursive: true })
	const root = await mkdtemp(join(scratch, 'project-'))
	directories.push(root)
	const project = join(root, 'project')
	await writeProject(project)
	// 聊天/剧组参考附件：创作者私有素材，绝不进作品包。
	await mkdir(join(project, 'attachments/nested'), { recursive: true })
	await writeFile(join(project, 'attachments/chat-ref.png'), 'private ref')
	await writeFile(join(project, 'attachments/nested/note.webp'), 'private note')
	return { root, project }
}

describe('attachments package-entry contract guard', () => {
	it.each([
		'attachments/chat-ref.png',
		'attachments/nested/note.webp',
		'attachments/ref.png',
		'attachments/sub/a.webp',
		// 深层嵌套与 scope 内同名目录同样拒收：私有素材不看位置。
		'volumes/vol-a/attachments/x.png',
		'volumes/vol-a/works/00000000-0000-4000-8000-000000000001/attachments/x.webp',
		'source/attachments/upload.png',
		'assets/attachments/x.webp',
	])('rejects %s as an archive entry with or without sources', (path) => {
		expect(packageEntry(path)).toBeUndefined()
		expect(includePackageEntry(path, false)).toBe(false)
		expect(includePackageEntry(path, true)).toBe(false)
	})

	it('isAttachmentsEntry marks any attachments segment, legitimate entries unaffected', () => {
		expect(isAttachmentsEntry('attachments/ref.png')).toBe(true)
		expect(isAttachmentsEntry('a/attachments/b')).toBe(true)
		expect(isAttachmentsEntry('series.json')).toBe(false)
		expect(isAttachmentsEntry('assets/style/main-visual.webp')).toBe(false)
		// 正常条目不受护栏影响：契约路径照常可打包。
		expect(packageEntry('series.json')).toBeDefined()
		expect(packageEntry(scenePath)).toBeDefined()
		expect(packageEntry(chapterPath)).toBeDefined()
		expect(packageEntry('assets/style/插图.webp')).toBeDefined()
	})
})

describe('.novelive export excludes <project>/attachments/', () => {
	const scopes = [
		{ label: 'work', value: scope },
		{ label: 'volume', value: { level: 'volume', volumeId: 'vol-a' } },
		{ label: 'series', value: { level: 'series' } },
	] as const

	for (const { label, value } of scopes)
		for (const includeSource of [false, true]) {
			it(`scope=${label} includeSource=${includeSource}`, async () => {
				const { root, project } = await projectWithAttachments()
				const destination = join(root, 'out.novelive')
				const works = await exportPackage({
					projectRoot: project,
					destination,
					scope: value,
					includeSource,
				})
				expect(works.length).toBeGreaterThan(0)

				using archive = await openPackage(destination)
				const entries = [...archive.entries()]
				// 核心断言：压缩包里没有任何 attachments 段——不是「被过滤后改名」，
				// 而是从头到尾不进包。
				const leaks = entries.filter((path) =>
					path.split('/').includes('attachments'),
				)
				expect(leaks).toEqual([])
				// 合法内容照常进包：清单、章节、场景、素材都在。
				expect(entries).toContain('series.json')
				expect(entries).toContain(chapterPath)
				expect(entries).toContain(scenePath)
				expect(entries).toContain('assets/style/插图.webp')
				// 原文 opt-in 语义不被护栏误伤：includeSource=true 时 original.txt
				// 在包里；私有生产缓存（source/production/）永远不在。
				if (includeSource) expect(entries).toContain('source/original.txt')
				else expect(entries).not.toContain('source/original.txt')
				expect(entries).not.toContain('source/production/private.json')
			})
		}

	it('attachments on disk are untouched by export', async () => {
		const { root, project } = await projectWithAttachments()
		await exportPackage({
			projectRoot: project,
			destination: join(root, 'out.novelive'),
			scope,
			includeSource: true,
		})
		// 导出是纯读取：附件文件还在工程里（导出不是清理）。
		await expect(
			readFile(join(project, 'attachments/chat-ref.png'), 'utf8'),
		).resolves.toBe('private ref')
	})
})

it('rebuilds the cut from package entries alone, including implicit CG and location exits', async () => {
	const { root, project } = await projectWithAttachments()
	const ref = { ...scope, chapterId: 'ch-1' }
	const chapter: Chapter = {
		formatVersion: 1,
		chapterId: ref.chapterId,
		title: '窗边',
		cg: [],
		paragraphIds: ['p0001', 'p0002', 'p0003'],
		sceneIds: ['12345678', '22345678', '32345678'],
	}
	const sources = [
		'scene 窗边\nsource p0001\n@bg room/dusk\n@show traveler/coat/calm left\n@shadow traveler on\n@zoom 1.1 target center\n: 暮色。 #0001\n@zoom 1.5 target left\n@shake\n: 回头！ #0002\n@zoom 1.1 target center\n@cg cg-window\n: 窗外。 #0003\n',
		'scene 入夜\nsource p0002\n: 雨声。 #0004\n@bg room/night\n@shadow traveler off\n: 雨停。 #0005\n',
		'scene 街口\nsource p0003\n@bg street/day\n: 天亮。 #0006\n',
	]
	const registry = projectFiles.assetRegistry({ level: 'series' })
	const entries = [
		...context.assets,
		{ ...context.assets[0], id: 'street/day', path: 'assets/street/day.webp' },
	]
	await mkdir(join(project, 'assets'), { recursive: true })
	await writeFile(
		join(project, registry.path),
		JSON.stringify({ formatVersion: 1, entries }),
	)
	await writeFile(join(project, chapterPath), JSON.stringify(chapter))
	for (const [i, id] of chapter.sceneIds.entries())
		await writeFile(join(project, projectFiles.scene(ref, id)), sources[i])
	const destination = join(root, 'stage.novelive')
	await exportPackage({
		projectRoot: project,
		destination,
		scope,
		includeSource: false,
	})
	using archive = await openPackage(destination)
	const metadata: Chapter = JSON.parse(
		await text(await archive.openEntry(chapterPath)),
	)
	const assets: AssetRegistry = JSON.parse(
		await text(await archive.openEntry(registry.path)),
	)
	const scripts = await Promise.all(
		metadata.sceneIds.map(async (id) =>
			text(await archive.openEntry(projectFiles.scene(ref, id))),
		),
	)
	expect(scripts).toEqual(sources)
	const compiled = compileScript(scripts.join('\n'), {
		paragraphIds: metadata.paragraphIds,
		sceneIds: metadata.sceneIds,
		assets: assets.entries,
		speakers: [],
		customMarks: [],
	})
	if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics))
	let stage = emptyStage()
	const frames = toPlaybackBeats(metadata.chapterId, compiled.scenes, {}).map(
		(beat) => {
			stage = beat.actions.reduce(direct, stage)
			return [
				stage.camera.zoom.scale,
				stage.cg,
				stage.sprites.left?.assetId,
				stage.background?.assetId,
				stage.sprites.left?.shadow,
			]
		},
	)
	const actor = 'traveler/coat/calm'
	expect(frames).toEqual([
		[1.1, null, actor, 'room/dusk', true],
		[1.5, null, actor, 'room/dusk', true],
		[1.1, 'cg-window', actor, 'room/dusk', true],
		[1.1, 'cg-window', actor, 'room/dusk', true],
		[1.1, null, actor, 'room/night', undefined],
		[1.1, null, undefined, 'street/day', undefined],
	])
})

describe('@novelive/format/playback shared contract', () => {
	const script = `scene 夜
source p0001
traveler as 旅人: 你好。
`

	function beats() {
		const compiled = compileScript(script, {
			paragraphIds: ['p0001'],
			speakers: ['traveler'],
			customMarks: [],
			assets: [],
			sceneIds: ['aaaabbbb'],
		})
		if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics))
		return toPlaybackBeats('ch0001', compiled.scenes, { traveler: '旅人' })
	}

	it('toPlaybackBeats projects compiled scenes into playback beats', () => {
		const result = beats()
		const text = result.find(({ cue }) => cue.kind === 'text')
		expect(text).toBeDefined()
		expect(text?.sceneId).toBe('aaaabbbb')
		if (text?.cue.kind !== 'text') throw new Error('expected a text cue')
		expect(text.cue.position.chapterId).toBe('ch0001')
		expect(text.cue.position.sceneId).toBe('aaaabbbb')
		expect(text.cue.text.displayName).toBe('旅人')
	})

	it('positions satisfy the shared SentenceRef contract shape', () => {
		const result = beats()
		const text = result.find(({ cue }) => cue.kind === 'text')
		if (text?.cue.kind !== 'text') throw new Error('expected a text cue')
		// SentenceRef 是存档、进度迁移与播放器共享的位置契约：
		// 编译产物给出的位置可以直接当 SentenceRef 用。
		const position: SentenceRef = text.cue.position
		expect(Object.keys(position).sort()).toEqual([
			'chapterId',
			'sceneId',
			'sentenceId',
		])
		const progress: WorkProgress = {
			mainline: position,
			read: [position],
			saves: [],
		}
		expect(progress.mainline?.sentenceId).toBe(position.sentenceId)
	})

	it('StageSnapshot / WorkProgress / SaveEntry types compose into a save entry', () => {
		const result = beats()
		const text = result.find(({ cue }) => cue.kind === 'text')
		if (text?.cue.kind !== 'text') throw new Error('expected a text cue')
		const snapshot: StageSnapshot = {
			position: text.cue.position,
			stage: {
				background: null,
				sprites: {},
				cg: null,
				foreground: null,
				camera: {
					motion: 'reset',
					zoom: { scale: 1, target: 'stage' },
					shake: null,
				},
				particle: null,
				mask: null,
				filter: null,
				text: text.cue.text,
			},
			active: [],
		}
		const entry: SaveEntry = {
			slot: { kind: 'quick' },
			savedAt: new Date(0).toISOString(),
			snapshot,
			thumbnailRef: 'thumb',
		}
		const progress: WorkProgress = {
			mainline: null,
			read: [],
			saves: [entry],
		}
		expect(progress.saves[0].snapshot.position.sceneId).toBe('aaaabbbb')
	})
})
