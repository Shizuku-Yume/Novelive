import { createHash } from 'node:crypto'
import { basename, extname, posix } from 'node:path'
import {
	type MusicTrack,
	type ProjectDocument,
	projectFiles,
} from '@novelive/format/model'
import type { CommandInput } from '../../contract'
import { catalogue } from '../../contract/music'
import { existing } from '../../fs-error'
import { readLocalMusic } from '../../infra/music'
import {
	commitDomainWrite,
	type DomainProject,
	DomainProjectError,
	validateDomainDocument,
} from '../project'
import { assertMusicBytes, musicPath } from './validation'

export { maxMusicBytes } from '../../infra/music'
export { assertMusicBytes, musicPath } from './validation'

export function workMusicPath(
	volumeId: string,
	workId: string,
	track: MusicTrack,
) {
	return `${posix.dirname(projectFiles.work(volumeId, workId).path)}/${musicPath(track)}`
}

/** 发布与读取都要核对内容，不能只信任清单里的标识。 */
export async function readPublishedMusic(
	project: { readFile(path: string): Promise<Buffer> },
	path: string,
	track: MusicTrack,
) {
	const bytes = await existing(() => project.readFile(path))
	if (
		!bytes ||
		bytes.length !== track.bytes ||
		createHash('sha256').update(bytes).digest('hex') !== track.contentId
	)
		return
	try {
		assertMusicBytes(bytes, track.extension)
	} catch (error) {
		if (
			error instanceof DomainProjectError &&
			error.code === 'invalid_document'
		)
			return
		throw error
	}
	return bytes
}

function workVolume(project: DomainProject, workId: string) {
	const work = project.store.getWork(workId)
	if (!work) throw new DomainProjectError('not_found', '找不到作品。')
	return work.volumeId
}

// 工程清单与目录、设置分开提交，避免并行编辑覆盖 work.json。
// 只有发行包的 work.json 才携带实际引用的配乐。
export function musicCatalogueFile(
	volumeId: string,
	workId: string,
): ProjectDocument<{ music: MusicTrack[] }> {
	const directory = posix.dirname(projectFiles.work(volumeId, workId).path)
	return { path: `${directory}/assets/music/catalogue.json`, schema: catalogue }
}

export async function readMusicCatalogue(
	project: Pick<DomainProject, 'read'>,
	volumeId: string,
	workId: string,
) {
	const file = musicCatalogueFile(volumeId, workId)
	return (await existing(() => project.read(file)))?.music ?? []
}

export async function listMusic(project: DomainProject, workId: string) {
	return {
		music: await readMusicCatalogue(
			project,
			workVolume(project, workId),
			workId,
		),
	}
}

function editCatalogue(
	project: DomainProject,
	workId: string,
	edit: (music: MusicTrack[], volumeId: string) => boolean | Promise<boolean>,
) {
	return project.locks.withLock(`music:${workId}`, async () => {
		const volumeId = workVolume(project, workId)
		const music = await readMusicCatalogue(project, volumeId, workId)
		if (await edit(music, volumeId)) {
			const file = musicCatalogueFile(volumeId, workId)
			const document = validateDomainDocument(file, { music })
			await commitDomainWrite(project, {
				files: [[file.path, `${JSON.stringify(document, null, '\t')}\n`]],
				record: () => project.store.bumpWorkRevision(workId),
			})
		}
		return { music }
	})
}

function labels(title: string, mood = '') {
	title = title.trim()
	mood = mood.trim()
	if (!title || /[\r\n]/.test(title) || /[\r\n]/.test(mood))
		throw new DomainProjectError(
			'invalid_document',
			'请填写曲名，曲名和情绪不能换行。',
		)
	return { title, mood }
}

export async function importMusic(
	project: DomainProject,
	input: CommandInput<'music.import'>,
	signal: AbortSignal,
) {
	const { workId, path } = input
	const { bytes, extension } = await readLocalMusic(path)
	const contentId = createHash('sha256').update(bytes).digest('hex')
	if (contentId !== input.contentId)
		throw new DomainProjectError('conflict', '配乐文件已变化，请重新选择。')
	assertMusicBytes(bytes, extension)
	const id = `music_${contentId.slice(0, 24)}`
	return editCatalogue(project, workId, async (music, volumeId) => {
		signal.throwIfAborted()
		const duplicate = music.find((entry) => entry.contentId === contentId)
		if (!duplicate && music.some((entry) => entry.id === id))
			throw new DomainProjectError('conflict', '曲目标识已被占用。')
		const track = duplicate ?? {
			id,
			...labels(
				input.title ?? basename(path, extname(path)).slice(0, 120),
				input.mood,
			),
			contentId,
			extension,
			bytes: bytes.length,
		}
		// 先原子交付不可变内容，再提交可选清单。重复导入能修复丢失或损坏的文件，
		// 不覆盖已标注的曲名和情绪。移除清单条目时永不删除旧发布所依赖的内容。
		const target = workMusicPath(volumeId, workId, track)
		const previous = await existing(() => project.readFile(target))
		if (!previous?.equals(bytes)) await project.writeFile(target, bytes, signal)
		if (duplicate) return false
		music.push(track)
		return true
	})
}

function trackIndex(music: MusicTrack[], id: string) {
	const i = music.findIndex((track) => track.id === id)
	if (i < 0)
		throw new DomainProjectError('not_found', '曲目已移除，请刷新后重试。')
	return i
}

export function updateMusic(
	project: DomainProject,
	input: CommandInput<'music.update'>,
) {
	const { title, mood } = labels(input.title, input.mood)
	return editCatalogue(project, input.workId, (music) => {
		const track = music[trackIndex(music, input.id)]
		if (track.title === title && track.mood === mood) return false
		track.title = title
		track.mood = mood
		return true
	})
}

export function removeMusic(
	project: DomainProject,
	input: CommandInput<'music.remove'>,
) {
	return editCatalogue(project, input.workId, (music) => {
		music.splice(trackIndex(music, input.id), 1)
		return true
	})
}
