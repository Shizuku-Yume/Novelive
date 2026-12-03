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
	signal?: AbortSignal,
) {
	// IPC-12：被超越/被取消的装载在读大文件之前就退出——一份 4K 作品的
	// 首次播放要读数百 MB，取消后还闷头跑完就是纯浪费。
	if (signal?.aborted) throw { code: 'cancelled', message: '已取消' }
	const stats = await project.statFile(relative)
	if (signal?.aborted) throw { code: 'cancelled', message: '已取消' }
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
	if (signal?.aborted) throw { code: 'cancelled', message: '已取消' }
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

// 工程文件（work.json、chapter.json、场景、卷文件）读到 ENOENT 意味着
// 工程/作品已经不在——书库移除、卷合并重写、回收站挪目录的窗口里
// 都会撞上。与 openEditorWork/openBibleProject 同一约定：折算成 typed
// not_found，界面可解释可本地化，绝不把裸 ENOENT 漏给调用方。
// 素材拷贝的 ENOENT 不经过这里——copyOne 内部已经把它降级成占位。
async function typedNotFound<T>(load: () => Promise<T>): Promise<T> {
	try {
		return await load()
	} catch (error) {
		if (isFsError(error, 'ENOENT'))
			throw { code: 'not_found', message: '工程中找不到这部作品' }
		throw error
	}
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

export function loadPlayerStatus(directory: string, workId: string) {
	return typedNotFound(async () => {
		using project = await Project.open(directory)
		const { volumeId, work } = await playerWork(project, workId)
		return {
			chapters: await playerChapters(
				project,
				volumeId,
				workId,
				work.chapterIds,
			),
		}
	})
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

export function loadPlayerChapter(
	directory: string,
	workId: string,
	cacheDir: string,
	selectedChapterId?: string,
	signal?: AbortSignal,
) {
	return typedNotFound(async () => {
		using project = await Project.open(directory)
		const { volumeId, work } = await playerWork(project, workId)
		const chapters = await playerChapters(
			project,
			volumeId,
			workId,
			work.chapterIds,
		)
		if (!chapters.length)
			throw { code: 'unpublished', message: '作品还没有章节' }
		// 未指定章节时播第一章已发布章：章节顺序即制作顺序，创作者可以
		// 优先制作后面的章——第一章还在制作而第二章已发布是正常状态，
		// 播放器不能因为 ch1 没做完就把整部作品说成不可玩。实在没有
		// 已发布章时退回 chapterIds[0]，随后照旧以 unpublished 诚实拒绝。
		const chapterId =
			selectedChapterId ??
			chapters.find((chapter) => chapter.published)?.chapterId ??
			work.chapterIds[0]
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
		// 素材拷贝并行但有界（PLY-5）：一份 4K 作品的首次播放要拷贝数百 MB
		// 纹理，串行是分钟级等待；无界并行又会用数百个并发读写打满磁盘。
		// 4 路并发在 NVMe 与机械盘上都能吃满带宽而不互相抢占。
		const copyOne = async (entry: (typeof registry.entries)[number]) => {
			const missing = () => ({
				...entry,
				path: `player/unavailable/${createHash('sha256').update(`${project.root}/${entry.id}`).digest('hex')}${extname(entry.path)}`,
			})
			if (entry.status === 'pending') return missing()
			// 取消必须穿透素材拷贝的捕获——取消不是素材缺失，
			// 绝不能降级成占位图（那样播放的是半个章节）。
			if (signal?.aborted) throw { code: 'cancelled', message: '已取消' }
			try {
				const path = await cacheAsset(
					project,
					cacheDir,
					entry.path,
					extname(entry.path),
					signal,
				)
				return { ...entry, path }
			} catch (error) {
				if (isFsError(error, 'ENOENT') && !signal?.aborted) return missing()
				throw error
			}
		}
		const assets: (typeof registry.entries)[number][] = []
		const copying = new Set<Promise<void>>()
		// 开工即登记的全部拷贝任务：取消提前打断下面有界等待的循环时，
		// 已经在途的拷贝会以 cancelled 拒绝——必须有人等到它们全部落地
		// （settled 语义，见 player-loads.ts：加载 promise settle 之前
		// 不能留下浮空的拒绝），否则每次取消都是一串 unhandled rejection。
		const started: Promise<void>[] = []
		try {
			for (const [index, entry] of registry.entries.entries()) {
				const task = copyOne(entry).then((copied) => {
					assets[index] = copied
					copying.delete(task)
				})
				copying.add(task)
				started.push(task)
				// 有界等待也要能被取消打断：在途拷贝各自以 cancelled 快速
				// 拒绝，但 Promise.race 本身不感知 signal——检查后置位，
				// 取消后剩余的条目不再开工。
				if (copying.size >= 4) {
					if (signal?.aborted) throw { code: 'cancelled', message: '已取消' }
					await Promise.race(copying)
				}
			}
			await Promise.all(started)
		} catch (error) {
			// 无论错误来自哪一条拷贝（取消或其他），等全部已开工的任务
			// 落地再把第一个错误抛出去——拷贝的读写随 settle 真正停止。
			await Promise.allSettled(started)
			throw error
		}
		return {
			chapters,
			script,
			chapter,
			registry: { formatVersion: 1 as const, entries: assets },
			speakers,
			speakerNames,
			customMarks: work.settings.customMarks,
		}
	})
}
