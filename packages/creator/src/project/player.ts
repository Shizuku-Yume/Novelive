import { createHash, randomUUID } from 'node:crypto'
import { mkdir, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import {
	type ChapterRef,
	type MusicTrack,
	projectFiles,
	type Work,
} from '@novelive/format/model'
import { withStature } from '../domain/assets'
import { readPublishedMusic, workMusicPath } from '../domain/music'
import {
	type ChapterSnapshot,
	nameplateRules,
	snapshot,
} from '../domain/publication'
import { isFsError, isStorageError } from '../fs-error'
import { deriveAccentFromImage } from '../models'
import { Project } from './document'
import { ProjectError } from './error'
import { chapterStates, isChapterPublished } from './publication'
import { resolveWorkMainVisualPath } from './series/main-visual'
import { resolveBible, resolveRegistry } from './series/resolve'

const chapterProgressLabels: Record<string, string> = {
	pending: '等待',
	writing: '制作中 · 写作',
	reviewing: '制作中 · 审稿',
	directing: '制作中 · 演出',
	illustrating: '制作中 · 出图',
	ready: '制作中 · 完成',
	published: '已发布',
	needs_attention: '等待',
}

async function playerChapters(
	project: Project,
	volumeId: string,
	workId: string,
	chapterIds: readonly string[],
) {
	const states = chapterStates(project, workId)
	return Promise.all(
		chapterIds
			.filter((id) => states.get(id)?.participates !== false)
			.map(async (chapterId) => {
				const publishedSnapshot = snapshot(project.database, workId, chapterId)
				if (publishedSnapshot)
					return {
						chapterId,
						title: publishedSnapshot.scene.chapter.title,
						published: true,
						playable: true,
						progress: '已发布',
						publication: publishedSnapshot.publication,
					}
				const document = await project.read(
					projectFiles.chapter({ volumeId, workId, chapterId }),
				)
				const published = isChapterPublished(
					states,
					chapterId,
					document.published ?? document.sceneIds.length > 0,
				)
				const state = states.get(chapterId)
				const progress = published
					? '已发布'
					: state
						? (chapterProgressLabels[state.status] ?? '等待')
						: '等待'
				return {
					chapterId,
					title: document.title,
					published,
					playable: published,
					progress,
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
	track?: MusicTrack,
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
		(!track ||
			(memoized.hash === track.contentId &&
				track.bytes === identity.sizeBytes)) &&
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
	const bytes = track
		? await readPublishedMusic(project, relative, track)
		: await project.readFile(relative)
	if (!bytes)
		throw new ProjectError('invalid_document', relative, '配乐文件损坏。')
	const hash =
		track?.contentId ?? createHash('sha256').update(bytes).digest('hex')
	const path = `player/${hash}${extension}`
	const destination = join(cacheDir, path)
	await mkdir(dirname(destination), { recursive: true })
	const temporary = join(dirname(destination), `.${randomUUID()}.tmp`)
	await writeFile(temporary, bytes, { flag: 'wx' })
	await rename(temporary, destination)
	assetMemo.set(key, { ...identity, hash })
	return path
}

export async function cacheMusic(
	project: Project,
	cacheDir: string,
	volumeId: string,
	workId: string,
	tracks?: MusicTrack[],
	signal?: AbortSignal,
) {
	if (!tracks?.length) return
	const entries: [string, string][] = []
	// A single track can be 32 MiB. Keep at most one in flight and let text
	// continue when the local audio is unavailable, but never swallow cancellation.
	for (const track of tracks) {
		try {
			const path = await cacheAsset(
				project,
				cacheDir,
				workMusicPath(volumeId, workId, track),
				`.${track.extension}`,
				signal,
				track,
			)
			entries.push([track.id, path])
		} catch (error) {
			if (
				!(error instanceof ProjectError) &&
				!isFsError(error, 'ENOENT', 'ENOTDIR', 'EISDIR') &&
				!isStorageError(error)
			)
				throw error
		}
		if (signal?.aborted) throw { code: 'cancelled', message: '已取消' }
	}
	return Object.fromEntries(entries)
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
	frozen?: ChapterSnapshot,
) {
	const scope = { level: 'work', volumeId, workId } as const
	const [bible, registry] = await Promise.all([
		resolveBible(project, scope),
		frozen ? { entries: frozen.assets } : resolveRegistry(project, scope),
	])
	const { speakerNames } = nameplateRules(project, workId, bible)
	return {
		registry: {
			...registry,
			entries: withStature(registry.entries, bible.character),
		},
		speakers: frozen?.scene.speakers ?? bible.character.map((c) => c.id),
		speakerNames,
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
		const frozen = snapshot(project.database, workId, chapterId)
		if (frozen) {
			yield {
				chapterId,
				...frozen.scene,
				registry: { formatVersion: 1 as const, entries: frozen.assets },
			}
			continue
		}
		yield {
			chapterId,
			...(await readPlayerScript(project, { volumeId, workId, chapterId })),
			...resources,
			speakerNames: resources.speakerNames(chapterId),
			customMarks: work.settings.customMarks,
		}
	}
}

/** 手动主色优先；没有时从主视觉取色，尚无主视觉则由播放器用默认色。 */
async function workAccent(project: Project, volumeId: string, work: Work) {
	if (work.settings.accent) return work.settings.accent.toLowerCase()
	try {
		return await deriveAccentFromImage(
			await project.readFile(
				resolveWorkMainVisualPath(project, volumeId, work.workId),
			),
		)
	} catch (error) {
		if (isFsError(error, 'ENOENT')) return undefined
		throw error
	}
}

export function loadPlayerChapter(
	directory: string,
	workId: string,
	cacheDir: string,
	selectedChapterId?: string,
	signal?: AbortSignal,
	source: 'project' | 'installed' = 'project',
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
		const frozen = snapshot(project.database, workId, chapterId)
		// 安装包使用导出时逐章核对过的名字，不再拿角色档案覆盖它们。
		const [{ chapter, script }, resources] = await Promise.all([
			frozen?.scene ??
				readPlayerScript(project, { volumeId, workId, chapterId }),
			frozen && source === 'installed'
				? {
						registry: { entries: frozen.assets },
						speakers: frozen.scene.speakers,
						speakerNames: frozen.scene.speakerNames,
					}
				: readPlayerResources(project, volumeId, workId, frozen),
		])
		const { registry, speakers } = resources
		const speakerNames =
			typeof resources.speakerNames === 'function'
				? resources.speakerNames(chapterId, frozen?.scene.speakerNames)
				: resources.speakerNames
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
				if (isFsError(error, 'ENOENT') && !signal?.aborted) {
					if (frozen)
						throw {
							code: 'unpublished',
							message: '当前发布所需的素材文件缺失。',
						}
					return missing()
				}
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
		const music = await cacheMusic(
			project,
			cacheDir,
			volumeId,
			workId,
			frozen?.scene.music,
			signal,
		)
		const accent = await workAccent(project, volumeId, work)
		return {
			chapters,
			script,
			chapter,
			registry: { formatVersion: 1 as const, entries: assets },
			speakers,
			speakerNames,
			customMarks: frozen?.scene.customMarks ?? work.settings.customMarks,
			...(music ? { music } : {}),
			...(accent ? { accent } : {}),
			...(frozen ? { publication: frozen.publication } : {}),
		}
	})
}

type PlayerLoadLedger = {
	readonly loads: Set<Promise<unknown>>
	blocked: boolean
	invalidated: boolean
}

const releasedWorkError = () => ({ code: 'cancelled', message: '作品已释放' })

export function createPlayerLoadTracker() {
	const ledgers = new Map<string, PlayerLoadLedger>()
	return {
		track<T>(workId: string, load: () => Promise<T>): Promise<T> {
			let ledger = ledgers.get(workId)
			if (ledger?.blocked) return Promise.reject(releasedWorkError())
			if (!ledger) {
				ledger = { loads: new Set(), blocked: false, invalidated: false }
				ledgers.set(workId, ledger)
			}
			const current = ledger
			const running = load()
			current.loads.add(running)
			return running.then(
				(value) => {
					current.loads.delete(running)
					if (current.invalidated) throw releasedWorkError()
					return value
				},
				(cause) => {
					current.loads.delete(running)
					if (current.invalidated) throw releasedWorkError()
					throw cause
				},
			)
		},
		async settle(workId: string): Promise<void> {
			const ledger = ledgers.get(workId)
			if (!ledger) return
			ledger.blocked = true
			ledger.invalidated = true
			await Promise.allSettled([...ledger.loads])
			if (ledgers.get(workId) === ledger) ledgers.delete(workId)
		},
	}
}
