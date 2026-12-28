import { createHash } from 'node:crypto'
import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	symlink,
	truncate,
	writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { formatVersion, projectFiles } from '@novelive/format/model'
import { afterEach, beforeEach, expect, it } from 'vitest'
import {
	type CreatorRuntime,
	createCreatorRuntime,
} from '../../../packages/creator/src/app/host'
import type {
	Command,
	CommandInput,
	CommandOutput,
} from '../../../packages/creator/src/contract'
import {
	maxMusicBytes,
	musicCatalogueFile,
	readPublishedMusic,
} from '../../../packages/creator/src/domain/music'
import { DomainProject } from '../../../packages/creator/src/domain/project'
import {
	importFileProject,
	reviseTxtProject,
} from '../../../packages/creator/src/import/bootstrap'
import { createTestCipher } from '../../fixtures/test-cipher'
import {
	scope,
	series,
	volume,
	work,
	workB,
	workA as workId,
	workPath,
} from '../../fixtures/work-packages/series'

const { volumeId } = scope
const signal = new AbortController().signal
let root: string
let path: string
let project: DomainProject
let runtime: CreatorRuntime

function silence(samples = 800) {
	const data = Buffer.alloc(44 + 2 * samples)
	data.write('RIFF')
	data.writeUInt32LE(data.length - 8, 4)
	data.write('WAVEfmt ', 8)
	data.writeUInt32LE(16, 16)
	data.writeUInt16LE(1, 20)
	data.writeUInt16LE(1, 22)
	data.writeUInt32LE(8000, 24)
	data.writeUInt32LE(16000, 28)
	data.writeUInt16LE(2, 32)
	data.writeUInt16LE(16, 34)
	data.write('data', 36)
	data.writeUInt32LE(2 * samples, 40)
	return data
}

const contentId = createHash('sha256').update(silence()).digest('hex')

function start() {
	return createCreatorRuntime({
		dataDir: join(root, 'data'),
		generation: 1,
		cipher: createTestCipher(),
		keychainAvailable: true,
	})
}

function call<K extends Command>(name: K, input: CommandInput<K>) {
	return runtime.registry.run(name, input, signal) as Promise<CommandOutput<K>>
}

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'novelive-music-'))
	path = join(root, '留白.WAV')
	await writeFile(path, silence())
	await mkdir(join(root, 'data', 'projects'), { recursive: true })
	project = await DomainProject.create(join(root, 'project'), {
		...series,
		formatVersion,
		volumeIds: [volumeId],
	})
	await project.write(projectFiles.volume(volumeId), {
		...volume,
		formatVersion,
	})
	for (const id of [workId, workB]) {
		await project.write(projectFiles.work(volumeId, id), {
			...work,
			workId: id,
			formatVersion,
			chapterIds: [],
		})
		project.store.upsertWork({ volumeId, workId: id, title: work.title })
		await writeFile(join(root, 'data', 'projects', id), project.root)
	}
	runtime = start()
})

afterEach(async () => {
	await runtime.shutdown()
	project.close()
	await rm(root, { recursive: true, force: true })
})

it('只按本作内容去重；改曲名和情绪、改作品设置、重启和移除不破坏发布副本', async () => {
	expect(await call('music.list', { workId })).toEqual({ music: [] })
	const input = { workId, path, authorized: true, contentId } as const
	const {
		music: [track],
	} = await call('music.import', input)
	expect(track).toEqual({
		id: `music_${contentId.slice(0, 24)}`,
		title: '留白',
		mood: '',
		extension: 'wav',
		bytes: silence().length,
		contentId,
	})
	const stored = `${dirname(workPath)}/assets/music/${contentId}.wav`
	expect(await project.readFile(stored)).toEqual(silence())
	expect(await call('music.list', { workId: workB })).toEqual({ music: [] })
	const settings = await call('workSettings.get', { workId })
	const [changed] = await Promise.all([
		call('music.update', {
			workId,
			id: track.id,
			title: ' 雪 ',
			mood: ' 安宁 ',
		}),
		call('workSettings.save', {
			workId,
			revision: settings.revision,
			patch: { adaptation: 'faithful' },
		}),
	])
	expect(changed.music).toEqual([{ ...track, title: '雪', mood: '安宁' }])
	const copy = join(root, 'renamed.wav')
	await writeFile(copy, silence())
	expect(
		await call('music.import', { ...input, path: copy, mood: '急促' }),
	).toEqual(changed)
	await runtime.shutdown()
	runtime = start()
	expect(await call('music.list', { workId })).toEqual(changed)
	expect((await call('workSettings.get', { workId })).settings.adaptation).toBe(
		'faithful',
	)
	expect(
		await readFile(
			join(project.root, musicCatalogueFile(volumeId, workId).path),
			'utf8',
		),
	).not.toContain(root)
	expect(await call('music.remove', { workId, id: track.id })).toEqual({
		music: [],
	})
	expect(await readPublishedMusic(project, stored, track)).toEqual(silence())
	await project.writeFile(stored, Buffer.alloc(silence().length))
	expect(await readPublishedMusic(project, stored, track)).toBeUndefined()
	expect(await call('music.import', input)).toEqual({ music: [track] })
	expect(await project.readFile(stored)).toEqual(silence())
})

it('拒绝无授权、外部路径、伪造和截断音频、超大文件，清单保持为空', async () => {
	await expect(
		runtime.registry.run('music.import', { workId, path, contentId }, signal),
	).rejects.toMatchObject({ code: 'invalid_config' })
	const load = (file: string) =>
		call('music.import', { workId, path: file, authorized: true, contentId })
	for (const file of [
		'https://example.invalid/x.mp3',
		'//server/share/a.wav',
		'\\\\host\\x.ogg',
		'local.wav',
	])
		await expect(load(file)).rejects.toBeDefined()
	for (const extension of ['mp3', 'ogg', 'png']) {
		const file = join(root, `renamed.${extension}`)
		await writeFile(file, silence())
		await expect(load(file)).rejects.toBeDefined()
	}
	await writeFile(path, silence(900))
	await expect(load(path)).rejects.toMatchObject({ code: 'proposal_conflict' })
	await truncate(path, 80)
	await expect(load(path)).rejects.toBeDefined()
	await truncate(path, maxMusicBytes + 1)
	await expect(load(path)).rejects.toBeDefined()
	expect(await call('music.list', { workId })).toEqual({ music: [] })
})

it('并发导入不互相覆盖；空曲名、换行情绪和其他作品的更新不会污染清单', async () => {
	const second = join(root, 'second.wav')
	await writeFile(second, silence(900))
	await Promise.all(
		[path, second].map((file, index) =>
			call('music.import', {
				workId,
				path: file,
				authorized: true,
				contentId: index
					? createHash('sha256').update(silence(900)).digest('hex')
					: contentId,
			}),
		),
	)
	const catalogue = await call('music.list', { workId })
	expect(catalogue.music.map((entry) => entry.title).sort()).toEqual([
		'second',
		'留白',
	])
	const input = { workId, id: catalogue.music[0].id, title: '雪', mood: '' }
	for (const changed of [{ title: ' ' }, { mood: '雨\n夜' }, { workId: workB }])
		await expect(
			call('music.update', { ...input, ...changed }),
		).rejects.toBeDefined()
	expect(await call('music.list', { workId })).toEqual(catalogue)
})

it('目录重排提交旧版作品文档也不覆盖刚导入的曲库', async () => {
	const file = projectFiles.work(volumeId, workId)
	const snapshot = await project.read(file)
	const catalogue = await call('music.import', {
		workId,
		path,
		authorized: true,
		contentId,
	})
	await project.write(file, { ...snapshot, chapterIds: ['ch-2', 'ch-1'] })
	expect(await call('music.list', { workId })).toEqual(catalogue)
	expect((await project.read(file)).chapterIds).toEqual(['ch-2', 'ch-1'])
})

it('重新核对原文并重建分卷后仍保留曲库和配乐内容', async () => {
	const sourcePath = join(root, 'book.md')
	await writeFile(sourcePath, '# 第一章\n\n大雪。\n')
	const book = await importFileProject({
		sourcePath,
		folder: root,
		title: '雪',
	})
	if (book.status !== 'ready') throw new Error('Expected ready project')
	const id = book.workIds[0]
	await writeFile(join(root, 'data', 'projects', id), book.projectDir)
	const catalogue = await call('music.import', {
		workId: id,
		path,
		authorized: true,
		contentId,
	})
	const revised = await reviseTxtProject(book.projectDir, {
		...book.layout,
		title: '雪夜',
	})
	expect(revised.status).toBe('ready')
	expect(await call('music.list', { workId: id })).toEqual(catalogue)
	using opened = await DomainProject.open(book.projectDir)
	const home = opened.store.getWork(id)
	if (!home) throw new Error('Expected work')
	const track = catalogue.music[0]
	const target = `${dirname(projectFiles.work(home.volumeId, id).path)}/assets/music/${contentId}.wav`
	expect(await readPublishedMusic(opened, target, track)).toEqual(silence())
})

it('音乐目录不能通过链接写出工程', async () => {
	const assets = join(project.root, dirname(workPath), 'assets')
	await mkdir(assets, { recursive: true })
	await symlink(root, join(assets, 'music'), 'junction')
	await expect(
		call('music.import', { workId, path, authorized: true, contentId }),
	).rejects.toMatchObject({ code: 'attachment_invalid' })
	await expect(call('music.list', { workId })).rejects.toMatchObject({
		code: 'attachment_invalid',
	})
	await expect(readFile(join(root, 'catalogue.json'))).rejects.toMatchObject({
		code: 'ENOENT',
	})
	await expect(readFile(join(root, `${contentId}.wav`))).rejects.toMatchObject({
		code: 'ENOENT',
	})
})
