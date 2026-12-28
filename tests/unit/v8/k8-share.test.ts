import { createHash } from 'node:crypto'
import { readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { buffer } from 'node:stream/consumers'
import { type MusicTrack, projectFiles } from '@novelive/format/model'
import { exportPackage, openPackage } from '@novelive/format/package/codec'
import { emptyStage } from '@novelive/format/playback'
import { expect, it } from 'vitest'
import { FileProgressStore } from '../../../apps/desktop/src/save-data'
import { packageProgressId } from '../../../apps/desktop/src/save-data/package-writes'
import { workProgress } from '../../../packages/creator/src/contract/player-progress'
import { DomainProject } from '../../../packages/creator/src/domain'
import { replaceAssetWithLocalUpload } from '../../../packages/creator/src/domain/assets'
import {
	musicCatalogueFile,
	readMusicCatalogue,
	workMusicPath,
} from '../../../packages/creator/src/domain/music'
import {
	publishChapter,
	snapshot,
} from '../../../packages/creator/src/domain/publication'
import {
	installationsDirectory,
	readInstallations,
} from '../../../packages/creator/src/project/installations'
import {
	loadPlayerChapter,
	loadPlayerStatus,
} from '../../../packages/creator/src/project/player'
import { InstalledPackages } from '../../../packages/creator/src/share/installed'
import {
	exportProject,
	importProject,
	previewExport,
} from '../../../packages/creator/src/share/project'
import type {
	SentenceRef,
	StageSnapshot,
} from '../../../packages/player/src/contract'
import { makeProject, replayScenario } from '../../fixtures/crew-decisions'
import { tempdir } from '../../fixtures/tempdir'
import {
	artTransport,
	assistant,
	chapterId,
	failure,
	pending,
	picture,
	plan,
	ref,
	scene,
	sceneId,
	start,
	volumeId,
	workId,
} from '../../fixtures/v8-k6'
import { scope, workB, workC } from '../../fixtures/work-packages/series'

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const direct: Parameters<InstalledPackages['install']>[3] = async (
	migrations,
	publish,
) => {
	expect(migrations).toEqual([])
	await publish()
}
const noTrash = async (path: string) => {
	throw new Error(`不应清理仍有作品持有的归档：${path}`)
}
const second = { ...ref, chapterId: 'ch-2' }

function silence(samples: number) {
	const bytes = Buffer.alloc(44 + samples * 2)
	bytes.write('RIFF')
	bytes.writeUInt32LE(bytes.length - 8, 4)
	bytes.write('WAVEfmt ', 8)
	bytes.writeUInt32LE(16, 16)
	bytes.writeUInt16LE(1, 20)
	bytes.writeUInt16LE(1, 22)
	bytes.writeUInt32LE(8000, 24)
	bytes.writeUInt32LE(16000, 28)
	bytes.writeUInt16LE(2, 32)
	bytes.writeUInt16LE(16, 34)
	bytes.write('data', 36)
	bytes.writeUInt32LE(samples * 2, 40)
	return bytes
}

it('freezes only referenced tracks across catalogue removal, installation and editable import', async () => {
	const root = await tempdir('scene-music-')
	using p = await makeProject(join(root, 'book'))
	const file = musicCatalogueFile(volumeId, workId)
	const bytes = silence(800)
	const track: MusicTrack = {
		id: 'quiet',
		title: '静',
		mood: '安静',
		extension: 'wav',
		bytes: bytes.length,
		contentId: sha(bytes),
	}
	const unused = {
		...track,
		id: 'unused',
		contentId: sha(silence(128)),
		bytes: 300,
	}
	await p.write(file, { music: [track, unused] })
	const path = workMusicPath(volumeId, workId, track)
	await p.writeFile(workMusicPath(volumeId, workId, unused), silence(128))
	await scene(p, '@music unknown\n: 灯下。 #cafe')
	expect((await publishChapter(p, ref, 'production')).changed).toBe(false)
	await scene(p, '@sound rain\n@music quiet\n: 灯下。 #cafe')
	await p.writeFile(path, Buffer.alloc(bytes.length))
	expect((await publishChapter(p, ref, 'production')).changed).toBe(false)
	await p.writeFile(path, bytes)
	expect((await publishChapter(p, ref, 'production')).changed).toBe(true)
	await scene(p, '@music quiet\n: 月下。 #ca11', second.chapterId)
	expect((await publishChapter(p, second, 'production')).changed).toBe(true)
	await p.write(file, { music: [] })
	expect(snapshot(p.database, workId, chapterId)?.scene.music).toEqual([track])
	const key = `player/${track.contentId}.wav`
	const cache = join(root, 'cache')
	expect((await loadPlayerChapter(p.root, workId, cache)).music).toEqual({
		quiet: key,
	})
	expect(await readFile(join(cache, key))).toEqual(bytes)
	await p.writeFile(path, Buffer.alloc(bytes.length))
	const damaged = await loadPlayerChapter(p.root, workId, cache)
	expect(damaged.script).toContain('灯下')
	expect(damaged.music?.quiet).toBeUndefined()
	await expect(
		previewExport({ projectRoot: p.root, scope }),
	).rejects.toMatchObject({ code: 'invalid_selection' })
	await p.writeFile(path, bytes)
	const preview = await previewExport({ projectRoot: p.root, scope })
	expect(preview.volumes[0].works[0].assetStats.music).toEqual({
		count: 1,
		bytes: bytes.length,
	})
	expect(
		preview.entries
			.filter((e) => e.path.includes('/music/'))
			.map((e) => e.path),
	).toEqual([path])
	const destination = join(root, 'sound.novelive')
	await exportProject({ manifestId: preview.manifestId, destination })
	using archive = await openPackage(destination)
	expect(archive.works[0].work).toMatchObject({
		formatVersion: 1,
		minReaderVersion: 3,
		music: [track],
	})
	const library = await InstalledPackages.open(root, root)
	const inspection = await library.inspectPackage(destination)
	await library.install(destination, [], inspection.packageId, direct, noTrash)
	const installed = await library.chapter(workId, 1, second.chapterId)
	expect(installed.music).toEqual({ quiet: key })
	expect(installed.registry.entries).toEqual([])
	const copy = await importProject(archive, root, root)
	const id = copy.workIds[0]
	using fork = await DomainProject.open(copy.projectRoot)
	expect(
		(await fork.read(projectFiles.work(volumeId, id))).music,
	).toBeUndefined()
	expect(await readMusicCatalogue(fork, volumeId, id)).toEqual([track])
	expect((await loadPlayerChapter(fork.root, id, cache)).music).toEqual({
		quiet: key,
	})
	const corrupt = join(root, 'damaged.novelive')
	const entries = []
	for (const name of archive.entries()) {
		if (name === 'mimetype') continue
		const data =
			name === path
				? Buffer.alloc(bytes.length)
				: await buffer(await archive.openEntry(name))
		entries.push({ path: name, data })
	}
	await exportPackage({ destination: corrupt, works: archive.works, entries })
	using broken = await openPackage(corrupt)
	await expect(importProject(broken, root, root)).rejects.toMatchObject({
		code: 'corrupt_package',
	})
})

it('导入卡取首个可玩章的开篇，忽略剧透摘要、演出标记和 150 字后的正文', async () => {
	const root = await tempdir('installed-excerpt-')
	using p = await makeProject(join(root, 'book'))
	const digest = projectFiles.digest(volumeId)
	await p.write(digest, {
		formatVersion: 1,
		volumeId,
		summary: '结局：信没寄到。',
	})
	const opening = '雪'.repeat(146)
	await scene(
		p,
		`@sound rain\n: {em}平安夜{/em} #ca11\n: ${opening}𠮷后文 #cafe`,
		second.chapterId,
	)
	expect((await publishChapter(p, second, 'production')).changed).toBe(true)
	const preview = await previewExport({ projectRoot: p.root, scope })
	expect(preview.entries.some((e) => e.path === digest.path)).toBe(true)
	const destination = join(root, 'opening.novelive')
	await exportProject({ manifestId: preview.manifestId, destination })
	const library = await InstalledPackages.open(root, root)
	const { packageId } = await library.inspectPackage(destination)
	await library.install(destination, [], packageId, direct, noTrash)
	expect((await library.outline(workId, 1)).excerpt).toBe(`平安夜${opening}…`)
})

it.each([
	['平安夜。', '「雪が降る。」', '平安夜。「雪が降る。」'],
	['It snowed.', '“Stay here!”', 'It snowed. “Stay here!”'],
])('导入卡在最后一个完整句末收尾：%s', async (first, next, expected) => {
	const root = await tempdir('installed-sentences-')
	using p = await makeProject(join(root, 'book'))
	await scene(
		p,
		`: ${first} #ca11\n: ${next} #ca12\n: ${'a'.repeat(150)} #ca13`,
	)
	expect((await publishChapter(p, ref, 'production')).changed).toBe(true)
	const preview = await previewExport({ projectRoot: p.root, scope })
	const destination = join(root, 'sentences.novelive')
	await exportProject({ manifestId: preview.manifestId, destination })
	const library = await InstalledPackages.open(root, root)
	const { packageId } = await library.inspectPackage(destination)
	await library.install(destination, [], packageId, direct, noTrash)
	expect((await library.outline(workId, 1)).excerpt).toBe(expected)
})

it('does not repackage a music file as a visual through an edited registry', async () => {
	using p = await makeProject(join(await tempdir('scene-visual-'), 'book'))
	const data = silence(128)
	const path = `volumes/${volumeId}/works/${workId}/assets/music/${sha(data)}.wav`
	await p.writeFile(path, data)
	await p.write(
		projectFiles.assetRegistry({ level: 'work', volumeId, workId }),
		{
			formatVersion: 1,
			entries: [
				{
					id: 'bridge/day',
					type: 'location',
					status: 'drawn',
					aliases: [],
					path,
				},
			],
		},
	)
	await scene(p, '@bg bridge/day\n: 石桥。 #cafe')
	expect(await publishChapter(p, ref, 'production')).toMatchObject({
		changed: false,
		publication: { missingRefs: ['bridge/day'] },
	})
	expect(snapshot(p.database, workId, chapterId)).toBeUndefined()
})

it('raises the reader floor for explicit silence, not dialogue, unused tracks or removed cues', async () => {
	const root = await tempdir('scene-reader-')
	using p = await makeProject(join(root, 'book'))
	await p.write(musicCatalogueFile(volumeId, workId), {
		music: [
			{
				id: 'unused',
				title: '静',
				mood: '',
				contentId: sha(silence(128)),
				bytes: 300,
				extension: 'wav',
			},
		],
	})
	for (const [lines, reader] of [
		[': 文字 @sound rain 和 @music unused #cafe', 1],
		['@sound none\n: 灯下。 #cafe', 3],
		['@music none\n: 月下。 #cafe', 3],
		[': 月下。 #cafe', 1],
	] as const) {
		await scene(p, lines)
		expect((await publishChapter(p, ref, 'production')).changed).toBe(true)
		const preview = await previewExport({ projectRoot: p.root, scope })
		const destination = join(root, `${preview.manifestId}.novelive`)
		await exportProject({ manifestId: preview.manifestId, destination })
		using archive = await openPackage(destination)
		expect(archive.works[0].work.minReaderVersion).toBe(reader)
		expect(archive.works[0].work.music).toBeUndefined()
		expect(preview.volumes[0].works[0].assetStats.music).toBeUndefined()
	}
})
it('C03 C40 C44 B12 S25 S46 S47 R:595–596,622 · 仅第二章有发布，冻结条目逐字节、来源、目录及另存身份一致', async () => {
	await replayScenario(async (h, p) => {
		const projectRoot = p.root
		const root = join(projectRoot, '..')
		const destination = join(root, 'full.novelive')
		const library = await InstalledPackages.open(root, root)
		const illustration = await picture('#123456')
		for (const path of [
			'source/images/body.png',
			'source/images/extra.png',
			'source/references/visual-01.png',
			'assets/style/local/01.png',
			'attachments/notes.txt',
			'candidates/rejected.webp',
			'source/original.txt',
		])
			await p.writeFile(
				path,
				path.endsWith('body.png') ? illustration : '禁止混入',
			)
		const refImage = {
			position: 'after',
			order: 0,
			contentRef: { path: 'source/images/body.png', contentId: 'body' },
		}
		p.database
			.prepare(
				'UPDATE source_anchor SET body=?,images_json=? WHERE original_chapter_id=?',
			)
			.run('第二章可分享', JSON.stringify([refImage]), second.chapterId)
		p.database
			.prepare('UPDATE source_anchor SET body=? WHERE original_chapter_id=?')
			.run('禁止混入', chapterId)
		await scene(p, ': 禁止混入 #bb11')
		await scene(p, ': 明月。 #cafe', second.chapterId)
		expect((await publishChapter(p, second, 'production')).changed).toBe(true)
		const publication = await h.call('workflow.publication', {
			workId,
			chapterId: second.chapterId,
		})
		expect(publication).toMatchObject({ playable: true, published: true })
		expect(
			(await h.call('workflow.publication', { workId, chapterId })).playable,
		).toBe(false)
		await scene(p, ': 禁止混入 #cafe', second.chapterId)
		const off = await previewExport({ projectRoot, scope })
		expect(off.entries.some((e) => e.path.startsWith('source/'))).toBe(false)
		const preview = await previewExport({
			projectRoot,
			scope,
			includeSource: true,
		})
		const { manifestId, entries } = preview
		const release = preview.volumes[0].works[0]
		expect(release).toMatchObject({
			volumeId,
			workId,
			order: 0,
			version: 1,
			chapterCount: 2,
			playableCount: 1,
			chapters: [
				{
					chapterId,
					order: 0,
					content: 'directory_only',
					publicationId: null,
					chapterRevision: null,
					sceneRefs: [],
					assetRefs: [],
					placeholderIds: [],
				},
				{
					chapterId: second.chapterId,
					order: 1,
					content: 'playable',
					publicationId: publication.publicationId,
					chapterRevision: publication.chapterRevision,
					sceneRefs: [projectFiles.scene(second, sceneId)],
				},
			],
		})
		expect(release.sourceEntries).toEqual([
			`source/chapters/${workId}-ch-2.txt`,
			`source/images/${sha(illustration)}.png`,
		])
		expect(
			entries.filter((e) => e.path.startsWith('source/')).map((e) => e.path),
		).toEqual(release.sourceEntries)
		expect(
			entries.some((e) =>
				/attachments|candidates|references|original|local|extra/.test(e.path),
			),
		).toBe(false)
		await p.writeFile('source/images/body.png', '预览后已修改')
		const cancellation = new AbortController()
		await expect(
			exportProject({
				manifestId,
				destination,
				signal: cancellation.signal,
				onProgress: (done) => {
					if (done === 2) cancellation.abort()
				},
			}),
		).rejects.toMatchObject({ code: 'cancelled' })
		await expect(stat(destination)).rejects.toMatchObject({ code: 'ENOENT' })
		expect((await p.read(projectFiles.work(volumeId, workId))).version).toBe(0)
		const progress: number[][] = []
		expect(
			await exportProject({
				manifestId,
				destination,
				onProgress: (n, total) => progress.push([n, total]),
			}),
		).toEqual([{ workId, version: 1 }])
		expect(progress.at(-1)).toEqual([entries.length, entries.length])
		for (const expired of [manifestId, off.manifestId])
			await expect(
				exportProject({ manifestId: expired, destination }),
			).rejects.toMatchObject({ code: 'stale_export' })
		using archive = await openPackage(destination)
		expect([...archive.entries()].sort()).toEqual(
			entries.map((e) => e.path).sort(),
		)
		for (const entry of entries) {
			const bytes = await buffer(await archive.openEntry(entry.path))
			expect({ sha256: sha(bytes), bytes: bytes.length }).toEqual({
				sha256: entry.sha256,
				bytes: entry.bytes,
			})
			expect(bytes.includes('禁止混入')).toBe(false)
		}
		expect(
			(
				await buffer(await archive.openEntry(release.sourceEntries[0]))
			).toString(),
		).toBe('第二章可分享')
		const inspection = await library.inspectPackage(destination)
		expect(inspection.works[0]).toMatchObject({
			relation: 'new',
			work: { workId, version: 1 },
			chapters: release.chapters,
			coverRef: null,
		})
		await library.install(
			destination,
			[],
			inspection.packageId,
			direct,
			noTrash,
		)
		expect(await library.outline(workId, 1)).toEqual({
			...release,
			excerpt: '明月。',
		})
		expect(await library.list()).toMatchObject([
			{ workId, version: 1, chapters: 2, published: 1, playableCount: 1 },
		])
		await expect(library.chapter(workId, 1, chapterId)).rejects.toMatchObject({
			code: 'unpublished',
		})
		const selected = await library.chapter(workId, 1, second.chapterId)
		expect(selected).toMatchObject({
			linked: false,
			publication: { publicationId: publication.publicationId },
			chapter: { chapterId: second.chapterId },
		})
		expect(selected.script).toContain('明月。')
		expect((await library.chapter(workId, 1)).script).toEqual(selected.script)
		const copy = await importProject(archive, root, root)
		const forkId = copy.workIds[0]
		using fork = await DomainProject.open(copy.projectRoot)
		const work = await fork.read(projectFiles.work(volumeId, forkId))
		expect(forkId).not.toBe(workId)
		expect(work).toMatchObject({ sourceWorkId: workId, version: 0 })
		expect(work.chapterIds).toHaveLength(2)
		expect(work.chapterIds).not.toContain(chapterId)
		expect((await fork.read(projectFiles.series)).seriesId).not.toBe(
			preview.seriesId,
		)
		const mapped = work.chapterIds[1]
		const doc = await fork.read(
			projectFiles.chapter({ volumeId, workId: forkId, chapterId: mapped }),
		)
		expect(doc).toMatchObject({
			sourceChapterId: second.chapterId,
			sourcePublicationId: publication.publicationId,
		})
		expect(
			snapshot(fork.database, forkId, mapped)?.publication.publicationId,
		).not.toBe(publication.publicationId)
		expect(
			(
				await loadPlayerChapter(
					copy.projectRoot,
					forkId,
					join(root, 'cache'),
					mapped,
				)
			).script,
		).toEqual(selected.script)
		expect(
			await readFile(
				join(copy.projectRoot, projectFiles.chapterText(mapped)),
				'utf8',
			),
		).toBe('第二章可分享')
		expect(await library.outline(workId, 1)).toEqual({
			...release,
			excerpt: '明月。',
		})
	})
})
it('C39 C42 · 真实回放占位图，按实际引用去重、统计字节，查验和另存保持封面与占位来源', async () => {
	await replayScenario(
		async (h, p) => {
			const assetId = 'cg-stone'
			const place = 'bridge/day'
			pending(p, assetId)
			await replaceAssetWithLocalUpload(p, {
				workId,
				volumeId,
				assetId: place,
				kind: 'location',
				imageData: await picture('teal'),
				targetRevision: 0,
				metadata: { locationId: 'bridge' },
			})
			await scene(p, `@bg ${place}\n@cg ${assetId}\n: 石桥灯火。 #1111`)
			await plan(h, p, { gate: true })
			await start(h)
			const { binding } = await failure(h, assetId)
			await h.call('workflow.asset.usePlaceholder', binding)
			const root = join(p.root, '..')
			const preview = await previewExport({ scope, projectRoot: p.root })
			const release = preview.volumes[0].works[0]
			const [chapter] = release.chapters
			expect(chapter.placeholderIds).toEqual([assetId])
			expect(preview.warnings).toContainEqual(
				expect.objectContaining({
					workId,
					chapterId,
					assetId,
					reason: 'placeholder',
				}),
			)
			const art = preview.entries.find((e) => e.path === chapter.assetRefs[0])
			expect(art?.bytes).toBeGreaterThan(0)
			expect(release.assetStats.background).toEqual({
				count: 1,
				bytes: art?.bytes,
			})
			expect(release.coverRef).toMatch(/assets\/style\/main-visual\.webp$/)
			const destination = join(root, 'placeholder.novelive')
			await exportProject({ manifestId: preview.manifestId, destination })
			const library = await InstalledPackages.open(root, root)
			const { works, packageId } = await library.inspectPackage(destination)
			expect(works[0]).toMatchObject({
				assetStats: release.assetStats,
				coverRef: release.coverRef,
			})
			await library.install(destination, [], packageId, direct, noTrash)
			expect(
				(await library.chapter(workId, 1, chapterId)).publication
					?.placeholderIds,
			).toEqual([assetId])
			using archive = await openPackage(destination)
			const copy = await importProject(archive, root, root)
			const [id] = copy.workIds
			const result = await loadPlayerChapter(
				copy.projectRoot,
				id,
				join(root, 'cache'),
			)
			expect(result.publication?.placeholderIds).toEqual([assetId])
			expect(result.registry.entries.some((e) => e.id === place)).toBe(true)
			const frozen = snapshot(p.database, workId, chapterId)?.assets.find(
				(e) => e.id === place,
			)
			if (!frozen) throw new Error('发布引用缺失')
			await p.removeFile(frozen.path)
			const missing = await previewExport({ scope, projectRoot: p.root })
			expect(missing.warnings).toContainEqual(
				expect.objectContaining({
					workId,
					chapterId,
					assetId: place,
					reason: 'missing',
				}),
			)
			expect(missing.volumes[0].works[0].chapters[0]).toMatchObject({
				content: 'directory_only',
				publicationId: null,
				assetRefs: [],
				sceneRefs: [],
			})
			expect(
				(await library.chapter(workId, 1, chapterId)).publication
					?.placeholderIds,
			).toEqual([assetId])
		},
		(p, _b, mode) => ({ ...artTransport(p, mode), offlineTurn: assistant }),
	)
}, 30000)
function snap(position: SentenceRef): StageSnapshot {
	return {
		position,
		stage: { ...emptyStage(), text: { kind: 'narration', content: [] } },
		active: [],
	}
}
it('C41 C43 C45 S47 S48 R:623–626 · A、B 更新仅批准 A，新作 C，同时保留 B 存档和复合身份', async () => {
	const root = await tempdir('v8-import-')
	try {
		using p = await makeProject(join(root, 'book'))
		const series = { level: 'series' } as const
		const library = await InstalledPackages.open(root, root)
		const store = new FileProgressStore(root)
		const dir = projectFiles.volume(volumeId)
		const base = await p.read(projectFiles.work(volumeId, workId))
		const add = async (id: string) => {
			const volume = await p.read(dir)
			await p.write(dir, { ...volume, workIds: [...volume.workIds, id] })
			await p.write(projectFiles.work(volumeId, id), {
				...base,
				title: '目录作品',
				workId: id,
				chapterIds: [chapterId],
			})
			await p.write(
				projectFiles.chapter({ ...ref, workId: id }),
				await p.read(projectFiles.chapter(ref)),
			)
		}
		await add(workB)
		await publishChapter(p, ref, 'production')
		const pack = async (name: string) => {
			const destination = join(root, `${name}.novelive`)
			const { manifestId } = await previewExport({
				projectRoot: p.root,
				scope: series,
			})
			await exportProject({ manifestId, destination })
			return destination
		}
		const one = await pack('one')
		const first = await library.inspectPackage(one)
		const copy: number[][] = [],
			extract: number[][] = []
		await library.install(one, [], first.packageId, direct, noTrash, {
			onCopy: (n, t) => copy.push([n, t]),
			onProgress: (n, t) => extract.push([n, t]),
		})
		const size = (await stat(one)).size
		expect(copy.at(-1)).toEqual([size, size])
		expect(extract.at(-1)?.[0]).toBeGreaterThan(0)
		expect(extract.at(-1)?.[0]).toBe(extract.at(-1)?.[1])
		expect(
			(await library.inspectPackage(one)).works.map((e) => e.relation),
		).toEqual(['current', 'current'])
		const only = await library.outline(workB, 1)
		expect(only.excerpt).toBeUndefined()
		expect(only).toMatchObject({
			playableCount: 0,
			chapterCount: 1,
			chapters: [{ content: 'directory_only' }],
		})
		await expect(library.chapter(workB, 1, chapterId)).rejects.toMatchObject({
			code: 'unpublished',
		})
		const current = { chapterId, sceneId, sentenceId: 'aaaa' }
		const gone = { ...current, sceneId: '87654321' }
		const quick = { kind: 'quick' } as const
		const key = packageProgressId(workId),
			other = packageProgressId(workB)
		const image = await picture('#654321')
		const save = await store.saveSlot(key, quick, snap(current), image)
		const saves = Array.from({ length: 62 }, (_, i) => ({
			...save,
			slot: { kind: 'manual' as const, slot: i + 1 },
			snapshot: snap(i === 0 ? gone : current),
		}))
		await store.save(key, {
			mainline: current,
			read: [current, gone],
			saves: [save, ...saves],
		})
		expect(workProgress.check(await store.load(key))).toBe(true)
		expect((await store.load(key))?.saves).toHaveLength(63)
		await store.renameSlot(key, saves[61].slot, '灯下')
		await store.saveSlot(other, quick, snap(gone), image)
		const untouched = await store.load(other)
		await add(workC)
		const two = await pack('two')
		const update = await library.inspectPackage(two)
		expect(update.works.map((e) => e.relation)).toEqual([
			'update',
			'update',
			'new',
		])
		const approval = { workId, incomingVersion: 2, installedVersion: 1 }
		const choose = (
			id: string,
			approvals: (typeof approval)[],
			opts?: Parameters<InstalledPackages['install']>[5],
		) =>
			library.install(
				two,
				approvals,
				id,
				async (migrations, publish) => {
					expect(migrations.map((m) => m.workId)).toEqual([workId])
					await store.migrateAndPublish(
						migrations.map((m) => ({
							workId: packageProgressId(m.workId),
							fromVersion: m.installedVersion,
							toVersion: m.incomingVersion,
							chapters: m.chapters,
						})),
						publish,
					)
				},
				noTrash,
				opts,
			)
		await expect(choose(first.packageId, [approval])).rejects.toMatchObject({
			code: 'stale_import',
		})
		for (const bad of [
			[approval, approval],
			[{ ...approval, workId: workC }],
			[{ ...approval, incomingVersion: 5 }],
		]) {
			await expect(choose(update.packageId, bad)).rejects.toMatchObject({
				code: 'invalid_selection',
			})
		}
		const cancel = new AbortController()
		await expect(
			choose(update.packageId, [approval], {
				signal: cancel.signal,
				onProgress: (n) => {
					if (n > 0) cancel.abort()
				},
			}),
		).rejects.toMatchObject({ code: 'cancelled' })
		expect(library.hasVersion(workId, 1)).toBe(true)
		expect(library.hasVersion(workC, 1)).toBe(false)
		expect(await choose(update.packageId, [approval])).toEqual({
			installed: [
				{ workId, version: 2 },
				{ workId: workC, version: 1 },
			],
			skipped: [{ workId: workB, reason: 'not_approved' }],
		})
		await expect(choose(update.packageId, [approval])).rejects.toMatchObject({
			code: 'stale_import',
		})
		expect(await library.outline(workB, 1)).toEqual(only)
		expect(await store.load(other)).toEqual(untouched)
		expect(await store.loadLegacySaves(other)).toEqual([])
		const migrated = await store.load(key)
		expect(migrated).toMatchObject({ mainline: current, read: [current] })
		expect(migrated?.saves).toHaveLength(62)
		expect(migrated?.saves[0].slot).toEqual(quick)
		expect(migrated?.saves.at(-1)?.label).toBe('灯下')
		expect(await store.loadLegacySaves(key)).toMatchObject([
			{ version: 1, saves: [{ snapshot: { position: gone } }] },
		])
		await store.deleteLegacySave(key, 1, saves[0].slot)
		expect(await store.loadLegacySaves(key)).toEqual([])
		await store.deleteSlot(key, saves[61].slot)
		expect((await store.load(key))?.saves).toHaveLength(61)
		const old = await library.inspectPackage(one)
		expect(old.works.map((e) => e.relation)).toEqual(['older', 'current'])
		const before = await readFile(join(root, 'installed-works/library.json'))
		expect(
			(await library.install(one, [], old.packageId, direct, noTrash))
				.installed,
		).toEqual([])
		expect(await readFile(join(root, 'installed-works/library.json'))).toEqual(
			before,
		)
		using archive = await openPackage(two)
		const mixed = join(root, 'mixed.novelive')
		const data = silence(128)
		const track: MusicTrack = {
			id: 'unused',
			title: '静',
			mood: '',
			extension: 'wav',
			bytes: data.length,
			contentId: sha(data),
		}
		const path = workMusicPath(volumeId, workB, track)
		const entries = [{ path, data }]
		for (const name of archive.entries()) {
			if (name === 'mimetype') continue
			let bytes = await buffer(await archive.openEntry(name))
			if (name === projectFiles.work(volumeId, workB).path) {
				const work = JSON.parse(bytes.toString())
				bytes = Buffer.from(
					JSON.stringify({ ...work, minReaderVersion: 3, music: [track] }),
				)
			}
			entries.push({ path: name, data: bytes })
		}
		await exportPackage({ destination: mixed, works: archive.works, entries })
		const otherRoot = join(root, 'mixed')
		const otherLibrary = await InstalledPackages.open(otherRoot, otherRoot)
		const firstPackage = await otherLibrary.inspectPackage(one)
		await otherLibrary.install(one, [], firstPackage.packageId, direct, noTrash)
		const selection = await otherLibrary.inspectPackage(mixed)
		expect(
			await otherLibrary.install(
				mixed,
				[],
				selection.packageId,
				direct,
				noTrash,
			),
		).toMatchObject({ installed: [{ workId: workC }] })
		const added = (await readInstallations(otherRoot)).find(
			(w) => w.workId === workC,
		)
		if (!added) throw new Error('新作没有安装。')
		await expect(
			stat(join(installationsDirectory(otherRoot), added.installation, path)),
		).rejects.toMatchObject({ code: 'ENOENT' })
		const fork = await importProject(archive, root, root)
		expect(fork.workIds).toHaveLength(3)
		const status = await loadPlayerStatus(fork.projectRoot, fork.workIds[1])
		expect(status.chapters).toMatchObject([{ published: false }])
		expect(await store.load(other)).toEqual(untouched)
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})

it('设定集随作品包走，装包的人能扮演原作人物', () =>
	replayScenario(async (_, p) => {
		const file = projectFiles.character({ level: 'work', ...ref }, 'keeper')
		await p.write(file, {
			formatVersion: 1,
			entries: [
				{ id: 'keeper', name: '守灯人', aliases: [], status: 'confirmed' },
			],
		})
		const { entries } = await previewExport({
			projectRoot: p.root,
			scope: { level: 'work', volumeId, workId },
		})
		expect(entries.map(({ path }) => path)).toContain(file.path)
	}))
