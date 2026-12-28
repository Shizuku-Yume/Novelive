import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { copyFile, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { buffer } from 'node:stream/consumers'
import { pipeline } from 'node:stream/promises'
import { projectFiles } from '@novelive/format/model'
import { packageUpdate } from '@novelive/format/package'
import { openPackage, PackageCodecError } from '@novelive/format/package/codec'
import { toPlaybackBeats } from '@novelive/format/playback'
import { compileScript, parseScript } from '@novelive/format/script'
import {
	type Release,
	releaseCheck,
	type ShareRequest,
} from '../contract/share'
import { snapshot } from '../domain/publication'
import {
	type InstalledWork,
	installationsDirectory,
	loadPlayerChapter,
	loadPlayerCompilation,
	loadPlayerStatus,
	Project,
	readInstallations,
} from '../project'
import { extractPackageContained } from './extract'
import { indexRelease } from './index-release'
import { resolveInstalledMainVisuals } from './installed-visuals'
import { initializeExtractedProject } from './project'

type Updates = Extract<ShareRequest, { operation: 'import' }>['approvedUpdates']
type Migration = Updates[number] & {
	chapters: ReturnType<typeof toPlaybackBeats>[]
}

async function digest(path: string) {
	const hash = createHash('sha256')
	for await (const bytes of createReadStream(path)) hash.update(bytes)
	return hash.digest('hex')
}
function releaseOf(work: {
	workId: string
	version: number
	chapterIds: string[]
}): Release {
	const r = 'release' in work ? work.release : undefined
	if (
		!releaseCheck.check(r) ||
		r.workId !== work.workId ||
		r.version !== work.version ||
		r.chapterCount !== work.chapterIds.length ||
		r.chapters.length !== r.chapterCount ||
		r.chapters.some(
			(ch, i) => ch.chapterId !== work.chapterIds[i] || ch.order !== i,
		) ||
		r.playableCount !==
			r.chapters.filter((ch) => ch.content === 'playable').length
	)
		throw new PackageCodecError('corrupt_package', '作品清单与章节目录不符。')
	return r
}

const excerptLimit = 150
const cjkStart =
	/^[“‘]?[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}「『]/u
const cjkEnd =
	/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}。！？、，…」』]$/u

function finishExcerpt(text: string, next: string) {
	const ends = /(?:[。！？…!?]+|\.+(?=[\s”’"')\]]))[”’"'」』）)\]]*/gu
	let end = 0
	for (const match of (text + next).matchAll(ends)) {
		const after = match.index + match[0].length
		if (after <= text.length) end = after
	}
	if (end) return text.slice(0, end)
	return `${text.replace(/.$/u, '').trimEnd()}…`
}

// 只取读者实际看到的开篇，分卷摘要可能写出结局。
function openingExcerpt(project: Project, workId: string, chapterId: string) {
	const scene = snapshot(project.database, workId, chapterId)?.scene
	if (!scene) return ''
	const { scenes } = parseScript(scene.script, {
		customMarks: Object.keys(scene.customMarks),
	})
	let excerpt = ''
	let remaining = excerptLimit
	for (const { lines } of scenes) {
		for (const line of lines) {
			if (line.type !== 'text') continue
			const text = line.content
				.map((part) => (part.type === 'text' ? part.text : ''))
				.join('')
				.trim()
			if (!text) continue
			if (excerpt && !cjkEnd.test(excerpt) && !cjkStart.test(text)) {
				if (!remaining) return finishExcerpt(excerpt, ' ')
				excerpt += ' '
				remaining--
			}
			for (const char of text) {
				if (!remaining) return finishExcerpt(excerpt, char)
				excerpt += char
				remaining--
			}
		}
	}
	return excerpt
}

export class InstalledPackages {
	private readonly inspections = new Map<string, Updates>()

	private readonly directory: string
	private readonly index: string
	private readonly visualPaths = new Map<string, Map<string, string>>()
	private readonly excerpts = new WeakMap<InstalledWork, string>()

	private constructor(
		private readonly dataDir: string,
		private readonly archiveDir: string,
		private works: InstalledWork[],
	) {
		this.directory = installationsDirectory(dataDir)
		this.index = join(this.directory, 'library.json')
	}

	static async open(dataDir: string, documents: string) {
		return new InstalledPackages(
			dataDir,
			join(documents, 'Novelive', '导入的作品'),
			await readInstallations(dataDir),
		)
	}

	async list(): Promise<
		(Omit<InstalledWork, 'installation'> & {
			/**
			 * 包内主视觉（`assets/style/main-visual.webp` 随包安装时存在）：
			 * `src` 为 userData 缓存相对路径（界面经
			 * `window.novelive.resourceUrl(mainVisual.src)` 加版本 query 取图），
			 * `version` 随主视觉变化刷新封面缓存；没有主视觉时字段缺席。
			 */
			mainVisual?: { src: string; version: number }
		})[]
	> {
		// 主视觉不进持久化索引：随每次列表从解压的安装目录现算（内容寻址
		// 副本复制进 userData 缓存，`src` 与书库封面同一形状，界面经
		// `window.novelive.resourceUrl` 解析）。包里没有主视觉时字段缺席，
		// 绝不拖累整个列表。
		const visuals = await this.resolveMainVisuals()
		return this.works.map(({ installation, ...work }) => {
			const mainVisual = visuals.get(`${installation}:${work.workId}`)
			return mainVisual ? { ...work, mainVisual } : work
		})
	}

	private resolveMainVisuals() {
		return resolveInstalledMainVisuals(
			this.works,
			this.directory,
			this.dataDir,
			this.visualPaths,
		)
	}

	private inspect(archive: Awaited<ReturnType<typeof openPackage>>) {
		return archive.works.map(({ work: document, volumeId }) => {
			const { workId, version, ...details } = releaseOf(document)
			if (details.volumeId !== volumeId)
				throw new PackageCodecError('corrupt_package', '作品所属卷不符。')
			const work = { workId, version }
			const installed = this.works.find((entry) => entry.workId === workId)
			return installed
				? {
						relation: packageUpdate(work, installed) as Exclude<
							ReturnType<typeof packageUpdate>,
							'new'
						>,
						work,
						...details,
						installedVersion: installed.version,
					}
				: { relation: 'new' as const, work, ...details }
		})
	}

	async inspectPackage(path: string) {
		const packageId = await digest(path)
		using archive = await openPackage(path)
		const works = []
		for (const entry of this.inspect(archive)) {
			if (entry.coverRef === null) {
				works.push(entry)
				continue
			}
			const cover = await buffer(await archive.openEntry(entry.coverRef))
			works.push({
				...entry,
				coverUrl: `data:image/webp;base64,${cover.toString('base64')}`,
			})
		}
		this.inspections.set(
			packageId,
			works.flatMap((entry) =>
				entry.relation === 'update'
					? [
							{
								workId: entry.work.workId,
								installedVersion: entry.installedVersion,
								incomingVersion: entry.work.version,
							},
						]
					: [],
			),
		)
		return { packageId, works }
	}
	async outline(
		workId: string,
		version: number,
	): Promise<Release & { excerpt?: string }> {
		const work = this.works.find(
			(w) => w.workId === workId && w.version === version,
		)
		if (!work) throw new Error('未找到此版本的作品')
		using project = await Project.open(join(this.directory, work.installation))
		const row = project.database
			.prepare('SELECT volume_id FROM work WHERE work_id=?')
			.get(workId)
		if (!row)
			throw new PackageCodecError('corrupt_package', '安装索引缺少作品。')
		const release = releaseOf(
			await project.read(projectFiles.work(String(row.volume_id), workId)),
		)
		const first = release.chapters.find((c) => c.content === 'playable')
		if (!first) return release
		let excerpt = this.excerpts.get(work)
		if (excerpt === undefined) {
			excerpt = openingExcerpt(project, workId, first.chapterId)
			this.excerpts.set(work, excerpt)
		}
		return excerpt ? { ...release, excerpt } : release
	}

	hasVersion(workId: string, version: number) {
		return this.works.some(
			(work) => work.workId === workId && work.version === version,
		)
	}

	async chapter(workId: string, version: number, chapterId?: string) {
		const work = this.works.find(
			(work) => work.workId === workId && work.version === version,
		)
		if (!work) throw new Error('未找到此版本的作品')
		const root = join(this.directory, work.installation)
		const first =
			chapterId ??
			(await loadPlayerStatus(root, workId)).chapters.find(
				(chapter) => chapter.published,
			)?.chapterId
		return {
			...(await loadPlayerChapter(
				root,
				workId,
				join(this.dataDir, 'cache'),
				first,
				undefined,
				'installed',
			)),
			linked: false,
		}
	}
	/**
	 * 卸载已导入的作品：删除 extracted 安装目录，把归档的 .novelive 挪进
	 * 系统回收站（docs/work-format.md：存档与已读记录保留——它们不在安装
	 * 目录里，而在应用存档数据中）。回收站不可用时归档原地保留，
	 * `archived: false` 让 UI 说清。系列包的多部作品共享一份安装内容：
	 * 最后一部卸载前磁盘上什么都不清理，这种按设计保留用
	 * `keptForSeries` 与「回收站不可用」区分开——前者不需要警告。
	 */
	async uninstall(
		workId: string,
		version: number,
		trash: (path: string) => Promise<void>,
	) {
		const work = this.works.find(
			(work) => work.workId === workId && work.version === version,
		)
		if (!work) throw new Error('未找到此版本的作品')
		// 一次导入的多部作品（系列包）共享同一个安装目录与归档：
		// 最后一部卸载时才清理磁盘，提前删目录会让其余作品无法游玩。
		const next = this.works.filter((entry) => entry !== work)
		const shared = next.some(
			(entry) => entry.installation === work.installation,
		)
		await writeFile(this.index, JSON.stringify(next))
		this.works = next
		if (shared)
			return {
				uninstalled: true as const,
				archived: false,
				keptForSeries: true,
			}
		this.visualPaths.delete(work.installation)
		const root = join(this.directory, work.installation)
		const archive = join(this.archiveDir, `${work.installation}.novelive`)
		await rm(root, { recursive: true, force: true })
		let archived = true
		await trash(archive).catch((error: unknown) => {
			// 与 install 的清理同一约定：系统没有回收站时归档原地保留，
			// 绝不为了卸载干净而永久删除。
			archived = false
			console.warn(`Could not move ${archive} to the trash`, error)
		})
		return { uninstalled: true as const, archived }
	}

	async install(
		packagePath: string,
		approved: Updates,
		packageId: string,
		withStoppedWrites: (
			migrations: Migration[],
			publish: () => Promise<void>,
		) => Promise<void>,
		trash: (path: string) => Promise<void>,
		options?: {
			/** 解压进度（SHR-2）：真实条目计数；取消经 signal 中止并回滚半成品。 */
			onProgress?: (done: number, total: number) => void
			/** 作品包本体复制的字节进度（复制是大包导入最长的一段）。 */
			onCopy?: (done: number, total: number) => void
			signal?: AbortSignal
		},
	) {
		const installation = randomUUID()
		const archivePath = join(this.archiveDir, `${installation}.novelive`)
		const root = join(this.directory, installation)
		const stagedIndex = join(this.directory, `${installation}.json`)
		let committed = false
		let replaced: Set<string>
		let added: InstalledWork[]
		let skipped: {
			workId: string
			reason: 'current' | 'older' | 'not_approved'
		}[]
		await mkdir(this.archiveDir, { recursive: true })
		await mkdir(this.directory, { recursive: true })
		try {
			if (options?.signal || options?.onCopy) {
				// copyFile 没有进度也不能取消：大包（数百 MB 素材）必须真实报告
				// 字节进度并响应取消（SHR-2）。
				if (options.signal?.aborted)
					throw new PackageCodecError('cancelled', '已取消')
				const { size } = await stat(packagePath)
				options?.onCopy?.(0, size)
				let done = 0
				const input = createReadStream(packagePath)
				input.on('data', (chunk: string | Buffer) => {
					done +=
						typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length
					options?.onCopy?.(done, size)
				})
				try {
					if (options.signal)
						await pipeline(input, createWriteStream(archivePath), {
							signal: options.signal,
						})
					else await pipeline(input, createWriteStream(archivePath))
				} catch (cause) {
					if (options.signal?.aborted)
						throw new PackageCodecError('cancelled', '已取消', { cause })
					throw cause
				}
			} else await copyFile(packagePath, archivePath)
			const seen = this.inspections.get(packageId)
			if (!seen || (await digest(archivePath)) !== packageId)
				throw new PackageCodecError(
					'stale_import',
					'包内容已变更，请重新检查。',
				)
			using archive = await openPackage(archivePath)
			const inspection = this.inspect(archive)
			const chosen = new Set<string>()
			for (const a of approved) {
				if (
					chosen.has(a.workId) ||
					!seen.some(
						(pair) =>
							pair.workId === a.workId &&
							pair.incomingVersion === a.incomingVersion &&
							pair.installedVersion === a.installedVersion,
					)
				)
					throw new PackageCodecError(
						'invalid_selection',
						'批准的版本对不在查验结果中。',
					)
				if (
					!inspection.some(
						(entry) =>
							entry.work.workId === a.workId &&
							entry.relation === 'update' &&
							entry.installedVersion === a.installedVersion &&
							entry.work.version === a.incomingVersion,
					)
				)
					throw new PackageCodecError(
						'stale_import',
						'已安装版本已变化，请重新检查。',
					)
				chosen.add(a.workId)
			}
			const selected = inspection.filter(
				(e) => e.relation === 'new' || chosen.has(e.work.workId),
			)
			skipped = inspection.flatMap((e) =>
				e.relation === 'new' || chosen.has(e.work.workId)
					? []
					: [
							{
								workId: e.work.workId,
								reason:
									e.relation === 'update'
										? ('not_approved' as const)
										: e.relation,
							},
						],
			)
			if (!selected.length) return { installed: [], skipped }
			const selectedWorkIds = new Set(selected.map((e) => e.work.workId))
			await extractPackageContained(archive, root, {
				selectedWorkIds,
				onProgress: options?.onProgress,
				signal: options?.signal,
			})
			initializeExtractedProject(root)
			{
				using project = await Project.open(root)
				for (const { volumeId, work } of archive.works) {
					if (selectedWorkIds.has(work.workId))
						await indexRelease(project, volumeId, work, work.workId)
				}
			}
			const migrations: Migration[] = []
			added = []
			for (const entry of selected) {
				const { workId, version } = entry.work
				const { chapters } = await loadPlayerStatus(root, workId)
				const published = chapters.filter((chapter) => chapter.published)
				added.push({
					workId,
					title: entry.title,
					version,
					installation,
					chapters: chapters.length,
					published: published.length,
					playableCount: published.length,
				})
				const update = approved.find((update) => update.workId === workId)
				if (!update) continue
				const beats = []
				for await (const {
					chapterId,
					chapter,
					registry,
					speakers,
					speakerNames,
					customMarks,
					script,
				} of loadPlayerCompilation(
					root,
					workId,
					published.map((chapter) => chapter.chapterId),
				)) {
					let nextId = 0
					const result = compileScript(script, {
						makeId: (bytes) => (++nextId).toString(16).padStart(bytes * 2, '0'),
						paragraphIds: chapter.paragraphIds,
						sceneIds: chapter.sceneIds,
						assets: registry.entries,
						speakers,
						customMarks: Object.keys(customMarks),
						playback: true,
					})
					if (!result.ok)
						throw new PackageCodecError(
							'corrupt_package',
							'Could not compile the incoming chapter',
						)
					beats.push(toPlaybackBeats(chapterId, result.scenes, speakerNames))
				}
				migrations.push({ ...update, chapters: beats })
			}
			const affected = new Set(added.map(({ workId }) => workId))
			const next = [
				...this.works.filter(({ workId }) => !affected.has(workId)),
				...added,
			]
			const retained = new Set(next.map(({ installation }) => installation))
			replaced = new Set(
				this.works
					.map(({ installation }) => installation)
					.filter((id) => !retained.has(id)),
			)
			await writeFile(stagedIndex, JSON.stringify(next), { flag: 'wx' })
			await withStoppedWrites(migrations, async () => {
				if (options?.signal?.aborted)
					throw new PackageCodecError('cancelled', '已取消')
				await rename(stagedIndex, this.index)
				this.works = next
				committed = true
			})
		} finally {
			if (!committed)
				await Promise.all([
					rm(root, { recursive: true, force: true }),
					rm(archivePath, { force: true }),
					rm(stagedIndex, { force: true }),
				])
		}
		// The update is committed: cleaning up the replaced version must not
		// report the import as failed. Where the system offers no trash (tmpfs,
		// some network or removable drives) the old package stays in place
		// instead of being deleted for good.
		for (const id of replaced) {
			this.visualPaths.delete(id)
			const archive = join(this.archiveDir, `${id}.novelive`)
			await trash(archive).catch((error: unknown) =>
				console.warn(`Could not move ${archive} to the trash`, error),
			)
			await rm(join(this.directory, id), { recursive: true, force: true })
		}
		return {
			installed: added.map(({ workId, version }) => ({ workId, version })),
			skipped,
		}
	}
}
