import { createHash, randomUUID } from 'node:crypto'
import { mkdir, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import { type ChapterRef, projectFiles } from '@novelive/format/model'
import { isFsError } from '../fs-error'
import { Project } from './index'
import { chapterStates, isChapterPublished } from './publication'
import { resolveBible, resolveRegistry } from './series/resolve'

const chapterPhaseStatement =
	"SELECT phase FROM task WHERE work_id = ? AND ref_id = ? AND kind IN ('chapter', 'redo_chapter') ORDER BY seq DESC LIMIT 1"

async function playerChapters(
	project: Project,
	volumeId: string,
	workId: string,
	chapterIds: readonly string[],
) {
	const states = chapterStates(project, workId)
	return Promise.all(
		chapterIds.map(async (chapterId) => {
			const document = await project.read(
				projectFiles.chapter({ volumeId, workId, chapterId }),
			)
			const state = states.get(chapterId)
			const task = project.database
				.prepare(chapterPhaseStatement)
				.get(workId, chapterId)
			const phases: Record<string, string> = {
				write: '写作',
				review: '审稿',
				stage: '演出',
				await_draw: '出图',
				queued: '等待',
				done: '完成',
			}
			return {
				chapterId,
				title: document.title,
				published: isChapterPublished(
					states,
					chapterId,
					document.published ?? document.sceneIds.length > 0,
				),
				progress:
					state === 'producing'
						? `制作中 · ${phases[String(task?.phase)] ?? '等待'}`
						: state === 'published'
							? '已发布'
							: '等待',
			}
		}),
	)
}

type AssetFileIdentity = {
	dev: string
	ino: string
	ctimeNs: string
	sizeBytes: number
	hash: string
}

// Creator-process memo of the asset copies already written into each
// player cache, keyed by cache directory plus the asset's absolute path so
// it is bounded to one entry per asset per cache. Re-reading, re-hashing
// and re-copying every asset on every load is wasted work when nothing
// changed; a memo hit costs two stats instead. The identity fields are the
// file's device, inode, ctime and size: ctime changes on every content
// write — in-place or atomic replace, any size — and the nanosecond clock
// never repeats within one inode's lifetime, so unchanged bytes always hit
// and changed bytes always miss. Losing the memo on creator restart only
// means the first load after launch copies once more.
const assetMemo = new Map<string, AssetFileIdentity>()

// Copies one registry asset into the cache under its content hash and
// returns the cache-relative path. The copy is written to a temporary
// sibling and renamed into place atomically, so an interrupted write
// leaves nothing at the content address and a crash can never produce a
// truncated file a later load would trust. A memo hit therefore only has
// to stat the cache copy and compare its size: the only bytes ever placed
// under that name are the complete content, so a full-size file at the
// content address is that content — and a cache directory cleared or
// truncated outside the loader fails the stat instead.
async function cacheAsset(
	project: Project,
	cacheDir: string,
	relative: string,
	extension: string,
) {
	const stats = await project.statFile(relative)
	const identity = {
		dev: String(stats.dev),
		ino: String(stats.ino),
		ctimeNs: String(stats.ctimeNs),
		sizeBytes: Number(stats.size),
	}
	const key = `${cacheDir}\0${join(project.root, ...relative.split('/'))}`
	const memoized = assetMemo.get(key)
	if (
		memoized &&
		memoized.dev === identity.dev &&
		memoized.ino === identity.ino &&
		memoized.ctimeNs === identity.ctimeNs &&
		memoized.sizeBytes === identity.sizeBytes
	) {
		const path = `player/${memoized.hash}${extension}`
		const cached = await stat(join(cacheDir, path)).catch((error: unknown) => {
			if (isFsError(error, 'ENOENT')) return undefined
			throw error
		})
		if (cached && Number(cached.size) === memoized.sizeBytes) return path
	}
	const bytes = await project.readFile(relative)
	const hash = createHash('sha256').update(bytes).digest('hex')
	const path = `player/${hash}${extension}`
	const destination = join(cacheDir, path)
	await mkdir(dirname(destination), { recursive: true })
	const temporary = join(dirname(destination), `.${randomUUID()}.tmp`)
	await writeFile(temporary, bytes, { flag: 'wx' })
	await rename(temporary, destination)
	assetMemo.set(key, { ...identity, hash })
	return path
}

async function playerWork(project: Project, workId: string) {
	const series = await project.read(projectFiles.series)
	for (const volumeId of series.volumeIds) {
		const volume = await project.read(projectFiles.volume(volumeId))
		if (!volume.workIds.includes(workId)) continue
		return {
			volumeId,
			work: await project.read(projectFiles.work(volumeId, workId)),
		}
	}
	throw { code: 'not_found', message: '工程中找不到这部作品' }
}

export async function loadPlayerStatus(directory: string, workId: string) {
	using project = await Project.open(directory)
	const { volumeId, work } = await playerWork(project, workId)
	return {
		chapters: await playerChapters(project, volumeId, workId, work.chapterIds),
	}
}

async function readPlayerScript(project: Project, ref: ChapterRef) {
	const chapter = await project.read(projectFiles.chapter(ref))
	const scripts = await Promise.all(
		chapter.sceneIds.map(async (sceneId) =>
			(await project.readFile(projectFiles.scene(ref, sceneId))).toString(
				'utf8',
			),
		),
	)
	return { chapter, script: scripts.join('\n\n') }
}

async function readPlayerResources(
	project: Project,
	volumeId: string,
	workId: string,
) {
	const scope = { level: 'work', volumeId, workId } as const
	const [bible, registry] = await Promise.all([
		resolveBible(project, scope),
		resolveRegistry(project, scope),
	])
	const characters = bible.character.map(({ id, name }) => [id, name] as const)
	return {
		registry,
		speakers: characters.map(([id]) => id),
		speakerNames: Object.fromEntries(characters),
	}
}

export async function* loadPlayerCompilation(
	directory: string,
	workId: string,
	chapterIds: readonly string[],
) {
	using project = await Project.open(directory)
	const { volumeId, work } = await playerWork(project, workId)
	const resources = await readPlayerResources(project, volumeId, workId)
	for (const chapterId of chapterIds) {
		yield {
			chapterId,
			...(await readPlayerScript(project, { volumeId, workId, chapterId })),
			...resources,
			customMarks: work.settings.customMarks,
		}
	}
}

export async function loadPlayerChapter(
	directory: string,
	workId: string,
	cacheDir: string,
	selectedChapterId?: string,
) {
	using project = await Project.open(directory)
	const { volumeId, work } = await playerWork(project, workId)
	const chapters = await playerChapters(
		project,
		volumeId,
		workId,
		work.chapterIds,
	)
	if (!chapters.length) throw { code: 'unpublished', message: '作品还没有章节' }
	const chapterId =
		selectedChapterId ??
		(work.derivedFrom
			? chapters.find((chapter) => chapter.published)?.chapterId
			: work.chapterIds[0])
	const selected = chapters.find((chapter) => chapter.chapterId === chapterId)
	if (chapterId !== undefined && !selected)
		throw { code: 'not_found', message: '找不到这一章' }
	if (chapterId === undefined || !selected?.published)
		throw { code: 'unpublished', message: '章节尚未发布' }
	const [{ chapter, script }, { registry, speakers, speakerNames }] =
		await Promise.all([
			readPlayerScript(project, { volumeId, workId, chapterId }),
			readPlayerResources(project, volumeId, workId),
		])
	const assets = await Promise.all(
		registry.entries.map(async (entry) => {
			const missing = () => ({
				...entry,
				path: `player/unavailable/${createHash('sha256').update(`${project.root}/${entry.id}`).digest('hex')}${extname(entry.path)}`,
			})
			if (entry.status === 'pending') return missing()
			try {
				const path = await cacheAsset(
					project,
					cacheDir,
					entry.path,
					extname(entry.path),
				)
				return { ...entry, path }
			} catch (error) {
				if (isFsError(error, 'ENOENT')) return missing()
				throw error
			}
		}),
	)
	return {
		chapters,
		script,
		chapter,
		registry: { formatVersion: 1 as const, entries: assets },
		speakers,
		speakerNames,
		customMarks: work.settings.customMarks,
	}
}
